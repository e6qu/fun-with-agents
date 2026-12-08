import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseJson, wire } from '@fwa/codec';
import { HostName, RoleName, SecretId } from '@fwa/core';
import type { AgentEvent, EgressRule, HttpMethod, MintedCredential, NonEmptyArray, RulePath, SecretBinding } from '@fwa/core';
import {
  AUTOMATIC_PREFIX,
  PROPOSE_TOOL_NAMES,
  REPEAT_THRESHOLD,
  REPORT_TOOL_NAMES,
  SELF_IMPROVEMENT_TOOL_NAMES,
  checkRepositoryRules as checkRules,
  fileRecord,
  repositoryRequests,
  retrospect,
  retrospectiveCandidates,
  selfImprovementToolNames,
} from '../src/index.ts';
import type { EvaluatorRequests, RepositoryIdentity } from '../src/index.ts';
import { IDENTITY, actor, hookFailed, millis, seq } from './support.ts';

/** The checks with no minted credentials, as most of these tests need. */
function checkRepositoryRules(repository: RepositoryIdentity, evaluator: EvaluatorRequests, rules: readonly EgressRule[], bindings: readonly SecretBinding[]): readonly string[] {
  return checkRules(repository, evaluator, rules, bindings, []);
}

function role(text: string): RoleName {
  if (RoleName.is(text)) return text;
  throw new Error(`not a role name: ${text}`);
}

function host(text: string): HostName {
  if (HostName.is(text)) return text;
  throw new Error(`not a host name: ${text}`);
}

function secret(text: string): SecretId {
  if (SecretId.is(text)) return text;
  throw new Error(`not a secret id: ${text}`);
}

const repository: RepositoryIdentity = { host: host('git.example.com'), owner: 'o', name: 'r', role: role('repository') };
const LOCAL: EvaluatorRequests = { kind: 'Local' };
const ACTIONS: EvaluatorRequests = { kind: 'GitHubActions', workflow: 'evaluate.yml' };

function rule(id: string, roles: NonEmptyArray<string>, methods: NonEmptyArray<HttpMethod>, path: RulePath, onHost = 'git.example.com'): EgressRule {
  const [first, ...rest] = roles;
  return { id, roles: [role(first), ...rest.map(role)], host: host(onHost), methods, path };
}

/** The rules the flow needs and nothing else: one for each request it makes. */
const needed: readonly EgressRule[] = repositoryRequests(repository, LOCAL).map((request, index) =>
  rule(`r${String(index)}`, ['repository'], [request.method], request.match === 'Exact' ? { kind: 'Exact', path: request.path } : { kind: 'Prefix', prefix: request.path }),
);

const binding: SecretBinding = { secret: secret('repository-token'), hosts: [host('git.example.com')], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: [role('repository')] };

test('the requests of the proposal flow name no merge, no approval and no update of a branch (X7)', () => {
  const requests = repositoryRequests(repository, LOCAL);
  assert.deepEqual(
    requests.filter((request) => request.method !== 'GET').map((request) => `${request.method} ${request.path} ${request.match}`),
    ['POST /repos/o/r/git/blobs Exact', 'POST /repos/o/r/git/trees Exact', 'POST /repos/o/r/git/commits Exact', 'POST /repos/o/r/git/refs Exact', 'POST /repos/o/r/pulls Exact'],
  );
  for (const request of requests) {
    assert.equal(/merge|review|approv/.test(request.path), false, request.path);
    assert.ok(request.method === 'GET' || request.method === 'POST', request.method);
  }
});

test('rules that allow exactly the flow, with the credential bound to the sending role alone, have no problems (X7)', () => {
  assert.deepEqual(checkRepositoryRules(repository, LOCAL, needed, [binding]), []);
  // Reading by anyone, and rules about other hosts, are not this check's business.
  const more = [...needed, rule('read', ['lead'], ['GET'], { kind: 'Prefix', prefix: '/' }), rule('other', ['lead'], ['POST', 'PUT'], { kind: 'Prefix', prefix: '/' }, 'api.example.com')];
  assert.deepEqual(checkRepositoryRules(repository, LOCAL, more, [binding]), []);
});

test('a rule that could merge, approve or move a branch on the repository host is a configuration error (X7)', () => {
  const problemsWith = (extra: EgressRule): readonly string[] => checkRepositoryRules(repository, LOCAL, [...needed, extra], [binding]);
  // A prefix under which a merge or an approval lies.
  assert.deepEqual(problemsWith(rule('wide', ['repository'], ['POST'], { kind: 'Prefix', prefix: '/repos/o/r/pulls' })), [
    'egress rule wide allows POST beneath /repos/o/r/pulls on the repository host; a rule that writes there must name one exact path',
  ]);
  assert.deepEqual(problemsWith(rule('merge', ['repository'], ['PUT'], { kind: 'Exact', path: '/repos/o/r/pulls/1/merge' })), [
    'egress rule merge allows PUT /repos/o/r/pulls/1/merge on the repository host, which is not one of the requests the proposal flow makes',
  ]);
  assert.equal(problemsWith(rule('merges', ['repository'], ['POST'], { kind: 'Exact', path: '/repos/o/r/merges' })).length, 1);
  assert.equal(problemsWith(rule('approve', ['repository'], ['POST'], { kind: 'Exact', path: '/repos/o/r/pulls/1/reviews' })).length, 1);
  assert.equal(problemsWith(rule('move', ['repository'], ['PATCH'], { kind: 'Exact', path: '/repos/o/r/git/refs/heads/main' })).length, 1);
  assert.equal(problemsWith(rule('delete', ['repository'], ['DELETE'], { kind: 'Exact', path: '/repos/o/r/git/refs' })).length, 1);
});

test('no agent role may write to the repository host, and the credential is for the sending role alone (X7, X9)', () => {
  assert.deepEqual(checkRepositoryRules(repository, LOCAL, [...needed, rule('agent', ['lead'], ['POST'], { kind: 'Exact', path: '/repos/o/r/pulls' })], [binding]), [
    'egress rule agent allows POST on the repository host to roles other than "repository"',
  ]);
  assert.equal(checkRepositoryRules(repository, LOCAL, [...needed, rule('both', ['repository', 'lead'], ['POST'], { kind: 'Exact', path: '/repos/o/r/pulls' })], [binding]).length, 1);
  assert.deepEqual(checkRepositoryRules(repository, LOCAL, needed, [{ ...binding, roles: [role('repository'), role('lead')] }]), ['the secret "repository-token" is bound to the repository host for roles other than "repository"']);
  assert.deepEqual(checkRepositoryRules(repository, LOCAL, needed, []), ['no secret is bound to the repository host for role "repository"']);
});

test('M7: the repository credential bound a second time, to another host, is a configuration error: an agent could push with it (X7)', () => {
  const gitHost: SecretBinding = { ...binding, hosts: [host('github.example.com')], roles: [role('lead')] };
  assert.deepEqual(checkRepositoryRules(repository, LOCAL, needed, [binding, gitHost]), ['the secret "repository-token" is the repository host\'s credential and is also bound to github.example.com']);
  const both: SecretBinding = { ...binding, hosts: [host('git.example.com'), host('github.example.com')] };
  assert.deepEqual(checkRepositoryRules(repository, LOCAL, needed, [both]), ['the secret "repository-token" is the repository host\'s credential and is also bound to github.example.com']);
  // Another secret at another host is no concern of the repository's.
  assert.deepEqual(checkRepositoryRules(repository, LOCAL, needed, [binding, { ...gitHost, secret: secret('other-token') }]), []);
});

test('M4, X7: a credential minted from the key the repository host\'s credential is minted from is that credential: bound to another host, it is refused', () => {
  const app = (id: string): MintedCredential => ({
    kind: 'GitHubAppInstallation',
    id: secret(id),
    apiHost: host('api.github.com'),
    appId: '1',
    installationId: '2',
    privateKey: secret('app-key'),
    repositories: ['r'],
    permissions: [{ name: 'contents', access: 'write' }],
    handOut: { kind: 'Never' },
  });
  const minted = [app('repository-token'), app('lead-app')];
  const lead: SecretBinding = { ...binding, secret: secret('lead-app'), hosts: [host('github.example.com')], roles: [role('lead')] };
  assert.deepEqual(checkRules(repository, LOCAL, needed, [binding, lead], minted), [
    'the secret "lead-app" is minted from the same key as "repository-token", the repository host\'s credential, and is bound to github.example.com',
  ]);
  // From a key of its own, it is another credential.
  assert.deepEqual(checkRules(repository, LOCAL, needed, [binding, lead], [app('repository-token'), { ...app('lead-app'), privateKey: secret('other-key') } as MintedCredential]), []);
});

test('a request the flow makes with no rule for it is reported at parse, not at the moment of the push (18.3)', () => {
  const problems = checkRepositoryRules(repository, LOCAL, needed.filter((entry) => entry.path.kind !== 'Exact' || entry.path.path !== '/repos/o/r/pulls'), [binding]);
  assert.deepEqual(problems, [
    'no egress rule lets role "repository" POST /repos/o/r/pulls (open the pull request)',
    'no egress rule lets role "repository" GET /repos/o/r/pulls (find a pull request that was already opened)',
  ]);
});

test('in off there is no self-improvement tool; report adds recording and filing; propose adds the flow and its review (18.2, X10)', () => {
  assert.deepEqual(selfImprovementToolNames('off'), []);
  assert.deepEqual(selfImprovementToolNames('report'), REPORT_TOOL_NAMES);
  assert.deepEqual(selfImprovementToolNames('propose'), [...REPORT_TOOL_NAMES, ...PROPOSE_TOOL_NAMES]);
  assert.equal(new Set(SELF_IMPROVEMENT_TOOL_NAMES).size, SELF_IMPROVEMENT_TOOL_NAMES.length);
  // No tool in any mode merges, approves, or changes the running configuration (X8, X9).
  for (const name of SELF_IMPROVEMENT_TOOL_NAMES) assert.equal(/merge|approve|config|policy|setting|param/.test(name), false, name);
});

function event(text: string): AgentEvent {
  const parsed = parseJson(wire.agentEvent, text);
  if (!parsed.ok) throw new Error(`not an event: ${text}`);
  return parsed.value;
}

function todoCall(at: number, items: string): AgentEvent {
  return event(`{"kind":"tool_call","seq":${String(at)},"at":${String(at)},"effect":"main#${String(at)}","ref":{"kind":"Model","call":"c${String(at)}"},"invocation":{"kind":"Todo","tool":"todo_write","items":${items}}}`);
}

test('the retrospective counts what the logs show: errors, limits, loops and identical calls (17.4)', () => {
  const main = actor('main');
  const item = '[{"text":"a","status":"Pending"}]';
  const events: AgentEvent[] = [
    ...Array.from({ length: REPEAT_THRESHOLD }, (_unused, index) => todoCall(index + 1, item)),
    todoCall(10, '[]'),
    hookFailed(11, 'lint'),
    { kind: 'limit_reached', seq: seq(12), at: millis(12), bound: 'ModelTurnsPerUserTurn', limit: 5, value: 5 },
    { kind: 'loop_detected', seq: seq(13), at: millis(13), pattern: 'IdenticalCall', stage: 'Warned', count: 3, detail: 'd' },
  ];
  const found = retrospect([{ agent: main, events }, { agent: actor('main.1'), events: [todoCall(1, item), todoCall(2, item)] }]);
  assert.equal(found.conversations, 2);
  assert.equal(found.toolCalls, REPEAT_THRESHOLD + 3);
  assert.deepEqual(found.errors, [{ agent: main, seq: 11, what: 'HookFailed' }]);
  assert.deepEqual(found.limits, [{ agent: main, seq: 12, what: 'ModelTurnsPerUserTurn' }]);
  assert.deepEqual(found.loops, [{ agent: main, seq: 13, what: 'IdenticalCall Warned' }]);
  // Two identical calls are ordinary; the threshold makes a repeat.
  assert.deepEqual(found.repeatedCalls, [{ agent: main, tool: 'todo_write', times: REPEAT_THRESHOLD, firstSeq: 1 }]);

  const candidates = retrospectiveCandidates(IDENTITY, millis(20), found);
  assert.deepEqual(candidates.map((record) => record.summary.value), ['todo_write was called repeatedly with the same arguments', 'a loop was detected: IdenticalCall Warned', 'the bound ModelTurnsPerUserTurn was reached']);
  for (const record of candidates) {
    assert.equal(record.evidence.origin, 'agent_observed');
    // Found by the retrospective itself, not filed by an agent: it is automatic, and may be dropped for the limit.
    assert.equal(record.cause, 'retrospective');
    assert.ok(record.id.startsWith(AUTOMATIC_PREFIX));
  }

  // The same waste found by the next retrospective is the same record: counted, not stored again.
  const again = retrospectiveCandidates(IDENTITY, millis(99), found);
  assert.deepEqual(again.map((record) => record.id), candidates.map((record) => record.id));
  const first = candidates[0];
  const second = again[0];
  assert.ok(first !== undefined && second !== undefined);
  const stored = fileRecord([], first, { kind: 'AtMost', records: 5 });
  assert.equal(stored.kind, 'Store');
  assert.notEqual(fileRecord(stored.counts, second, { kind: 'AtMost', records: 5 }).kind, 'Store');
});

test('the evaluator adds reading to the flow, and the GitHub Actions one adds starting its one workflow (X7, X12)', () => {
  const writes = (evaluator: EvaluatorRequests): string[] => repositoryRequests(repository, evaluator).filter((request) => request.method !== 'GET').map((request) => `${request.method} ${request.path}`);
  assert.deepEqual(writes(ACTIONS).slice(5), ['POST /repos/o/r/actions/workflows/evaluate.yml/dispatches']);
  assert.deepEqual(writes(LOCAL).slice(5), []);
  const actions = repositoryRequests(repository, ACTIONS).map((request, index) =>
    rule(`a${String(index)}`, ['repository'], [request.method], request.match === 'Exact' ? { kind: 'Exact', path: request.path } : { kind: 'Prefix', prefix: request.path }),
  );
  assert.deepEqual(checkRepositoryRules(repository, ACTIONS, actions, [binding]), []);
  // Starting another workflow, or anything beneath the Actions API, is not a request the flow makes.
  assert.equal(checkRepositoryRules(repository, ACTIONS, [...actions, rule('other', ['repository'], ['POST'], { kind: 'Exact', path: '/repos/o/r/actions/workflows/release.yml/dispatches' })], [binding]).length, 1);
  assert.equal(checkRepositoryRules(repository, ACTIONS, [...actions, rule('wide', ['repository'], ['POST'], { kind: 'Prefix', prefix: '/repos/o/r/actions' })], [binding]).length, 1);
  // A Local evaluator never dispatches, so a rule that lets the session do so is refused.
  assert.equal(checkRepositoryRules(repository, LOCAL, [...needed, rule('dispatch', ['repository'], ['POST'], { kind: 'Exact', path: '/repos/o/r/actions/workflows/evaluate.yml/dispatches' })], [binding]).length, 1);
  assert.deepEqual(checkRepositoryRules(repository, ACTIONS, needed, [binding]), [
    'no egress rule lets role "repository" POST /repos/o/r/actions/workflows/evaluate.yml/dispatches (start the evaluation workflow)',
    'no egress rule lets role "repository" GET /repos/o/r/actions/workflows/evaluate.yml/runs (find the evaluation run)',
    'no egress rule lets role "repository" GET /repos/o/r/actions/runs (list the artifacts of the evaluation run)',
    'no egress rule lets role "repository" GET /repos/o/r/actions/artifacts (download the evaluation result)',
  ]);
});
