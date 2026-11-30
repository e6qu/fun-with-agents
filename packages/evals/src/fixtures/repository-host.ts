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

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hashText } from '@fwa/core';
import type { Option } from '@fwa/core';
import { fields, integer, list, parseJson, string } from '@fwa/codec';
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

export interface HostState {
  readonly requests: readonly HostRequest[];
  /** Every object created: blobs, trees and commits, by their names. */
  readonly objects: readonly string[];
  readonly references: readonly HostReference[];
  readonly pullRequests: readonly HostPullRequest[];
}

const hostState: Codec<HostState> = fields<HostState>({
  requests: list(fields<HostRequest>({ method: string, path: string, query: string, authorization: string, body: string })),
  objects: list(string),
  references: list(fields<HostReference>({ ref: string, sha: string })),
  pullRequests: list(fields<HostPullRequest>({ number: integer, title: string, head: string, base: string, body: string })),
});

const EMPTY: HostState = { requests: [], objects: [], references: [], pullRequests: [] };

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
const commitAnswer = fields<{ readonly sha: string; readonly tree: { readonly sha: string } }>({ sha: string, tree: fields<{ readonly sha: string }>({ sha: string }) });
const message = fields<{ readonly message: string }>({ message: string });
const refBody = fields<{ readonly ref: string; readonly sha: string }>({ ref: string, sha: string });
const pullBody = fields<{ readonly title: string; readonly head: string; readonly base: string; readonly body: string }>({ title: string, head: string, base: string, body: string });
const pullAnswer = fields<{ readonly number: number; readonly html_url: string }>({ number: integer, html_url: string });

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
    if (method === 'GET' && path.startsWith(`${base}/git/commits/`)) {
      const sha = path.slice(`${base}/git/commits/`.length);
      return { state, response: json(200, commitAnswer.encode({ sha, tree: { sha: objectName('tree-of', sha) } })) };
    }
    for (const kind of ['blobs', 'trees', 'commits']) {
      if (method === 'POST' && path === `${base}/git/${kind}`) {
        const sha = objectName(kind, request.body);
        return { state: { ...state, objects: state.objects.includes(sha) ? state.objects : [...state.objects, sha] }, response: json(201, created.encode({ sha })) };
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
