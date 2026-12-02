// What the tests of the proposal flow share (18.3, 17.4): a session in `propose`
// mode with the scripted model, a stand-in for the repository host under the
// real egress proxy, and a scripted source of evaluation evidence.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hashText, none, some } from '@fwa/core';
import type { ModelRequest } from '@fwa/core';
import type { EvaluationOutcome, ReviewAspect } from '@fwa/self';
import type { Config, EvaluationPort } from '@fwa/runtime';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { wire } from '@fwa/codec';
import { DEFAULT_EXAMPLE, EXAMPLE_REPOSITORY, REVIEWER_ROLES, TEST_SECRETS, call, exampleConfig, reply, say, scriptedEvaluation, scriptedProviderByAgent } from '../src/index.ts';
import type { ScriptedEvaluation, ScriptedReply } from '../src/index.ts';
import { fakeRepositoryHost } from '../src/fixtures/repository-host.ts';
import type { FakeRepositoryHost } from '../src/fixtures/repository-host.ts';
import { log, openEvaluated, settled, tempDirectory, toolResults } from './support.ts';
import type { Opened } from './support.ts';

export const config = exampleConfig({ ...DEFAULT_EXAMPLE, selfImprovement: 'propose' });
export const BASE = `/repos/${EXAMPLE_REPOSITORY.owner}/${EXAMPLE_REPOSITORY.name}`;
export const SOURCE = 'packages/agent/tools/src/workspace/file-tools.ts';
export const original = readFileSync(fileURLToPath(new URL(`../../../../${SOURCE}`, import.meta.url)), 'utf8');
export const changed = `${original}\n// The scripted change of the proposal test.\n`;
export const REGRESSION = "import { test } from 'node:test';\n\ntest('reading a file that is not there says which file', () => {\n  // The scripted regression case of the proposal test.\n});\n";
export const ASPECTS: readonly ReviewAspect[] = ['correctness', 'principles', 'security', 'tests'];

export type Scripts = {
  readonly main: ScriptedReply[];
  readonly 'main.1': ScriptedReply[];
  readonly 'main.2': ScriptedReply[];
  readonly 'main.3': ScriptedReply[];
  readonly 'main.4': ScriptedReply[];
};

/** A session in `propose` mode, whatever its evidence comes from. */
export interface ProposalSession {
  readonly opened: Opened;
  readonly scripts: Scripts;
  readonly host: FakeRepositoryHost;
  readonly requestsOf: (agent: string) => readonly ModelRequest[];
  readonly everyRequest: () => string;
}

export interface Proposing extends ProposalSession {
  readonly evaluation: ScriptedEvaluation;
}

/** A session in `propose` mode. The scripts start empty and are filled turn by turn, as the test learns ids from the results. */
export async function proposing(name: string, outcome: (base: string, commit: string) => EvaluationOutcome): Promise<Proposing> {
  const scripts: Scripts = { main: [], 'main.1': [], 'main.2': [], 'main.3': [], 'main.4': [] };
  const scripted = scriptedProviderByAgent('anthropic', scripts);
  const host = fakeRepositoryHost({ ...EXAMPLE_REPOSITORY, token: TEST_SECRETS.FWA_REPOSITORY_TOKEN, stateFile: none, applied: () => undefined });
  const evaluation = scriptedEvaluation(outcome);
  const opened = await openEvaluated(tempDirectory(name), config, scripted.provider, host.fetch, TEST_SECRETS, some(evaluation.port));
  return { opened, scripts, host, evaluation, requestsOf: scripted.requestsOf, everyRequest: () => JSON.stringify(scripted.requests) };
}

/**
 * A session in `propose` mode with `configText`, whose evidence comes from the
 * port `evaluation` makes of the parsed configuration, and whose network is
 * what `network` makes of the repository host's stand-in.
 */
export async function proposingWith(
  name: string,
  configText: string,
  network: (host: FakeRepositoryHost) => typeof fetch,
  evaluation: (config: Config) => EvaluationPort,
): Promise<ProposalSession> {
  const scripts: Scripts = { main: [], 'main.1': [], 'main.2': [], 'main.3': [], 'main.4': [] };
  const scripted = scriptedProviderByAgent('anthropic', scripts);
  const host = fakeRepositoryHost({ ...EXAMPLE_REPOSITORY, token: TEST_SECRETS.FWA_REPOSITORY_TOKEN, stateFile: none, applied: () => undefined });
  const port = evaluation(parseSessionConfig(configText));
  const opened = await openEvaluated(tempDirectory(name), configText, scripted.provider, network(host), TEST_SECRETS, some(port));
  return { opened, scripts, host, requestsOf: scripted.requestsOf, everyRequest: () => JSON.stringify(scripted.requests) };
}

/** Sends a user message and waits for the main agent to finish the turn. */
export async function turn(session: ProposalSession, prompt: string, replies: readonly ScriptedReply[]): Promise<void> {
  session.scripts.main.push(...replies);
  session.opened.session.send(prompt, 'Next');
  // The agent is stopped from the turn before; wait until this message is in the log.
  const sent = Date.now();
  while (!log(session.opened).some((event) => event.kind === 'user_message' && event.text === prompt)) {
    if (Date.now() - sent > 30_000) throw new Error('the message was not taken up');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const state = await settled(session.opened, 120_000);
  assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } }, `the turn "${prompt}" did not complete`);
}

/** What the main agent was told its tool calls returned, in order. */
export function told(session: ProposalSession): string[] {
  const requests = session.requestsOf('main');
  const last = requests[requests.length - 1];
  return last === undefined ? [] : toolResults(last.items);
}

/** The sequence number of the result of the main agent's call `id`. */
export function resultSeq(session: ProposalSession, id: string): number {
  const found = log(session.opened).find((event) => event.kind === 'tool_result' && event.ref.kind === 'Model' && event.ref.call === id);
  if (found === undefined) throw new Error(`no result of call ${id}`);
  return found.seq;
}

/** Turn 1: the agent meets a fault in its own behaviour and records it, with the sequence from its log. */
export async function recordTheBug(session: ProposalSession): Promise<string> {
  await turn(session, 'Look for a fault in yourself and record it.', [
    reply(call('b1', 'read_file', { path: 'missing.txt' })),
    reply(
      call('b2', 'record_bug', {
        summary: 'read_file does not say which file is missing',
        expected: 'the error names the path that was asked for',
        actual: 'the error is generic',
        severity: 'low',
        component: 'tools',
        reproduction: { kind: 'Log', from: 0, through: 1_000_000 },
        untrusted: false,
      }),
    ),
    reply(say('Recorded.')),
  ]);
  const recorded = /^Ok: recorded as (bug-[0-9a-f]+)$/.exec(told(session)[1] ?? '');
  assert.ok(recorded !== null, `record_bug answered: ${told(session)[1] ?? ''}`);
  return recorded[1] ?? '';
}

/** Turn 2: the checkout, the regression case first, then the change, and a run in the sandbox. */
export async function prepareTheChange(session: ProposalSession, record: string, source: string): Promise<{ readonly proposal: string; readonly root: string }> {
  const proposal = `${record}.1`;
  const root = `/proposals/${proposal}`;
  await turn(session, 'Propose a fix for it.', [
    reply(call('c1', 'proposal_begin', { record })),
    reply(call('c2', 'write_file', { path: `${root}/packages/agent/tools/test/regressions/${record}.test.ts`, content: REGRESSION })),
    reply(call('c3', 'proposal_regression', { proposal, package: 'tools' })),
    // PJ5: the source is read before it is changed.
    reply(call('c4r', 'read_file', { path: `${root}/${source}` }), call('c4', 'write_file', { path: `${root}/${source}`, content: changed })),
    reply(call('c5', 'proposal_change', { proposal })),
    reply(call('c6', 'run_code', { code: 'return "regression case: 1 passed";' })),
    reply(say('The change is ready.')),
  ]);
  return { proposal, root };
}

export const reviewBrief = (proposal: string, aspect: ReviewAspect): object => ({
  role: REVIEWER_ROLES[aspect],
  objective: `Review proposal ${proposal} for ${aspect}.`,
  context: [{ kind: 'Note', text: `The proposal is ${proposal}.` }],
  boundaries: { kind: 'ReadOnly' },
  output: { kind: 'Text' },
  acceptance: [{ kind: 'ModelJudged', name: 'reviewed', criterion: 'The review is complete.' }],
  step_cap: 8,
  budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
});

/** The four reviewers, one reply with four calls, and the wait for them. */
export function spawnReviewers(proposal: string): ScriptedReply[] {
  return [reply(...ASPECTS.map((aspect, index) => call(`s${String(index + 1)}`, 'spawn', reviewBrief(proposal, aspect)))), reply(call('w1', 'wait', { children: ['main.1', 'main.2', 'main.3', 'main.4'] }))];
}

/** A reviewer that reads the proposal, records one finding and completes its review. */
export function reviewer(proposal: string, root: string, aspect: ReviewAspect, severity: string): ScriptedReply[] {
  return [
    reply(call('r1', 'proposal_status', { proposal }), call('r2', 'read_file', { path: `${root}/${SOURCE}` })),
    reply(call('r3', 'review_finding', { proposal, aspect, severity, path: SOURCE, text: `the ${aspect} reviewer has a remark` })),
    reply(call('r4', 'review_done', { proposal, aspect })),
    reply(say(`The ${aspect} review is complete.`)),
  ];
}

/** The id the session gives a finding: named by what it says, so recording it again is the same finding. */
export function findingId(agent: string, aspect: string, severity: string, text: string): string {
  return `${aspect}-${hashText([agent, severity, SOURCE, text].join('\u0000')).slice(0, 10)}`;
}

export function claim(seq: number, quote: string): object {
  return { statement: 'A program run in the sandbox returned the quoted text.', result: { agent: 'main', seq }, tool: 'run_code', outcome: 'Succeeded', quote };
}

export function everyLog(opened: Opened): string {
  return opened.session
    .agentIds()
    .map((agent) => opened.session.read(agent, 0, Number.MAX_SAFE_INTEGER).map((event) => wire.agentEvent.encode(event)).join('\n'))
    .join('\n');
}
