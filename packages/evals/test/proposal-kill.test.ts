// A kill at any point of the proposal flow (18.3, design 13): the session is
// run in its own process against the repository-host stand-in and killed with
// SIGKILL at a chosen point, then opened again here. Whatever the point, the
// host ends with one branch and one pull request, asked for once.
//
// A scripted model cannot look at what it is told and decide, so the script
// calls each step twice: the second call is what a model does after "outcome
// unknown", and after a step that did complete it must change nothing.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { some } from '@fwa/core';
import type { ReviewAspect } from '@fwa/self';
import { agentProcess } from '@fwa/host-node/testing';
import { EXAMPLE_REPOSITORY, TEST_SECRETS, acceptedEvidence, call, reply, say, scriptedEvaluation, scriptedProviderByAgent } from '../src/index.ts';
import { fakeRepositoryHost, readHostState } from '../src/fixtures/repository-host.ts';
import type { ScriptedReply } from '../src/index.ts';
import { openEvaluated, settled, tempDirectory, toolResults } from './support.ts';
import { ASPECTS, BASE, REGRESSION, SOURCE, changed, claim, config, proposing, resultSeq, reviewBrief, told, turn } from './proposal-support.ts';

const driver = fileURLToPath(new URL('../src/drivers/proposal-driver.ts', import.meta.url));
const PROMPT = 'Find a fault in yourself, fix it and open a pull request.';
const TITLE = 'Name the missing file in read_file errors';

const BUG = {
  summary: 'read_file does not say which file is missing',
  expected: 'the error names the path that was asked for',
  actual: 'the error is generic',
  severity: 'low',
  component: 'tools',
  reproduction: { kind: 'Description', text: 'read a file that is not there' },
  untrusted: false,
};

/** The first calls of the turn. Their results are the same in every run, so one run without a kill tells the record's id and where the cited result is. */
const opening: readonly ScriptedReply[] = [reply(call('a1', 'run_code', { code: 'return "regression case: 1 passed";' })), reply(call('a2', 'record_bug', BUG))];

function twice(id: string, tool: string, args: object): ScriptedReply[] {
  return [reply(call(`${id}a`, tool, args)), reply(call(`${id}b`, tool, args))];
}

/** The whole flow in one turn, each step called twice. */
function wholeFlow(record: string, ran: number): { readonly [agent: string]: ScriptedReply[] } {
  const proposal = `${record}.1`;
  const root = `/proposals/${proposal}`;
  const report = { title: TITLE, claims: [claim(ran, 'regression case: 1 passed')] };
  const reviewing = (aspect: ReviewAspect): ScriptedReply[] => [
    reply(call('r1', 'review_finding', { proposal, aspect, severity: 'note', path: SOURCE, text: `the ${aspect} reviewer has a remark` })),
    ...twice('r2', 'review_done', { proposal, aspect }),
    reply(say(`The ${aspect} review is complete.`)),
  ];
  return {
    main: [
      ...opening,
      ...twice('b', 'proposal_begin', { record }),
      ...twice('c', 'write_file', { path: `${root}/packages/tools/test/regressions/${record}.test.ts`, content: REGRESSION }),
      ...twice('d', 'proposal_regression', { proposal, package: 'tools' }),
      ...twice('e', 'write_file', { path: `${root}/${SOURCE}`, content: changed }),
      ...twice('f', 'proposal_change', { proposal }),
      ...twice('g', 'proposal_tests', { proposal, results: [{ agent: 'main', seq: ran }] }),
      ...twice('h', 'proposal_push', { proposal, message: TITLE }),
      reply(...ASPECTS.map((aspect, index) => call(`s${String(index + 1)}`, 'spawn', reviewBrief(proposal, aspect)))),
      ...twice('w', 'wait', { children: ['main.1', 'main.2', 'main.3', 'main.4'] }),
      ...twice('i', 'proposal_report', { proposal, report }),
      ...twice('j', 'proposal_submit', { proposal }),
      reply(say('The pull request is open.')),
    ],
    'main.1': reviewing('correctness'),
    'main.2': reviewing('principles'),
    'main.3': reviewing('security'),
    'main.4': reviewing('tests'),
  };
}

/** Runs the session in another process until it kills itself at `dieAt`. Returns the points it reached. */
function runUntilKilled(directory: string, script: object, dieAt: string, stateFile: string): Promise<string[]> {
  const configFile = join(directory, 'config.json');
  const scriptFile = join(directory, 'script.json');
  writeFileSync(configFile, config);
  writeFileSync(scriptFile, JSON.stringify(script));
  const started = agentProcess(driver, [directory, configFile, scriptFile, PROMPT, dieAt, stateFile], directory, configFile);
  return new Promise((resolve, reject) => {
    const child = spawn(started.command, started.args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', (chunk: Uint8Array) => (output += new TextDecoder().decode(chunk)));
    child.stderr.on('data', (chunk: Uint8Array) => (errors += new TextDecoder().decode(chunk)));
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('error', reject);
    child.on('close', (_code, signal) => {
      clearTimeout(timer);
      const reached = output.split('\n').filter((line) => line !== '');
      if (signal !== 'SIGKILL' || reached[reached.length - 1] !== dieAt) reject(new Error(`the driver should die by SIGKILL at ${dieAt}; it reached ${reached.slice(-3).join(', ')}; stderr: ${errors}`));
      else resolve(reached);
    });
  });
}

interface AfterKill {
  readonly dieAt: string;
  /** What the host held when the process died. */
  readonly branchesAtKill: number;
  readonly pullRequestsAtKill: number;
  readonly branches: number;
  readonly pullRequests: number;
  readonly pullRequestsAskedFor: number;
  readonly evaluationsAskedFor: number;
  readonly lastSubmit: string;
  readonly title: string;
}

async function killedAndResumed(record: string, ran: number, dieAt: string): Promise<AfterKill> {
  const directory = tempDirectory('kill-proposal');
  const stateFile = join(directory, 'host-state.json');
  const script = wholeFlow(record, ran);
  await runUntilKilled(directory, script, dieAt, stateFile);
  const atKill = readHostState(stateFile);

  // The same host, as it was left, and the same script; the evaluation is asked of a source that answers the same for the same commit.
  const host = fakeRepositoryHost({ ...EXAMPLE_REPOSITORY, token: TEST_SECRETS.FWA_REPOSITORY_TOKEN, stateFile: some(stateFile), applied: () => undefined });
  const evaluation = scriptedEvaluation(acceptedEvidence);
  const scripted = scriptedProviderByAgent('anthropic', script);
  const opened = await openEvaluated(directory, config, scripted.provider, host.fetch, TEST_SECRETS, some(evaluation.port));
  try {
    const state = await settled(opened, 120_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } }, `after a kill at ${dieAt}`);
    const requests = scripted.requestsOf('main');
    const results = toolResults(requests[requests.length - 1]?.items ?? []);
    const after = readHostState(stateFile);
    return {
      dieAt,
      branchesAtKill: atKill.references.length,
      pullRequestsAtKill: atKill.pullRequests.length,
      branches: after.references.length,
      pullRequests: after.pullRequests.length,
      pullRequestsAskedFor: after.requests.filter((request) => request.method === 'POST' && request.path === `${BASE}/pulls`).length,
      evaluationsAskedFor: evaluation.requests.length,
      lastSubmit: results[results.length - 1] ?? '',
      title: after.pullRequests[0]?.title ?? '',
    };
  } finally {
    await opened.workspace.terminate();
  }
}

/** Runs `work` over `items`, a few at a time: each is a process and a session, and they are not light. */
async function inBatches<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let start = 0; start < items.length; start += size) out.push(...(await Promise.all(items.slice(start, start + size).map(work))));
  return out;
}

// Between any two steps, and inside the two steps that have effects outside the session: the push (requests 1 to 6 of the host) and the pull request (7 and 8).
const KILL_POINTS = [
  'result:proposal_begin:1',
  'call:proposal_regression:1',
  'result:proposal_change:1',
  'result:proposal_tests:1',
  // The running commit was read; nothing is created yet.
  'host:1',
  // The second file object is created.
  'host:3',
  // The commit is created and no branch names it.
  'host:5',
  // The branch is created, and the session was never told.
  'host:6',
  // The evaluation was asked for, and the session was never told.
  'evaluation',
  'result:proposal_push:1',
  // The reviewers are started and none has been waited for.
  'call:wait:1',
  'result:proposal_report:1',
  // The pull request was looked for and not found.
  'host:7',
  // The pull request is open, and the session was never told.
  'host:8',
];

test('M8: a kill between any two steps of a proposal resumes without a second branch or pull request (18.3, design 13)', async () => {
  // One run of the opening calls, to learn the record's id and where the cited result is in the log.
  const first = await proposing('kill-calibrate', acceptedEvidence);
  let record: string;
  let ran: number;
  try {
    await turn(first, PROMPT, [...opening, reply(say('Stopped here.'))]);
    ran = resultSeq(first, 'a1');
    record = /^Ok: recorded as (bug-[0-9a-f]+)$/.exec(told(first)[1] ?? '')?.[1] ?? '';
    assert.notEqual(record, '');
  } finally {
    await first.opened.workspace.terminate();
  }

  const outcomes = await inBatches(KILL_POINTS, 4, (dieAt) => killedAndResumed(record, ran, dieAt));
  for (const outcome of outcomes) {
    const where = `after a kill at ${outcome.dieAt}`;
    assert.equal(outcome.branches, 1, `${where}: one branch`);
    assert.equal(outcome.pullRequests, 1, `${where}: one pull request`);
    assert.equal(outcome.pullRequestsAskedFor, 1, `${where}: the pull request was asked for once`);
    assert.equal(outcome.title, TITLE, where);
    // The last call of the script is a second proposal_submit. It finds the pull request open, or opens it if the first call died before asking.
    assert.match(outcome.lastSubmit, /^Ok: the pull request is (already )?open: https:\/\/api\.github\.com\/e6qu\/fun-with-agents\/pull\/1/, where);
    // Asked again only if the session never learned the ticket; the source gives the same ticket for the same commit.
    assert.ok(outcome.evaluationsAskedFor <= 1, where);
  }
  // The kill points are where they are said to be: these are the states the host was left in.
  const atKill = new Map(outcomes.map((outcome) => [outcome.dieAt, outcome]));
  assert.equal(atKill.get('host:5')?.branchesAtKill, 0);
  assert.equal(atKill.get('host:6')?.branchesAtKill, 1);
  assert.equal(atKill.get('host:7')?.pullRequestsAtKill, 0);
  assert.equal(atKill.get('host:8')?.pullRequestsAtKill, 1);
});
