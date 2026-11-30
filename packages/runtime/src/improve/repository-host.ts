// The agent's own repository on its host (X7, 18.3): the handful of requests
// the proposal flow makes, each through the egress proxy, as the role the
// configuration names for them. The credential is attached by the proxy; no
// value of it is ever in this module. Nothing here can merge, approve or move
// an existing branch, and the configuration is refused if its egress rules
// would let such a request through (`checkRepositoryRules`).

import { err, jsonPayload, none, ok, some, utf8Decode } from '@fwa/core';
import type { EffectId, EgressRecord, HttpMethod, NonEmptyArray, Option, Result } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { describeDenial } from '@fwa/egress';
import type { EgressProxy } from '@fwa/egress';
import type { RepositorySettings } from '../config/config.ts';
import { blobRequest, commitAnswer, commitRequest, createdObject, hostError, pullRequestAnswer, pullRequestList, pullRequestRequest, refRequest, treeRequest } from './codecs.ts';
import type { Signature, TreeEntry } from './codecs.ts';

/** On whose behalf a request is made: it is recorded with that tool call's result (E8). */
export interface HostCaller {
  readonly effect: EffectId;
  readonly signal: AbortSignal;
  readonly record: (record: EgressRecord) => void;
}

export interface OpenedPullRequest {
  readonly number: number;
  readonly url: string;
}

export interface RepositoryHost {
  /** The tree of a commit that is already on the host. */
  readonly treeOf: (commit: string, caller: HostCaller) => Promise<Result<string, string>>;
  readonly createBlob: (content: string, caller: HostCaller) => Promise<Result<string, string>>;
  readonly createTree: (baseTree: string, entries: NonEmptyArray<TreeEntry>, caller: HostCaller) => Promise<Result<string, string>>;
  readonly createCommit: (message: string, tree: string, parent: string, signature: Signature, caller: HostCaller) => Promise<Result<string, string>>;
  /** Creates the branch. `Exists` when a branch of that name is already there: the host never moves one for this request. */
  readonly createBranch: (branch: string, commit: string, caller: HostCaller) => Promise<Result<'Created' | 'Exists', string>>;
  readonly findPullRequest: (branch: string, caller: HostCaller) => Promise<Result<Option<OpenedPullRequest>, string>>;
  readonly openPullRequest: (title: string, branch: string, body: string, caller: HostCaller) => Promise<Result<OpenedPullRequest, string>>;
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

export function repositoryHost(egress: EgressProxy, repository: RepositorySettings): RepositoryHost {
  const base = `/repos/${repository.owner}/${repository.name}`;

  const send = async (method: HttpMethod, path: string, query: string, body: Option<string>, caller: HostCaller): Promise<Result<Answer, string>> => {
    const outcome = await egress.request(
      {
        caller: { kind: 'Tool', effect: caller.effect },
        role: repository.role,
        method,
        url: { host: repository.host, path, query },
        headers: [
          { name: 'accept', value: 'application/vnd.github+json' },
          { name: 'x-github-api-version', value: '2022-11-28' },
          { name: 'user-agent', value: 'fun-with-agents' },
        ],
        body: body.kind === 'Some' ? { kind: 'Body', payload: jsonPayload(body.value) } : { kind: 'NoBody' },
      },
      caller.signal,
    );
    for (const record of outcome.records) caller.record(record);
    if (outcome.kind === 'Denied') return err(describeDenial(outcome.denial));
    if (outcome.kind === 'TransportFailed') return err(`the repository host could not be reached: ${outcome.detail}`);
    const decoded = utf8Decode(outcome.response.body.bytes);
    if (decoded.kind !== 'Text') return err(`the repository host answered ${method} ${path} with bytes that are not text`);
    return ok({ status: outcome.response.status, text: decoded.text });
  };

  /** What the host said went wrong, as far as it can be read. It is text from outside: it is reported, never acted on. */
  const refusal = (what: string, answer: Answer): string => {
    const parsed = parseJson(hostError, answer.text);
    return `the repository host refused to ${what}: status ${String(answer.status)}${parsed.ok ? `, "${parsed.value.message}"` : ''}`;
  };

  const expect = <T>(what: string, status: number, codec: Codec<T>, answer: Answer): Result<T, string> => {
    if (answer.status !== status) return err(refusal(what, answer));
    const parsed = parseJson(codec, answer.text);
    return parsed.ok ? ok(parsed.value) : err(`the repository host's answer to "${what}" does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
  };

  const created = async (what: string, path: string, body: string, caller: HostCaller): Promise<Result<string, string>> => {
    const answer = await send('POST', path, '', some(body), caller);
    if (!answer.ok) return answer;
    const parsed = expect(what, 201, createdObject, answer.value);
    return parsed.ok ? ok(parsed.value.sha) : parsed;
  };

  return {
    treeOf: async (commit, caller) => {
      if (!/^[0-9a-f]{7,64}$/.test(commit)) return err(`"${commit}" is not a commit hash`);
      const answer = await send('GET', `${base}/git/commits/${commit}`, '', none, caller);
      if (!answer.ok) return answer;
      const parsed = expect('read the running commit', 200, commitAnswer, answer.value);
      return parsed.ok ? ok(parsed.value.tree.sha) : parsed;
    },
    createBlob: (content, caller) => created('create a file object', `${base}/git/blobs`, blobRequest.encode({ content, encoding: 'utf-8' }), caller),
    createTree: (baseTree, entries, caller) => created('create a tree', `${base}/git/trees`, treeRequest.encode({ base_tree: baseTree, tree: entries }), caller),
    createCommit: (message, tree, parent, signature, caller) =>
      created('create a commit', `${base}/git/commits`, commitRequest.encode({ message, tree, parents: [parent], author: signature, committer: signature }), caller),
    createBranch: async (branch, commit, caller) => {
      const answer = await send('POST', `${base}/git/refs`, '', some(refRequest.encode({ ref: `refs/heads/${branch}`, sha: commit })), caller);
      if (!answer.ok) return answer;
      if (answer.value.status === 201) return ok('Created');
      // The host answers 422 with this message for a reference that is already there, and changes nothing.
      const parsed = parseJson(hostError, answer.value.text);
      if (answer.value.status === 422 && parsed.ok && parsed.value.message === 'Reference already exists') return ok('Exists');
      return err(refusal('create the branch', answer.value));
    },
    findPullRequest: async (branch, caller) => {
      const query = `head=${encodeURIComponent(`${repository.owner}:${branch}`)}&state=all`;
      const answer = await send('GET', `${base}/pulls`, query, none, caller);
      if (!answer.ok) return answer;
      const parsed = expect('list pull requests', 200, pullRequestList, answer.value);
      if (!parsed.ok) return parsed;
      const [first] = parsed.value;
      return ok(first === undefined ? none : some({ number: first.number, url: first.html_url }));
    },
    openPullRequest: async (title, branch, body, caller) => {
      const answer = await send('POST', `${base}/pulls`, '', some(pullRequestRequest.encode({ title, head: branch, base: repository.baseBranch, body })), caller);
      if (!answer.ok) return answer;
      const parsed = expect('open the pull request', 201, pullRequestAnswer, answer.value);
      return parsed.ok ? ok({ number: parsed.value.number, url: parsed.value.html_url }) : parsed;
    },
  };
}
