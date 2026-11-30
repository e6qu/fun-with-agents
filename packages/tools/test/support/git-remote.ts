// Test support: real git repositories, and a git remote served in process.
//
// This file runs the system's `git` binary. It is the only place that does,
// and it does so for two things only: to build the repositories and packs the
// tests read, and to check what the tools under test wrote. The tools
// themselves never run git: there is none in the sandbox.
//
// The remote is a `fetch` function that answers git's smart HTTP requests by
// running `git upload-pack` and `git receive-pack` in their stateless mode
// against a bare repository, which is what `git http-backend` does behind a web
// server. It is given to a session as its network, under the real egress proxy.

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';

function environment(protocol: string | undefined): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '',
    // Nothing of the machine's own git set-up may reach a test.
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'author@fixture.example',
    GIT_AUTHOR_DATE: '2024-01-02T03:04:05Z',
    GIT_COMMITTER_NAME: 'Fixture Committer',
    GIT_COMMITTER_EMAIL: 'committer@fixture.example',
    GIT_COMMITTER_DATE: '2024-01-02T03:04:05Z',
  };
  return protocol === undefined ? base : { ...base, GIT_PROTOCOL: protocol };
}

/** Runs the system git and returns what it printed. A failure throws with git's own message. */
export function git(cwd: string, args: readonly string[], input?: Uint8Array): Uint8Array {
  return new Uint8Array(execFileSync('git', args, { cwd, env: environment(undefined), input, maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'] }));
}

export function gitText(cwd: string, args: readonly string[], input?: Uint8Array): string {
  return new TextDecoder().decode(git(cwd, args, input)).trim();
}

export interface Repository {
  /** A working tree, to make commits in. */
  readonly work: string;
  /** The bare repository the remote serves. */
  readonly bare: string;
  readonly write: (path: string, content: string | Uint8Array) => void;
  /** Writes a file that is executable. */
  readonly writeExecutable: (path: string, content: string) => void;
  /** Stages everything and commits. Returns the commit id. */
  readonly commit: (message: string) => string;
  /** Sends every branch and tag of the working tree to the bare repository. */
  readonly publish: () => void;
}

export function repository(directory: string): Repository {
  const work = join(directory, 'work');
  const bare = join(directory, 'remote.git');
  mkdirSync(work, { recursive: true });
  git(directory, ['init', '--quiet', '--initial-branch=main', work]);
  git(directory, ['init', '--quiet', '--bare', '--initial-branch=main', bare]);
  const write = (path: string, content: string | Uint8Array): void => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  };
  return {
    work,
    bare,
    write,
    writeExecutable: (path, content) => {
      write(path, content);
      chmodSync(join(work, path), 0o755);
    },
    commit: (message) => {
      git(work, ['add', '--all']);
      git(work, ['commit', '--quiet', '--allow-empty', '-m', message]);
      return gitText(work, ['rev-parse', 'HEAD']);
    },
    publish: () => {
      git(work, ['push', '--quiet', '--force', '--all', bare]);
      git(work, ['push', '--quiet', '--force', '--tags', bare]);
    },
  };
}

function run(args: readonly string[], protocol: string | undefined, input: Uint8Array | undefined): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { env: environment(protocol), stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', () => resolve(new Uint8Array(Buffer.concat(out))));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input === undefined ? undefined : Buffer.from(input));
  });
}

export interface RemoteRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array;
}

export interface RemoteOptions {
  /** The host the remote answers for, such as `git.fixture.example`. */
  readonly host: string;
  /** The bare repository served at each path, such as `/team/project.git`. */
  readonly repositories: { readonly [path: string]: string };
  /** When given, a request must carry exactly this `authorization` header. */
  readonly authorization?: string;
  /** Called with the remote's own answer to a request; what it returns is sent instead. */
  readonly tamper?: (request: RemoteRequest, answer: Uint8Array) => Uint8Array | Promise<Uint8Array>;
  /** Called after a request was served and before its answer is sent. May throw, to lose the answer. */
  readonly afterServed?: (request: RemoteRequest) => void | Promise<void>;
}

export interface Remote {
  readonly fetch: typeof fetch;
  /** Every request received, in order. */
  readonly requests: RemoteRequest[];
}

function pkt(text: string): string {
  return (text.length + 4).toString(16).padStart(4, '0') + text;
}

export function remote(options: RemoteOptions): Remote {
  const requests: RemoteRequest[] = [];
  const serve: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const bodyInit = init?.body;
    const body = bodyInit instanceof Uint8Array ? bodyInit : new Uint8Array(0);
    const request: RemoteRequest = { method: init?.method ?? 'GET', url: url.href, headers: [...headers.entries()], body };
    requests.push(request);
    if (url.host !== options.host) return new Response('no such host', { status: 404 });
    if (options.authorization !== undefined && headers.get('authorization') !== options.authorization) {
      return new Response('credentials required', { status: 401, headers: { 'www-authenticate': 'Basic realm="fixture"' } });
    }
    const protocol = headers.get('git-protocol') ?? undefined;
    const answer = async (bytes: Uint8Array, type: string): Promise<Response> => {
      const sent = options.tamper === undefined ? bytes : await options.tamper(request, bytes);
      await options.afterServed?.(request);
      return new Response(Buffer.from(sent), { status: 200, headers: { 'content-type': type, 'cache-control': 'no-cache' } });
    };
    for (const [path, bare] of Object.entries(options.repositories)) {
      if (request.method === 'GET' && url.pathname === `${path}/info/refs`) {
        const service = url.searchParams.get('service');
        if (service !== 'git-upload-pack' && service !== 'git-receive-pack') return new Response('dumb HTTP is not served', { status: 403 });
        const advertised = await run([service.slice(4), '--stateless-rpc', '--http-backend-info-refs', bare], protocol, undefined);
        // As `git http-backend` does: the service line is left out when the answer is protocol version 2.
        const versionTwo = service === 'git-upload-pack' && protocol === 'version=2';
        const prefix = versionTwo ? '' : `${pkt(`# service=${service}\n`)}0000`;
        return answer(new Uint8Array(Buffer.concat([Buffer.from(prefix), Buffer.from(advertised)])), `application/x-${service}-advertisement`);
      }
      for (const service of ['git-upload-pack', 'git-receive-pack']) {
        if (request.method === 'POST' && url.pathname === `${path}/${service}`) {
          if (headers.get('content-type') !== `application/x-${service}-request`) return new Response('wrong content type', { status: 415 });
          return answer(await run([service.slice(4), '--stateless-rpc', bare], protocol, body), `application/x-${service}-result`);
        }
      }
    }
    return new Response('not found', { status: 404 });
  };
  return { fetch: serve, requests };
}

// --- hand-made packs, for input no honest git would produce ------------------------------

export type RawEntry =
  | { readonly kind: 'Whole'; readonly type: 'commit' | 'tree' | 'blob' | 'tag'; readonly content: Uint8Array; readonly declaredSize?: number }
  /** A delta against the entry that started `back` bytes earlier. */
  | { readonly kind: 'OffsetDelta'; readonly back: (offsets: readonly number[], offset: number) => number; readonly delta: Uint8Array }
  | { readonly kind: 'ReferenceDelta'; readonly base: string; readonly delta: Uint8Array };

function entryHeader(code: number, size: number): number[] {
  const out: number[] = [];
  let first = (code << 4) | (size & 15);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    out.push(first | 0x80);
    first = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  out.push(first);
  return out;
}

function offsetBytes(back: number): number[] {
  const out = [back & 0x7f];
  let rest = Math.floor(back / 128);
  while (rest > 0) {
    rest -= 1;
    out.unshift(0x80 | (rest & 0x7f));
    rest = Math.floor(rest / 128);
  }
  return out;
}

/** A pack of exactly these entries, with a correct checksum, whatever the entries say. */
export function rawPack(entries: readonly RawEntry[]): Uint8Array {
  const parts: Buffer[] = [Buffer.from([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, entries.length])];
  const offsets: number[] = [];
  let offset = 12;
  for (const entry of entries) {
    offsets.push(offset);
    let part: Buffer;
    if (entry.kind === 'Whole') {
      const code = { commit: 1, tree: 2, blob: 3, tag: 4 }[entry.type];
      part = Buffer.concat([Buffer.from(entryHeader(code, entry.declaredSize ?? entry.content.length)), deflateSync(entry.content)]);
    } else if (entry.kind === 'OffsetDelta') {
      part = Buffer.concat([Buffer.from(entryHeader(6, entry.delta.length)), Buffer.from(offsetBytes(entry.back(offsets, offset))), deflateSync(entry.delta)]);
    } else {
      part = Buffer.concat([Buffer.from(entryHeader(7, entry.delta.length)), Buffer.from(entry.base, 'hex'), deflateSync(entry.delta)]);
    }
    parts.push(part);
    offset += part.length;
  }
  const body = Buffer.concat(parts);
  return new Uint8Array(Buffer.concat([body, createHash('sha1').update(body).digest()]));
}

function varint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  do {
    const low = rest & 0x7f;
    rest = Math.floor(rest / 128);
    out.push(rest > 0 ? low | 0x80 : low);
  } while (rest > 0);
  return out;
}

/** A delta: the two sizes, then the instructions as given. */
export function rawDelta(baseSize: number, resultSize: number, instructions: readonly number[]): Uint8Array {
  return Uint8Array.from([...varint(baseSize), ...varint(resultSize), ...instructions]);
}

/** Puts a correct checksum on a pack whose bytes were changed. */
export function resealed(pack: Uint8Array): Uint8Array {
  const body = Buffer.from(pack.subarray(0, pack.length - 20));
  return new Uint8Array(Buffer.concat([body, createHash('sha1').update(body).digest()]));
}
