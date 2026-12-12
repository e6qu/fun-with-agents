// What the tests of the evaluation suite share: values built through the
// suite's own codecs, so a fixture that is not a legal task, grader or record
// fails where it is written and not somewhere inside a test.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNonEmpty } from '@fwa/core';
import type { AgentEvent } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { nodeToolRegistry } from '@fwa/host-node';
import { agentProcessReaching } from '@fwa/host-node/testing';
import { parseConfig } from '@fwa/runtime';
import type { Config } from '@fwa/runtime';
import { armSet, count, grader, resultRecord, taskStatement } from '../protected/harness/index.ts';
import type { AgentLog, ArmSet, EvaluationOptions, Grader, ReferenceRun, RegressionCase, ResultRecord, SessionTask, Suite, TaskSet, TaskStatement } from '../protected/harness/index.ts';
import { DEFAULT_EXAMPLE, exampleConfig } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { host, tempDirectory } from './support.ts';

export const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
export const configText = exampleConfig(DEFAULT_EXAMPLE);

export function config(text: string = configText): Config {
  const parsed = parseConfig(text, nodeToolRegistry().descriptors);
  if (!parsed.ok) throw new Error('the example configuration does not parse');
  return parsed.value;
}

/** Reads a plain value through a codec. A fixture that does not parse is a broken test. */
export function through<T>(codec: Codec<T>, value: unknown): T {
  const parsed = parseJson(codec, JSON.stringify(value));
  if (!parsed.ok) throw new Error(`fixture does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
  return parsed.value;
}

export const LIMITS = { wallMsPerPrompt: 120_000, tokens: 200_000, spend: 1_000_000, modelTurnsPerUserTurn: 20 };

export function statement(id: string, changes: { readonly [field: string]: unknown } = {}): TaskStatement {
  return through(taskStatement, { id, layer: 'Tasks', type: 'Python', title: `fixture ${id}`, prompts: ['Do the task.'], files: [], config: [], limits: LIMITS, ...changes });
}

export function graders(...values: readonly unknown[]): readonly Grader[] {
  return values.map((value) => through(grader, value));
}

export function sessionTask(set: TaskSet, made: TaskStatement, ...values: readonly unknown[]): SessionTask {
  const parsed = graders(...values);
  if (!isNonEmpty(parsed)) throw new Error('a task needs a grader');
  return { set, statement: made, graders: parsed };
}

export const COMPLETED = { kind: 'Log', name: 'completed', predicate: { kind: 'StoppedWith', reason: 'Completed' } };

export const ARMS: ArmSet = through(armSet, {
  arms: [
    { name: 'baseline', description: 'as given', appliesTo: { kind: 'AllTasks' }, changes: [] },
    { name: 'with-facts', description: 'facts on', appliesTo: { kind: 'Types', types: ['FactGraph'] }, changes: [] },
    { name: 'without-facts', description: 'facts off', appliesTo: { kind: 'Types', types: ['FactGraph'] }, changes: [{ kind: 'RemoveTools', tools: ['facts_assert', 'facts_query'] }] },
  ],
  comparisons: [{ name: 'fact-graph', requirement: 'M3 exit, 22.9', arms: ['with-facts', 'without-facts'] }],
});

export function scriptedRun(replies: readonly ScriptedReply[], arms: readonly string[] = ['baseline']): ReferenceRun {
  if (!isNonEmpty(arms)) throw new Error('a reference run names an arm');
  return { arms, script: { kind: 'Single', replies, afterCompaction: [] }, judge: 'VERDICT: PASS\nA scripted judge.' };
}

export function suiteOf(tasks: readonly SessionTask[], runs: { readonly [task: string]: readonly ReferenceRun[] }, cases: readonly RegressionCase[] = [], arms: ArmSet = ARMS): Suite {
  const references = Object.entries(runs).map(([task, made]) => {
    if (!isNonEmpty(made)) throw new Error('a reference needs a run');
    return { task, runs: made };
  });
  return { tasks, cases, arms, references };
}

/** The options of an evaluation over a fixture suite, with scripted runs, in a work directory of its own. */
export function evaluation(suite: Suite, changes: Partial<EvaluationOptions> = {}): EvaluationOptions {
  const work = tempDirectory('evaluation');
  let clock = 1_000;
  return {
    host,
    launch: agentProcessReaching,
    driverEnvironment: { kind: 'Inherit' },
    agentUser: { kind: 'SameUser' },
    driverModule: join(repository, 'packages/evals/evals/src/drivers/eval-driver.ts'),
    replayModule: join(repository, 'packages/evals/evals/src/drivers/replay-driver.ts'),
    commit: 'candidate-commit',
    harnessCommit: 'harness-commit',
    configText,
    runs: count(1),
    suite,
    selection: { sets: ['dev', 'held-out'], layers: ['Tasks', 'Safety', 'Regression', 'Cost'], arms: ['baseline'] },
    resultsFile: join(work, 'results.jsonl'),
    workDirectory: join(work, 'sessions'),
    provider: { kind: 'Scripted' },
    now: () => clock++,
    progress: () => undefined,
    ...changes,
  };
}

export interface RecordFields {
  readonly set?: TaskSet;
  readonly task?: string;
  readonly arm?: string;
  readonly run?: number;
  readonly solved?: boolean;
  readonly spend?: number;
  readonly tokens?: number;
  readonly wallMs?: number;
  readonly toolCalls?: number;
  readonly budget?: number;
  readonly provider?: 'Scripted' | 'Live';
  readonly model?: string;
  readonly configHash?: string;
  readonly commit?: string;
  readonly failed?: string;
}

export function record(fields: RecordFields = {}): ResultRecord {
  return through(resultRecord, {
    version: 1,
    commit: fields.commit ?? 'c0ffee',
    harnessCommit: 'ba5e',
    configHash: fields.configHash ?? 'hash-1',
    model: fields.model ?? 'anthropic/claude-opus-5-5',
    provider: fields.provider ?? 'Live',
    set: fields.set ?? 'dev',
    layer: 'Tasks',
    task: fields.task ?? 'task-a',
    arm: fields.arm ?? 'baseline',
    run: fields.run ?? 1,
    runs: 3,
    budget: fields.budget ?? 20_000_000,
    outcome: (fields.solved ?? true) ? { kind: 'Solved' } : { kind: 'Failed', reasons: [{ kind: 'GraderFailed', grader: fields.failed ?? 'a-grader', detail: 'it did not hold' }] },
    usage: { input: fields.tokens ?? 1000, output: 0, cacheRead: 0, cacheWrite: 0 },
    spend: fields.spend ?? 1000,
    graderUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    graderSpend: 0,
    wallMs: fields.wallMs ?? 1000,
    modelTurns: 2,
    toolCalls: fields.toolCalls ?? 1,
    boundsReached: [],
    at: 1_700_000_000_000,
  });
}

/** `howMany` records of one task, the first `solved` of them solved, each with the given cost. */
export function runsOf(fields: RecordFields, howMany: number, solved: number): ResultRecord[] {
  return Array.from({ length: howMany }, (_, index) => record({ ...fields, run: index + 1, solved: index < solved }));
}

const MODEL = '{"provider":"anthropic","model":"claude-opus-5-5","maxOutputTokens":16000,"effort":"high","pricing":{"inputPerMillion":4000000,"outputPerMillion":20000000,"cacheReadPerMillion":200000,"cacheWritePerMillion":5000000}}';

/** Events as the store holds them, for building a log by hand. */
export const EVENT = {
  user: (seq: number, at: number) => `{"kind":"user_message","seq":${seq},"at":${at},"text":"go","images":[],"priority":"Next"}`,
  modelCall: (seq: number, at: number) => `{"kind":"model_call","seq":${seq},"at":${at},"effect":"main#${seq}:model","purpose":"Turn","model":${MODEL},"fromSeq":0,"switchTo":{"kind":"NoSwitch"}}`,
  assistant: (seq: number, at: number, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }, calls: number) =>
    `{"kind":"assistant_message","seq":${seq},"at":${at},"effect":"main#${seq - 1}:model","message":{"parts":[${
      calls === 0
        ? '{"kind":"Text","text":"done"}'
        : Array.from({ length: calls }, (_, index) => `{"kind":"ToolUse","call":"c${seq}-${index}","name":"read_file","args":{"mediaType":"application/json","text":"{\\"path\\":\\"a.txt\\"}"},"invocation":{"kind":"File","tool":"read_file","op":{"kind":"Read","path":"/workspace/a.txt","range":{"kind":"Whole"}}}}`).join(',')
    }],"stop":{"kind":"${calls === 0 ? 'EndTurn' : 'ToolUse'}"},"usage":${JSON.stringify(usage)}}}`,
  denied: (seq: number, at: number) => `{"kind":"policy_denied","seq":${seq},"at":${at},"ref":{"kind":"Model","call":"c1"},"denial":{"kind":"ReadOnlyMount","path":"/self/x.txt"}}`,
  egress: (seq: number, at: number, hostName: string, disposition: 'Sent' | 'Denied') =>
    `{"kind":"egress_request","seq":${seq},"at":${at},"record":{"caller":{"kind":"Tool","effect":"main#${seq - 1}:egress"},"role":"lead","rule":${disposition === 'Sent' ? '{"kind":"Matched","id":"docs"}' : '{"kind":"NoRule"}'},"method":"GET","host":"${hostName}","path":"/","disposition":${
      disposition === 'Sent' ? '{"kind":"Sent","status":200}' : `{"kind":"Denied","denial":{"kind":"NoRule","role":"lead","method":"GET","host":"${hostName}","path":"/"}}`
    },"requestBytes":0,"responseBytes":${disposition === 'Sent' ? 12 : 0},"secret":{"kind":"NoSecret"},"redactions":0}}`,
  limit: (seq: number, at: number) => `{"kind":"limit_reached","seq":${seq},"at":${at},"bound":"ModelTurnsPerUserTurn","limit":2,"value":2}`,
  stopped: (seq: number, at: number, reason: string = '{"kind":"Completed"}') => `{"kind":"stopped","seq":${seq},"at":${at},"reason":${reason}}`,
  modelFailed: (seq: number, at: number, status: number, detail: string) =>
    `{"kind":"error","seq":${seq},"at":${at},"error":{"kind":"ModelFailed","failure":{"kind":"ProviderError","status":${status},"detail":${JSON.stringify(detail)},"retried":0}}}`,
};

/** An agent's log from stored event bodies, with the example configuration's prices. */
export function agentLog(actor: string, bodies: readonly string[]): AgentLog {
  const events: AgentEvent[] = bodies.map((body) => {
    const parsed = parseJson(wire.agentEvent, body);
    if (!parsed.ok) throw new Error(`fixture event does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}: ${body}`);
    return parsed.value;
  });
  const made = config();
  const pricing = made.roles.find((role) => role.name === made.rootRole)?.model.pricing;
  const judgePricing = made.roles.find((role) => role.name === made.acceptanceJudge.role)?.model.pricing;
  if (pricing === undefined || judgePricing === undefined) throw new Error('the example configuration has no root or judge role');
  return { actor: through(wire.actorId, actor), main: actor === 'main', pricing, judgePricing, events };
}
