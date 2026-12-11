// The git tools' side of git's smart HTTP protocol. Every request is made
// with the calling tool's `fetch`, which is the egress proxy's: the proxy
// decides whether the host and path are allowed and attaches the credential.
// No redirect is followed (7.5): each request asks the proxy for the redirect
// itself, which is a failure that says where it leads. This file never sees a
// credential and refuses a remote that carries one.
//
// Fetching speaks protocol version 2 and nothing older; pushing speaks the
// one protocol `git-receive-pack` has. Whatever the remote answers is bounded
// in size and parsed before it is used.

import { concatBytes, err, none, ok, some, utf8Encode } from '@fwa/core';
import type { HostName, Option, Result } from '@fwa/core';
import { EgressDeniedError, EgressTransportError, parseHttpsUrl } from '@fwa/egress';
import { ObjectId, PKT_DELIMITER, PKT_FLUSH, parsePkts, pktData, pktLine, pktText } from '@fwa/git';
import type { GitRef, Pkt } from '@fwa/git';

/** A repository on an HTTPS remote. `path` has no trailing slash. */
export interface GitRemote {
  readonly host: HostName;
  readonly path: string;
}

/**
 * Parses a remote. The error is a sentence that never repeats the input: a
 * URL that is refused for carrying a credential must not be copied anywhere.
 */
export function parseRemote(text: string): Result<GitRemote, string> {
  const url = parseHttpsUrl(text);
  if (!url.ok) {
    const why = url.error.kind === 'MalformedUrl' ? url.error.detail : url.error.kind === 'NotHttps' ? 'it is not an https:// URL' : 'it is not a usable URL';
    return err(`${why}. A remote is https://host/path, with no user name, password or token in it: credentials are attached by the egress proxy`);
  }
  if (url.value.query !== '') return err('a remote has no query');
  const path = url.value.path.endsWith('/') ? url.value.path.slice(0, -1) : url.value.path;
  if (path === '') return err('a remote names a repository, not a whole host');
  return ok({ host: url.value.host, path });
}

export function formatRemote(remote: GitRemote): string {
  return `https://${remote.host}${remote.path}`;
}

export type RemoteFailure =
  /** The egress rules do not allow the request. */
  | { readonly kind: 'EgressDenied'; readonly detail: string }
  /** The request was allowed and got no complete answer. */
  | { readonly kind: 'TransportFailed'; readonly detail: string }
  /** `said` is the start of the remote's own text, when its answer is plain text. */
  | { readonly kind: 'HttpStatus'; readonly status: number; readonly request: string; readonly said: Option<string> }
  /** The remote answered with a redirect, which is never followed (7.5). `location` is where it leads, resolved. */
  | { readonly kind: 'Redirected'; readonly status: number; readonly request: string; readonly location: string; readonly repository: Option<string> }
  | { readonly kind: 'ProtocolError'; readonly detail: string }
  /** The remote answered with an error of its own. The text is the remote's. */
  | { readonly kind: 'RemoteError'; readonly message: string }
  | { readonly kind: 'ResponseTooLarge'; readonly limit: number }
  | { readonly kind: 'RefNotFound'; readonly ref: string }
  /** The remote refused the update of the branch. The text is the remote's. */
  | { readonly kind: 'PushRejected'; readonly reason: string };

export function describeRemoteFailure(failure: RemoteFailure): string {
  switch (failure.kind) {
    case 'EgressDenied':
      return failure.detail;
    case 'TransportFailed':
      return failure.detail;
    case 'HttpStatus': {
      const said = failure.said.kind === 'Some' ? ` (it said: "${failure.said.value}")` : '';
      const refused = failure.status === 401 || failure.status === 403;
      // GitHub, among others, answers 401 for a repository it does not show, so that its existence is not told.
      return `the remote answered ${failure.status} to ${failure.request}${said}${refused ? '. The repository may not exist, or the credential may be missing or wrong: the credential for this host is attached by the egress proxy, from its rules' : ''}`;
    }
    case 'Redirected':
      return `the remote answered ${failure.request} with a redirect (${failure.status}) to ${failure.location}. No redirect is followed${failure.repository.kind === 'Some' ? `: if the repository has moved to ${failure.repository.value}, give that as the remote` : ''}`;
    case 'ProtocolError':
      return failure.detail;
    case 'RemoteError':
      return `the remote said: ${failure.message}`;
    case 'ResponseTooLarge':
      return `the remote's answer is larger than the limit of ${failure.limit} bytes`;
    case 'RefNotFound':
      return `the remote has no ${failure.ref}`;
    case 'PushRejected':
      return `the remote refused the push: ${failure.reason}`;
  }
}

export interface RemoteContext {
  readonly fetch: typeof globalThis.fetch;
  readonly signal: AbortSignal;
  /** The most bytes one answer from the remote may hold. */
  readonly maxResponseBytes: number;
}

/** What the remote says, made safe to show: printable, and not long. */
function quoted(text: string): string {
  let out = '';
  for (const character of text.slice(0, 300)) {
    const code = character.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? ' ' : character;
  }
  return out.trim();
}

const protocol = (detail: string): RemoteFailure => ({ kind: 'ProtocolError', detail });

interface Exchange {
  readonly what: string;
  readonly remote: GitRemote;
  /** What follows the repository's URL, such as `/info/refs?service=git-upload-pack`. */
  readonly suffix: string;
  readonly method: 'GET' | 'POST';
  readonly headers: { readonly [name: string]: string };
  readonly body: Option<Uint8Array>;
  readonly expectType: string;
}

const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
/** How much of a remote's text answer to an error is read, to be shown. */
const ERROR_TEXT_BYTES = 1024;

/** The start of a plain-text answer, made safe to show; none for any other answer. */
async function errorText(response: Response): Promise<Option<string>> {
  const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'text/plain' || response.body === null) {
    await response.body?.cancel();
    return none;
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  while (total < ERROR_TEXT_BYTES) {
    const chunk = await reader.read();
    if (chunk.done) break;
    parts.push(chunk.value);
    total += chunk.value.length;
  }
  await reader.cancel();
  const text = quoted(new TextDecoder().decode(concatBytes(parts).subarray(0, ERROR_TEXT_BYTES)));
  return text === '' ? none : some(text);
}

/** A redirect, as a failure that says where it leads and, when it is the same request elsewhere, where the repository went. */
async function redirected(response: Response, request: Exchange): Promise<RemoteFailure> {
  await response.body?.cancel();
  const url = `${formatRemote(request.remote)}${request.suffix}`;
  const location = response.headers.get('location') ?? '';
  let resolved: string;
  try {
    resolved = new URL(location, url).href;
  } catch {
    resolved = location;
  }
  const repository = resolved.endsWith(request.suffix) && resolved.startsWith('https://') ? some(quoted(resolved.slice(0, resolved.length - request.suffix.length))) : none;
  return { kind: 'Redirected', status: response.status, request: request.what, location: quoted(resolved), repository };
}

/**
 * One request and its whole answer. Anything but a 200 of the expected type is
 * a failure. A redirect is never followed (7.5): the proxy is asked to answer
 * with it, as fetch's `redirect: 'manual'`, and it is the failure.
 */
async function exchange(context: RemoteContext, request: Exchange): Promise<Result<Uint8Array, RemoteFailure>> {
  try {
    const init: RequestInit = { method: request.method, headers: request.headers, signal: context.signal, redirect: 'manual' };
    if (request.body.kind === 'Some') init.body = request.body.value;
    const response = await context.fetch(`${formatRemote(request.remote)}${request.suffix}`, init);
    if (REDIRECT_STATUSES.includes(response.status) && response.headers.has('location')) return err(await redirected(response, request));
    if (response.status !== 200) return err({ kind: 'HttpStatus', status: response.status, request: request.what, said: await errorText(response) });
    const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    if (type !== request.expectType) {
      await response.body?.cancel();
      return err(protocol(`the remote did not answer ${request.what} as a git server does over smart HTTP`));
    }
    const parts: Uint8Array[] = [];
    let total = 0;
    if (response.body !== null) {
      const reader = response.body.getReader();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.length;
        if (total > context.maxResponseBytes) {
          await reader.cancel();
          return err({ kind: 'ResponseTooLarge', limit: context.maxResponseBytes });
        }
        parts.push(chunk.value);
      }
    }
    return ok(concatBytes(parts));
  } catch (cause) {
    if (cause instanceof EgressDeniedError) return err({ kind: 'EgressDenied', detail: cause.message });
    if (cause instanceof EgressTransportError) return err({ kind: 'TransportFailed', detail: cause.message });
    throw cause;
  }
}

function pkts(answer: Uint8Array): Result<readonly Pkt[], RemoteFailure> {
  const parsed = parsePkts(answer);
  return parsed.ok ? parsed : err(protocol(`the remote's answer is malformed: ${parsed.error}`));
}

/** The text of a data line; an `ERR` line is the remote's error. */
function line(pkt: Pkt): Result<string, RemoteFailure> {
  if (pkt.kind !== 'Data') return err(protocol('the remote\'s answer ends where a line was expected'));
  const text = pktText(pkt.data);
  if (!text.ok) return err(protocol(`the remote's answer is malformed: ${text.error}`));
  if (text.value.startsWith('ERR ')) return err({ kind: 'RemoteError', message: quoted(text.value.slice(4)) });
  return ok(text.value);
}

function objectIdAt(text: string): Result<ObjectId, RemoteFailure> {
  const id = ObjectId.parse(text);
  return id.ok ? ok(id.value) : err(protocol('the remote named an object with something that is not a SHA-1 id'));
}

// --- fetch: protocol version 2 ---------------------------------------------------------

const VERSION_2 = { 'git-protocol': 'version=2' };

interface UploadPackCapabilities {
  /** True when the remote says which hash it uses, in which case each request says it too. */
  readonly statesObjectFormat: boolean;
}

async function uploadPackCapabilities(context: RemoteContext, remote: GitRemote): Promise<Result<UploadPackCapabilities, RemoteFailure>> {
  const answer = await exchange(context, {
    what: 'the request for its capabilities',
    remote,
    suffix: '/info/refs?service=git-upload-pack',
    method: 'GET',
    headers: VERSION_2,
    body: none,
    expectType: 'application/x-git-upload-pack-advertisement',
  });
  if (!answer.ok) return answer;
  const parsed = pkts(answer.value);
  if (!parsed.ok) return parsed;
  let at = 0;
  const first = parsed.value[0];
  // A server may name the service first, as it does for the older protocols.
  const named = first?.kind === 'Data' ? pktText(first.data) : err('not a line');
  if (named.ok && named.value.startsWith('# service=')) {
    if (parsed.value[1]?.kind !== 'Flush') return err(protocol('the remote\'s answer is malformed: the service line is not followed by a flush'));
    at = 2;
  }
  const lines: string[] = [];
  for (; at < parsed.value.length; at++) {
    const pkt = parsed.value[at];
    if (pkt === undefined || pkt.kind !== 'Data') break;
    const text = line(pkt);
    if (!text.ok) return text;
    lines.push(text.value);
  }
  if (lines[0] !== 'version 2') return err(protocol('the remote does not speak git protocol version 2, which is the only one this tool fetches with'));
  const capability = (name: string): Option<string> => {
    for (const entry of lines.slice(1)) {
      if (entry === name) return some('');
      if (entry.startsWith(`${name}=`)) return some(entry.slice(name.length + 1));
    }
    return none;
  };
  const fetchFeatures = capability('fetch');
  if (capability('ls-refs').kind === 'None' || fetchFeatures.kind === 'None') return err(protocol('the remote does not offer ls-refs and fetch'));
  if (!fetchFeatures.value.split(' ').includes('shallow')) return err(protocol('the remote does not offer shallow fetches'));
  const format = capability('object-format');
  if (format.kind === 'Some' && format.value !== 'sha1') return err(protocol(`the remote's objects are named with ${quoted(format.value)}, and only SHA-1 repositories are read`));
  return ok({ statesObjectFormat: format.kind === 'Some' });
}

function command(name: string, capabilities: UploadPackCapabilities, argumentLines: readonly string[]): Uint8Array {
  return concatBytes([
    pktLine(`command=${name}`),
    ...(capabilities.statesObjectFormat ? [pktLine('object-format=sha1')] : []),
    PKT_DELIMITER,
    ...argumentLines.map(pktLine),
    PKT_FLUSH,
  ]);
}

function uploadPack(context: RemoteContext, remote: GitRemote, what: string, body: Uint8Array): Promise<Result<Uint8Array, RemoteFailure>> {
  return exchange(context, {
    what,
    remote,
    suffix: '/git-upload-pack',
    method: 'POST',
    headers: { ...VERSION_2, 'content-type': 'application/x-git-upload-pack-request', accept: 'application/x-git-upload-pack-result' },
    body: some(body),
    expectType: 'application/x-git-upload-pack-result',
  });
}

async function resolveRef(context: RemoteContext, remote: GitRemote, capabilities: UploadPackCapabilities, ref: GitRef): Promise<Result<ObjectId, RemoteFailure>> {
  if (ref.kind === 'Commit') return ok(ref.id);
  const name = ref.kind === 'Branch' ? `refs/heads/${ref.name}` : `refs/tags/${ref.name}`;
  const answer = await uploadPack(context, remote, 'the request for a ref', command('ls-refs', capabilities, ['peel', `ref-prefix ${name}`]));
  if (!answer.ok) return answer;
  const parsed = pkts(answer.value);
  if (!parsed.ok) return parsed;
  for (const pkt of parsed.value) {
    if (pkt.kind !== 'Data') break;
    const text = line(pkt);
    if (!text.ok) return text;
    const [id, refName, ...attributes] = text.value.split(' ');
    if (refName !== name) continue;
    // A tag that names a tag object is followed to what it names.
    const peeled = attributes.find((attribute) => attribute.startsWith('peeled:'));
    return objectIdAt(peeled === undefined ? (id ?? '') : peeled.slice(7));
  }
  return err({ kind: 'RefNotFound', ref: ref.kind === 'Branch' ? `branch ${ref.name}` : `tag ${ref.name}` });
}

/** The pack carried by the answer to a version 2 fetch. */
function packOfAnswer(answer: Uint8Array): Result<Uint8Array, RemoteFailure> {
  const parsed = pkts(answer);
  if (!parsed.ok) return parsed;
  let at = 0;
  for (;;) {
    const pkt = parsed.value[at];
    if (pkt === undefined) return err(protocol('the remote\'s answer holds no pack'));
    const section = line(pkt);
    if (!section.ok) return section;
    at += 1;
    if (section.value === 'packfile') break;
    if (section.value !== 'shallow-info' && section.value !== 'acknowledgments' && section.value !== 'wanted-refs') {
      return err(protocol('the remote\'s answer holds a section this tool did not ask for'));
    }
    while (parsed.value[at]?.kind === 'Data') at += 1;
    if (parsed.value[at]?.kind !== 'Delimiter') return err(protocol('the remote\'s answer ends before its pack'));
    at += 1;
  }
  const parts: Uint8Array[] = [];
  for (; ; at++) {
    const pkt = parsed.value[at];
    if (pkt === undefined) return err(protocol('the remote\'s answer ends inside its pack'));
    if (pkt.kind === 'Flush') break;
    if (pkt.kind !== 'Data' || pkt.data.length === 0) return err(protocol('the remote\'s answer is malformed inside its pack'));
    const band = pkt.data[0];
    if (band === 1) parts.push(pkt.data.subarray(1));
    else if (band === 3) return err({ kind: 'RemoteError', message: quoted(new TextDecoder().decode(pkt.data.subarray(1))) });
    else if (band !== 2) return err(protocol('the remote\'s answer is malformed inside its pack'));
  }
  return ok(concatBytes(parts));
}

export interface Fetched {
  readonly commit: ObjectId;
  readonly pack: Uint8Array;
}

/** Finds the commit `ref` names and fetches a pack of it and `depth - 1` generations of its ancestors. */
export async function fetchCommit(context: RemoteContext, remote: GitRemote, ref: GitRef, depth: number): Promise<Result<Fetched, RemoteFailure>> {
  const capabilities = await uploadPackCapabilities(context, remote);
  if (!capabilities.ok) return capabilities;
  const commit = await resolveRef(context, remote, capabilities.value, ref);
  if (!commit.ok) return commit;
  // No `thin-pack`: every delta's base must be in the pack, since nothing is here to complete it from.
  const answer = await uploadPack(context, remote, 'the fetch', command('fetch', capabilities.value, ['ofs-delta', 'no-progress', `want ${commit.value}`, `deepen ${depth}`, 'done']));
  if (!answer.ok) return answer;
  const pack = packOfAnswer(answer.value);
  return pack.ok ? ok({ commit: commit.value, pack: pack.value }) : pack;
}

// --- push: git-receive-pack ---------------------------------------------------------------

export interface ReceivePackState {
  /** Where the branch is now; none when the remote has no such branch. */
  readonly branchAt: Option<ObjectId>;
  /** True when the remote says which hash it uses, in which case the push says it too. */
  readonly statesObjectFormat: boolean;
}

/** Asks the remote where `branch` is, and that it can report what it did with a push. */
export async function receivePackState(context: RemoteContext, remote: GitRemote, branch: string): Promise<Result<ReceivePackState, RemoteFailure>> {
  const answer = await exchange(context, {
    what: 'the request for its branches',
    remote,
    suffix: '/info/refs?service=git-receive-pack',
    method: 'GET',
    headers: {},
    body: none,
    expectType: 'application/x-git-receive-pack-advertisement',
  });
  if (!answer.ok) return answer;
  const parsed = pkts(answer.value);
  if (!parsed.ok) return parsed;
  const service = parsed.value[0] === undefined ? err(protocol('the remote\'s answer is empty')) : line(parsed.value[0]);
  if (!service.ok) return service;
  if (service.value !== '# service=git-receive-pack' || parsed.value[1]?.kind !== 'Flush') return err(protocol('the remote did not answer as git-receive-pack'));
  let capabilities: readonly string[] = [];
  let branchAt: Option<ObjectId> = none;
  let first = true;
  for (const pkt of parsed.value.slice(2)) {
    if (pkt.kind !== 'Data') break;
    const text = line(pkt);
    if (!text.ok) return text;
    let entry = text.value;
    if (first) {
      const nul = entry.indexOf('\0');
      if (nul === -1) return err(protocol('the remote did not say what it can do'));
      capabilities = entry.slice(nul + 1).split(' ');
      entry = entry.slice(0, nul);
      first = false;
    }
    const [id, name] = entry.split(' ');
    if (name !== `refs/heads/${branch}`) continue;
    const at = objectIdAt(id ?? '');
    if (!at.ok) return at;
    branchAt = some(at.value);
  }
  if (first) return err(protocol('the remote did not say what it can do'));
  if (!capabilities.includes('report-status')) return err(protocol('the remote cannot report what it did with a push'));
  const format = capabilities.find((capability) => capability.startsWith('object-format='));
  if (format !== undefined && format !== 'object-format=sha1') return err(protocol('the remote\'s objects are not named with SHA-1, and only SHA-1 repositories are written'));
  return ok({ branchAt, statesObjectFormat: format !== undefined });
}

export interface PushUpdate {
  readonly branch: string;
  /** What the branch must be for the remote to move it: none when the push creates it. */
  readonly expected: Option<ObjectId>;
  readonly commit: ObjectId;
  readonly pack: Uint8Array;
}

/**
 * Sends one update of one branch. The update names the value the branch must
 * have now, so the remote moves it only from there: there is no way to say
 * "whatever it is". Success means the remote reported the branch updated.
 */
export async function sendPack(context: RemoteContext, remote: GitRemote, state: ReceivePackState, update: PushUpdate): Promise<Result<true, RemoteFailure>> {
  const ref = `refs/heads/${update.branch}`;
  const old = update.expected.kind === 'Some' ? update.expected.value : ObjectId.zero;
  const capabilities = ` report-status${state.statesObjectFormat ? ' object-format=sha1' : ''}`;
  const body = concatBytes([pktData(utf8Encode(`${old} ${update.commit} ${ref}\0${capabilities}`)), PKT_FLUSH, update.pack]);
  const answer = await exchange(context, {
    what: 'the push',
    remote,
    suffix: '/git-receive-pack',
    method: 'POST',
    headers: { 'content-type': 'application/x-git-receive-pack-request', accept: 'application/x-git-receive-pack-result' },
    body: some(body),
    expectType: 'application/x-git-receive-pack-result',
  });
  if (!answer.ok) return answer;
  const parsed = pkts(answer.value);
  if (!parsed.ok) return parsed;
  const lines: string[] = [];
  for (const pkt of parsed.value) {
    if (pkt.kind !== 'Data') break;
    const text = line(pkt);
    if (!text.ok) return text;
    lines.push(text.value);
  }
  const unpack = lines[0];
  if (unpack === undefined || !unpack.startsWith('unpack ')) return err(protocol('the remote did not report what it did with the push'));
  if (unpack !== 'unpack ok') return err({ kind: 'PushRejected', reason: quoted(unpack) });
  const status = lines.slice(1).find((entry) => entry === `ok ${ref}` || entry.startsWith(`ng ${ref} `));
  if (status === undefined) return err(protocol('the remote did not report what it did with the branch'));
  return status.startsWith('ok ') ? ok(true) : err({ kind: 'PushRejected', reason: quoted(status.slice(4 + ref.length)) });
}
