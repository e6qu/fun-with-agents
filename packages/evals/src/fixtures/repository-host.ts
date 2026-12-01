// A stand-in for the host of the agent's own repository (design 13, 18.3). It
// speaks the part of the GitHub REST API the proposal flow uses, keeps what it
// was asked, and can keep its state in a file, so a test can kill the agent's
// process between two requests and look at what the host holds afterwards.
//
// It answers what the real host answers for the cases the flow depends on:
// objects are named by their content, a reference that exists is not created
// again (422, "Reference already exists"), and a second pull request for the
// same branch is refused. A request it does not know is recorded and answered
// 404, so a test sees any request that should never have been sent.
//
// For a local evaluation (17.3) it also answers what reading a candidate needs:
// a commit with its parents, the comparison of a commit with its base, and a
// file object by its id. A file object is named as git names it, so the
// harness can check what it is handed. The running commit is not on this
// stand-in: a tree made on it holds only the entries it was made with, and the
// comparison lists those, with a removed file as `removed` and every other one
// as `modified`.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hashText, none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { Buffer } from 'node:buffer';
import { fields, integer, list, optional, parseJson, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

export interface HostRequest {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  /** The `authorization` header as it arrived, or the empty text. */
  readonly authorization: string;
  readonly body: string;
}

export interface HostReference {
  readonly ref: string;
  readonly sha: string;
}

export interface HostPullRequest {
  readonly number: number;
  readonly title: string;
  readonly head: string;
  readonly base: string;
  readonly body: string;
}

/** What an object created on the stand-in holds: its kind and the body it was created with. */
export interface HostObject {
  readonly sha: string;
  readonly kind: string;
  readonly body: string;
}

export interface HostState {
  readonly requests: readonly HostRequest[];
  /** Every object created: blobs, trees and commits, by their names. */
  readonly objects: readonly string[];
  /** What each created object holds. */
  readonly bodies: readonly HostObject[];
  readonly references: readonly HostReference[];
  readonly pullRequests: readonly HostPullRequest[];
}

const hostState: Codec<HostState> = fields<HostState>({
  requests: list(fields<HostRequest>({ method: string, path: string, query: string, authorization: string, body: string })),
  objects: list(string),
  bodies: list(fields<HostObject>({ sha: string, kind: string, body: string })),
  references: list(fields<HostReference>({ ref: string, sha: string })),
  pullRequests: list(fields<HostPullRequest>({ number: integer, title: string, head: string, base: string, body: string })),
});

const EMPTY: HostState = { requests: [], objects: [], bodies: [], references: [], pullRequests: [] };

/** The state a host left in `file`. */
export function readHostState(file: string): HostState {
  if (!existsSync(file)) return EMPTY;
  const parsed = parseJson(hostState, readFileSync(file, 'utf8'));
  if (!parsed.ok) throw new Error(`the host state in ${file} does not parse at ${parsed.error.path}`);
  return parsed.value;
}

export interface FakeHostOptions {
  /** The host name the requests are for, such as `api.github.com`. */
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  /** The credential a request must carry, as the proxy attaches it. */
  readonly token: string;
  /** Where the state is kept between processes, if anywhere. */
  readonly stateFile: Option<string>;
  /** Called after each request was applied and before it is answered, with how many requests there have been. */
  readonly applied: (count: number) => void;
}

export interface FakeRepositoryHost {
  readonly fetch: typeof fetch;
  readonly state: () => HostState;
}

const created = fields<{ readonly sha: string }>({ sha: string });
const commitAnswer = fields<{ readonly sha: string; readonly tree: { readonly sha: string }; readonly parents: readonly { readonly sha: string }[] }>({
  sha: string,
  tree: fields<{ readonly sha: string }>({ sha: string }),
  parents: list(fields<{ readonly sha: string }>({ sha: string })),
});
const message = fields<{ readonly message: string }>({ message: string });
const refBody = fields<{ readonly ref: string; readonly sha: string }>({ ref: string, sha: string });
const pullBody = fields<{ readonly title: string; readonly head: string; readonly base: string; readonly body: string }>({ title: string, head: string, base: string, body: string });
const pullAnswer = fields<{ readonly number: number; readonly html_url: string }>({ number: integer, html_url: string });

const blobBody = fields<{ readonly content: string; readonly encoding: string }>({ content: string, encoding: string });
const treeBody = fields<{ readonly base_tree: string; readonly tree: readonly { readonly path: string; readonly mode: string; readonly type: string; readonly sha: Option<string> }[] }>({
  base_tree: string,
  tree: list(fields<{ readonly path: string; readonly mode: string; readonly type: string; readonly sha: Option<string> }>({ path: string, mode: string, type: string, sha: optional(string) })),
});
const commitBody = fields<{ readonly message: string; readonly tree: string; readonly parents: readonly string[]; readonly author: unknown; readonly committer: unknown }>({
  message: string,
  tree: string,
  parents: list(string),
  author: { shape: { kind: 'Unknown' }, read: (input) => ({ ok: true, value: input }), encode: () => 'null' },
  committer: { shape: { kind: 'Unknown' }, read: (input) => ({ ok: true, value: input }), encode: () => 'null' },
});

/** The id git gives a file object with this content. */
export function gitBlobId(content: Uint8Array): string {
  return createHash('sha1').update(`blob ${String(content.length)}\u0000`).update(content).digest('hex');
}

function json(status: number, text: string): Response {
  return new Response(text, { status, headers: { 'content-type': 'application/json' } });
}

/** An object's name: a hash of what it is, as on the real host. Forty hexadecimal digits. */
function objectName(kind: string, body: string): string {
  return hashText(`${kind}\u0000${body}`).slice(0, 40);
}

export function fakeRepositoryHost(options: FakeHostOptions): FakeRepositoryHost {
  let memory: HostState = EMPTY;
  const load = (): HostState => (options.stateFile.kind === 'Some' ? readHostState(options.stateFile.value) : memory);
  const save = (state: HostState): void => {
    memory = state;
    if (options.stateFile.kind === 'Some') writeFileSync(options.stateFile.value, hostState.encode(state));
  };
  const base = `/repos/${options.owner}/${options.name}`;
  const pullUrl = (number: number): string => `https://${options.host}/${options.owner}/${options.name}/pull/${String(number)}`;

  const answer = (state: HostState, request: HostRequest): { readonly state: HostState; readonly response: Response } => {
    if (request.authorization !== `Bearer ${options.token}`) return { state, response: json(401, message.encode({ message: 'Bad credentials' })) };
    const { method, path } = request;
    const body = (sha: string): Option<string> => {
      const found = state.bodies.find((object) => object.sha === sha);
      return found === undefined ? none : some(found.body);
    };
    if (method === 'GET' && path.startsWith(`${base}/git/commits/`)) {
      const sha = path.slice(`${base}/git/commits/`.length);
      const stored = body(sha);
      const made = stored.kind === 'Some' ? parseJson(commitBody, stored.value) : undefined;
      // A commit made here names its tree and parents; any other is the running commit, which this stand-in invents.
      const tree = made !== undefined && made.ok ? made.value.tree : objectName('tree-of', sha);
      const parents = made !== undefined && made.ok ? made.value.parents : [];
      return { state, response: json(200, commitAnswer.encode({ sha, tree: { sha: tree }, parents: parents.map((parent) => ({ sha: parent })) })) };
    }
    if (method === 'GET' && path.startsWith(`${base}/git/blobs/`)) {
      const stored = body(path.slice(`${base}/git/blobs/`.length));
      const parsed = stored.kind === 'Some' ? parseJson(blobBody, stored.value) : undefined;
      if (parsed === undefined || !parsed.ok) return { state, response: json(404, message.encode({ message: 'Not Found' })) };
      const content = new TextEncoder().encode(parsed.value.content);
      return { state, response: json(200, JSON.stringify({ sha: gitBlobId(content), size: content.length, encoding: 'base64', content: Buffer.from(content).toString('base64') })) };
    }
    if (method === 'GET' && path.startsWith(`${base}/compare/`)) {
      const [from, to] = path.slice(`${base}/compare/`.length).split('...');
      const stored = body(to ?? '');
      const commit = stored.kind === 'Some' ? parseJson(commitBody, stored.value) : undefined;
      if (from === undefined || commit === undefined || !commit.ok || commit.value.parents[0] !== from) return { state, response: json(404, message.encode({ message: 'Not Found' })) };
      const tree = body(commit.value.tree);
      const entries = tree.kind === 'Some' ? parseJson(treeBody, tree.value) : undefined;
      if (entries === undefined || !entries.ok) return { state, response: json(404, message.encode({ message: 'Not Found' })) };
      const files = entries.value.tree.map((entry) =>
        entry.sha.kind === 'Some' ? { filename: entry.path, status: 'modified', sha: entry.sha.value } : { filename: entry.path, status: 'removed', sha: null },
      );
      return { state, response: json(200, JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0, files })) };
    }
    for (const kind of ['blobs', 'trees', 'commits']) {
      if (method === 'POST' && path === `${base}/git/${kind}`) {
        const blob = kind === 'blobs' ? parseJson(blobBody, request.body) : undefined;
        // A file object is named as git names it; the others by a hash of what they were made from.
        const sha = blob !== undefined && blob.ok ? gitBlobId(new TextEncoder().encode(blob.value.content)) : objectName(kind, request.body);
        const known = state.objects.includes(sha);
        return {
          state: { ...state, objects: known ? state.objects : [...state.objects, sha], bodies: known ? state.bodies : [...state.bodies, { sha, kind, body: request.body }] },
          response: json(201, created.encode({ sha })),
        };
      }
    }
    if (method === 'POST' && path === `${base}/git/refs`) {
      const parsed = parseJson(refBody, request.body);
      if (!parsed.ok) return { state, response: json(422, message.encode({ message: 'Invalid request' })) };
      if (state.references.some((reference) => reference.ref === parsed.value.ref)) return { state, response: json(422, message.encode({ message: 'Reference already exists' })) };
      if (!state.objects.includes(parsed.value.sha)) return { state, response: json(422, message.encode({ message: 'Object does not exist' })) };
      return { state: { ...state, references: [...state.references, parsed.value] }, response: json(201, refBody.encode(parsed.value)) };
    }
    if (method === 'GET' && path === `${base}/pulls`) {
      const head = new URLSearchParams(request.query).get('head');
      const found = state.pullRequests.filter((pull) => `${options.owner}:${pull.head}` === head);
      return { state, response: json(200, list(pullAnswer).encode(found.map((pull) => ({ number: pull.number, html_url: pullUrl(pull.number) })))) };
    }
    if (method === 'POST' && path === `${base}/pulls`) {
      const parsed = parseJson(pullBody, request.body);
      if (!parsed.ok) return { state, response: json(422, message.encode({ message: 'Invalid request' })) };
      if (!state.references.some((reference) => reference.ref === `refs/heads/${parsed.value.head}`)) return { state, response: json(422, message.encode({ message: 'Validation Failed' })) };
      if (state.pullRequests.some((pull) => pull.head === parsed.value.head)) return { state, response: json(422, message.encode({ message: 'Validation Failed' })) };
      const number = state.pullRequests.length + 1;
      return { state: { ...state, pullRequests: [...state.pullRequests, { number, ...parsed.value }] }, response: json(201, pullAnswer.encode({ number, html_url: pullUrl(number) })) };
    }
    return { state, response: json(404, message.encode({ message: 'Not Found' })) };
  };

  return {
    state: load,
    fetch: async (input, init) => {
      const asked = new Request(input, init);
      const url = new URL(asked.url);
      if (url.host !== options.host) throw new Error(`the repository host stand-in was asked for ${url.host}`);
      const request: HostRequest = { method: asked.method, path: url.pathname, query: url.search.replace(/^\?/, ''), authorization: asked.headers.get('authorization') ?? '', body: await asked.text() };
      const before = load();
      const next = answer({ ...before, requests: [...before.requests, request] }, request);
      save(next.state);
      options.applied(next.state.requests.length);
      return next.response;
    },
  };
}
