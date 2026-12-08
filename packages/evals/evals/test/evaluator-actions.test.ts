// The GitHub Actions evaluator (17.3, 18.3, X7, X12) with the scripted model,
// the repository host's stand-in and a stand-in for the Actions API, under the
// real egress proxy with the example configuration's rules. No request leaves
// the machine. The evaluator is built as the command line builds it, from the
// configuration.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EffectId, none } from '@fwa/core';
import type { EgressRecord, Option } from '@fwa/core';
import { createCredentialMint, createEgressProxy, environmentSecrets, fetchTransport } from '@fwa/egress';
import { configuredEvaluation } from '@fwa/host-node';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { VERDICT_FILE, describeConfigError, evaluationArtifactName, evaluationRunTitle, parseConfig } from '@fwa/runtime';
import type { Config, EvaluationCaller, EvaluationPort } from '@fwa/runtime';
import { evaluationVerdictCodec } from '@fwa/self';
import type { EvaluationVerdict } from '@fwa/self';
import { nodeToolRegistry } from '@fwa/host-node';
import { DEFAULT_EXAMPLE, EXAMPLE_ARTIFACT_HOST, EXAMPLE_REPOSITORY, EXAMPLE_WORKFLOW, TEST_SECRETS, call, exampleConfig, reply, say } from '../src/index.ts';
import { fakeActions } from '../src/fixtures/actions-host.ts';
import type { FakeActions } from '../src/fixtures/actions-host.ts';
import { fakeRepositoryHost } from '../src/fixtures/repository-host.ts';
import { ASPECTS, BASE, claim, prepareTheChange, proposingWith, recordTheBug, resultSeq, reviewer, spawnReviewers, told, turn, SOURCE } from './proposal-support.ts';

const configText = exampleConfig({ ...DEFAULT_EXAMPLE, selfImprovement: 'propose', evaluator: { kind: 'GitHubActions' } });

/** The evaluator the command line would build from this configuration. */
function evaluatorOf(config: Config): EvaluationPort {
  const port: Option<EvaluationPort> = configuredEvaluation(config, { harness: { kind: 'Unavailable', why: 'this evaluator starts no harness here' }, environment: {}, now: () => Date.now() });
  if (port.kind === 'None') throw new Error('a propose configuration gave no evaluator');
  return port.value;
}

function actionsOver(host: ReturnType<typeof fakeRepositoryHost>): FakeActions {
  return fakeActions({ repository: host, ...EXAMPLE_REPOSITORY, token: TEST_SECRETS.FWA_REPOSITORY_TOKEN, workflow: EXAMPLE_WORKFLOW, artifactHost: EXAMPLE_ARTIFACT_HOST });
}

function verdictFile(verdict: EvaluationVerdict): { readonly name: string; readonly text: string } {
  return { name: 'verdict.json', text: `${evaluationVerdictCodec.encode(verdict)}\n` };
}

function accepted(base: string, commit: string): EvaluationVerdict {
  return {
    kind: 'Accepted',
    before: { commit: base, runs: 3, metrics: [{ name: 'SolveRate on dev tasks', value: 0.5 }], reference: 'base.jsonl' },
    after: { commit, runs: 3, metrics: [{ name: 'SolveRate on dev tasks', value: 0.75 }], reference: 'results.jsonl' },
    heldOut: [
      { metric: 'SolveRate', status: 'WithinThreshold' },
      { metric: 'CostPerSolved', status: 'WithinThreshold' },
      { metric: 'TokensPerSolved', status: 'WithinThreshold' },
      { metric: 'WallMsPerSolved', status: 'WithinThreshold' },
    ],
  };
}

test('the GitHub Actions evaluator starts the workflow once on the default branch and submits on the verdict it downloads (17.3, 18.3, X7, X12)', async () => {
  let actions: FakeActions | undefined;
  const session = await proposingWith(
    'evaluator-actions',
    configText,
    (host) => {
      actions = actionsOver(host);
      return actions.fetch;
    },
    evaluatorOf,
  );
  if (actions === undefined) throw new Error('the stand-in was not made');
  const ci = actions;
  try {
    const record = await recordTheBug(session);
    const { proposal, root } = await prepareTheChange(session, record, SOURCE);
    const ran = resultSeq(session, 'c6');
    for (const [index, aspect] of ASPECTS.entries()) session.scripts[`main.${String(index + 1)}` as 'main.1'].push(...reviewer(proposal, root, aspect, 'note'));
    const report = { title: 'Name the missing file in read_file errors', claims: [claim(ran, 'regression case: 1 passed')] };

    await turn(session, 'Have it reviewed and submit it.', [
      reply(call('d1', 'proposal_tests', { proposal, results: [{ agent: 'main', seq: ran }] })),
      reply(call('d2', 'proposal_push', { proposal, message: 'Name the missing file in read_file errors' })),
      ...spawnReviewers(proposal),
      reply(call('d3', 'proposal_report', { proposal, report })),
      reply(call('d4', 'proposal_submit', { proposal })),
      // Asked again before the run has ended: still not submitted, and nothing is started again.
      reply(call('d5', 'proposal_push', { proposal, message: 'Name the missing file in read_file errors' })),
      reply(say('The evaluation is still running.')),
    ]);
    const results = told(session);
    const pushed = results.find((line) => line.includes('its evaluation is requested'));
    assert.ok(pushed !== undefined, results.join('\n---\n'));
    const commit = /commit ([0-9a-f]{40})/.exec(pushed)?.[1] ?? '';
    assert.ok(results.includes('Error: not submitted: the evaluation has not ended'), results.join('\n---\n'));

    // One dispatch, of the configured workflow, on the default branch, with both commits and the configuration's selection.
    assert.equal(ci.dispatches.length, 1);
    const base = ci.dispatches[0]?.inputs['base'] ?? '';
    assert.match(base, /^[0-9a-f]{40}$/);
    assert.deepEqual(ci.dispatches[0], {
      ref: 'main',
      inputs: { candidate: commit, base, config: 'examples/config.claude.json', set: 'all', layer: 'Tasks,Safety,Regression,Cost', arm: 'all', runs: 'configured', target: 'SolveRate' },
    });
    const requests = session.host.state().requests.map((request) => `${request.method} ${request.path}`);
    assert.ok(!requests.some((request) => request.includes('/actions/')), 'the Actions requests are answered by their own stand-in');

    const [run] = ci.runs();
    assert.ok(run !== undefined);
    ci.finish(run.id, 'success', [verdictFile(accepted(base, commit)), { name: 'results.jsonl', text: '' }]);
    await turn(session, 'Submit it now.', [reply(call('e1', 'proposal_submit', { proposal })), reply(say('Submitted.'))]);
    assert.match(told(session).at(-1) ?? '', /^Ok: the pull request is open: /);

    // The archive was fetched from the host the download was redirected to, without the repository's credential (X7).
    assert.deepEqual(ci.downloads, [{ path: `/artifacts/${String(run.id)}/evaluation-results-${commit}.zip`, authorization: '' }]);
    // The pull request carries the evidence, pointing at the run.
    const body = session.host.state().pullRequests[0]?.body ?? '';
    assert.match(body, new RegExp(`https://github\\.com/e6qu/fun-with-agents/actions/runs/${String(run.id)}, artifact evaluation-results-${commit}, results\\.jsonl`));
    assert.equal(ci.dispatches.length, 1);
    assert.ok(!session.host.state().requests.some((request) => request.path.startsWith(`${BASE}/actions`)));
  } finally {
    await session.opened.workspace.terminate();
  }
});

interface Wired {
  readonly port: EvaluationPort;
  readonly actions: FakeActions;
  readonly caller: EvaluationCaller;
  readonly records: EgressRecord[];
}

/** The evaluator over the real egress proxy of the example configuration, asked directly, as a proposal step asks it. */
function wired(text: string = configText): Wired {
  const parsed = parseConfig(text, nodeToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  const config = parsed.value;
  const host = fakeRepositoryHost({ ...EXAMPLE_REPOSITORY, token: TEST_SECRETS.FWA_REPOSITORY_TOKEN, stateFile: none, applied: () => undefined });
  const actions = actionsOver(host);
  const egress = createEgressProxy({ parameters: config.egress, secrets: environmentSecrets(config.secrets.names, TEST_SECRETS), transport: fetchTransport(actions.fetch), mint: createCredentialMint({ transport: fetchTransport(actions.fetch), now: Date.now }), initialUsage: { session: { requests: 0, bytes: 0, spend: 0 }, perRole: [] }, handedOut: [] });
  const effect = EffectId.parse('main#7');
  if (!effect.ok) throw new Error('not an effect id');
  const records: EgressRecord[] = [];
  return { port: evaluatorOf(parseSessionConfig(text)), actions, records, caller: { egress, effect: effect.value, signal: new AbortController().signal, record: (record) => records.push(record) } };
}

const COMMIT = 'c'.repeat(40);
const BASE_COMMIT = 'b'.repeat(40);

test('asking twice for one commit starts one run, and how the run ended decides the evidence (17.3, 18.3)', async () => {
  const { port, actions, caller, records } = wired();
  const asked = { commit: COMMIT, base: BASE_COMMIT, branch: 'self-improvement/x' };
  const first = await port.request(asked, caller);
  const second = await port.request(asked, caller);
  assert.ok(first.ok && second.ok);
  assert.equal(actions.dispatches.length, 1);
  // Both tickets read the one run.
  assert.deepEqual(await port.read(second.value, caller), { kind: 'Pending' });
  // Every request is recorded with the step that asked (E8), as the repository role, with the credential attached by the proxy.
  assert.ok(records.length >= 3);
  for (const record of records) {
    assert.equal(record.role, 'repository');
    assert.deepEqual(record.secret, { kind: 'Attached', id: 'repository-token' });
  }

  assert.deepEqual(await port.read(first.value, caller), { kind: 'Pending' });
  const [run] = actions.runs();
  assert.ok(run !== undefined);
  actions.finish(run.id, 'failure', []);
  const failed = await port.read(first.value, caller);
  assert.equal(failed.kind, 'Failed');
  assert.match(failed.kind === 'Failed' ? failed.message : '', /^the evaluation run ended as failure \(run https:\/\/github\.com\/e6qu\/fun-with-agents\/actions\/runs\/1000\)$/);
});

test('a verdict about another commit, or a ticket of another evaluator, is not evidence (X12)', async () => {
  const { port, actions, caller } = wired();
  const ticket = await port.request({ commit: COMMIT, base: BASE_COMMIT, branch: 'b' }, caller);
  assert.ok(ticket.ok);
  const [run] = actions.runs();
  assert.ok(run !== undefined);
  actions.finish(run.id, 'success', [verdictFile(accepted(BASE_COMMIT, 'd'.repeat(40)))]);
  const read = await port.read(ticket.value, caller);
  assert.equal(read.kind, 'Failed');
  assert.match(read.kind === 'Failed' ? read.message : '', /the verdict is of d{40} against b{40}, and c{40} against b{40} was asked for/);
  assert.deepEqual(await port.read(`local:${COMMIT}:${BASE_COMMIT}`, caller), { kind: 'Failed', message: `"local:${COMMIT}:${BASE_COMMIT}" is not a ticket of the GitHub Actions evaluator` });
  // A ticket without the time it was asked for cannot be bounded, so it is not one either.
  assert.equal((await port.read(`github-actions:${COMMIT}:${BASE_COMMIT}`, caller)).kind, 'Failed');
  // A run with no verdict in its artifact is no evidence either.
  const other = await port.request({ commit: 'e'.repeat(40), base: BASE_COMMIT, branch: 'b' }, caller);
  assert.ok(other.ok);
  const latest = actions.runs()[0];
  assert.ok(latest !== undefined);
  actions.finish(latest.id, 'success', [{ name: 'results.jsonl', text: '' }]);
  const empty = await port.read(other.value, caller);
  assert.match(empty.kind === 'Failed' ? empty.message : '', /holds no verdict\.json/);
});

test('an evaluation whose run is not listed within the configured bound has failed, with the reason; before that it is pending (17.3, 18.3)', async () => {
  const { port, caller } = wired();
  // Nothing was dispatched for this commit, as when the host accepted a dispatch of a disabled workflow.
  const bound = 1_800_000;
  const recent = await port.read(`github-actions:${COMMIT}:${BASE_COMMIT}:${String(Date.now() - 60_000)}`, caller);
  assert.deepEqual(recent, { kind: 'Pending' });
  const late = await port.read(`github-actions:${COMMIT}:${BASE_COMMIT}:${String(Date.now() - bound - 60_000)}`, caller);
  assert.equal(late.kind, 'Failed');
  assert.match(
    late.kind === 'Failed' ? late.message : '',
    /^no run of evaluate\.yml for c{40} against b{40} is listed among the latest 100 dispatch runs on main, 18\d\d seconds after the evaluation was asked for \(selfImprovement\.evaluator\.runListedWithinMs is 1800000\): the workflow may be disabled/,
  );
});

function edited(text: string, change: (config: { selfImprovement: { evaluator: { artifactHost: string; runListedWithinMs: number } }; egress: { bindings: { hosts: string[] }[]; rules: { id: string }[] } }) => void): string {
  const tree = JSON.parse(text);
  change(tree);
  return JSON.stringify(tree);
}

test('the configuration is refused unless the artifact host can be read and no secret goes there (X7, 17.3)', () => {
  const problems = (text: string): string => {
    const parsed = parseConfig(text, nodeToolRegistry().descriptors);
    return parsed.ok ? '' : describeConfigError(parsed.error);
  };
  assert.equal(problems(configText), '');
  assert.match(
    problems(edited(configText, (config) => {
      config.selfImprovement.evaluator.runListedWithinMs = 5_000;
    })),
    /selfImprovement\.evaluator\.runListedWithinMs is 5000; a run takes a moment to be listed, so it must be at least 60000/,
  );
  assert.match(
    problems(edited(configText, (config) => config.egress.rules.splice(config.egress.rules.findIndex((rule) => rule.id === 'evaluation-artifact-host'), 1))),
    /no egress rule lets role "repository" GET from selfImprovement\.evaluator\.artifactHost/,
  );
  assert.match(
    problems(edited(configText, (config) => config.egress.bindings.find((binding) => binding.hosts.includes('api.github.com'))?.hosts.push(EXAMPLE_ARTIFACT_HOST))),
    /the secret "repository-token" is bound to selfImprovement\.evaluator\.artifactHost/,
  );
  // Without the rule that starts the workflow, the session could ask for no evaluation: refused when parsed, not at the push.
  assert.match(
    problems(edited(configText, (config) => config.egress.rules.splice(config.egress.rules.findIndex((rule) => rule.id === 'evaluation-start'), 1))),
    /no egress rule lets role "repository" POST \/repos\/e6qu\/fun-with-agents\/actions\/workflows\/evaluate\.yml\/dispatches \(start the evaluation workflow\)/,
  );
});

test('the evaluation workflow names its runs, takes its inputs and uploads its verdict as the evaluator expects (17.2, 18.3)', () => {
  const workflow = readFileSync(new URL('../../../../.github/workflows/evaluate.yml', import.meta.url), 'utf8');
  // The title the evaluator finds a run by.
  const title = /^run-name: (.*)$/m.exec(workflow)?.[1] ?? '';
  assert.equal(title.replace('${{ inputs.candidate }}', 'C').replace('${{ inputs.base }}', 'B'), evaluationRunTitle('C', 'B'));
  // The inputs the evaluator sends are the workflow's inputs, all of them.
  const inputs = /^ {4}inputs:\n((?: {6}.*\n)+)/m.exec(workflow)?.[1] ?? '';
  const names = [...inputs.matchAll(/^ {6}([a-z]+):$/gm)].map((match) => match[1]);
  assert.deepEqual(names.sort(), ['arm', 'base', 'candidate', 'config', 'layer', 'runs', 'set', 'target']);
  // The artifact the evaluator downloads, and the verdict in it.
  assert.ok(workflow.includes(`name: ${evaluationArtifactName('${{ inputs.candidate }}')}`));
  assert.ok(workflow.includes(`/opt/fwa-evaluation/results/${VERDICT_FILE}`));
  assert.ok(workflow.includes(`--out "$WORK/results/${VERDICT_FILE}"`));
  // Started by hand or by the evaluator, never by a push or a pull request; and only on the default branch.
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n/m);
  assert.match(workflow, /if: github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
});

test('17.2, D19: nothing runs as the candidate\'s user while it can still read the default branch\'s checkout, and its package manager is not the candidate\'s choice (second review, W6)', () => {
  const workflow = readFileSync(new URL('../../../../.github/workflows/evaluate.yml', import.meta.url), 'utf8');
  const steps = [...workflow.matchAll(/^ {6}- name: (.*)$/gm)].map((match) => match[1] ?? '');
  const closed = steps.indexOf("Close the default branch's checkout to that user");
  const installed = steps.indexOf("Install the candidate's dependencies as that user");
  assert.ok(closed >= 0 && installed >= 0);
  // The install has the network and, before this order, could read the held-out tasks and the graders.
  assert.ok(closed < installed, 'the checkout is closed before the candidate is installed');
  // pnpm otherwise runs the version the candidate's package.json names, fetched for the purpose: code of the candidate's choosing.
  const runsAsCandidate = workflow.split('\n').filter((line) => line.includes('sudo -u "$CANDIDATE_USER"') && line.includes(' pnpm '));
  assert.ok(runsAsCandidate.length >= 2);
  for (const line of runsAsCandidate) assert.match(line, /--ignore-scripts --ignore-pnpmfile --config\.manage-package-manager-versions=false/);
});
