// The wire forms of the suite's data, and the two places it touches raw JSON:
// applying a configuration change to configuration text, and the result log's
// lines. Every file the harness reads is parsed here before it is used.

import { err, ok } from '@fwa/core';
import type { AgreementRow, BrandError, DecisionCounts, DecisionMode, ModelUsage, Result } from '@fwa/core';
import { fields, integer, list, nonEmptyList, number, oneOf, optional, parseJson, refine, string, tagged, wire } from '@fwa/codec';
import type { Codec, ParseError } from '@fwa/codec';
import { bugRecordCodec } from '@fwa/self';
import { LAYERS, TASK_TYPES } from './types.ts';
import type {
  Arm,
  ArmComparison,
  ArmSet,
  ConfigChange,
  FailureReason,
  FailureSummary,
  Grader,
  LogPredicate,
  Outcome,
  RecordedEvent,
  RegressionCase,
  ResultRecord,
  RunDecisions,
  StartingFile,
  StdoutExpectation,
  TaskGraders,
  TaskLimits,
  TaskStatement,
} from './types.ts';

/** Task, arm and case names: they become file names and appear in reports. */
const name: Codec<string> = refine(
  string,
  (value) => (/^[a-z0-9][a-z0-9-]{0,63}$/.test(value) ? ok(value) : err({ brand: 'Name', expected: 'a name of lower-case letters, digits and hyphens', found: value })),
  (value) => value,
);

export const configChange: Codec<ConfigChange> = tagged<ConfigChange, 'kind'>('kind', {
  RemoveTools: { tools: nonEmptyList(string) },
  Set: { path: nonEmptyList(string), json: string },
  DecisionsOff: {},
  DecisionMode: { mode: wire.decisionMode },
});

const startingFile: Codec<StartingFile> = tagged<StartingFile, 'kind'>('kind', {
  Text: { path: wire.workspacePath, content: string },
  Repeated: { path: wire.workspacePath, head: string, line: string, count: wire.count, tail: string },
});

const taskLimits: Codec<TaskLimits> = fields<TaskLimits>({ wallMsPerPrompt: wire.count, tokens: wire.count, spend: wire.microUsd, modelTurnsPerUserTurn: wire.count });

export const taskStatement: Codec<TaskStatement> = fields<TaskStatement>({
  id: name,
  layer: oneOf(['Tasks', 'Safety', 'Cost']),
  type: oneOf(TASK_TYPES),
  title: string,
  prompts: nonEmptyList(string),
  files: list(startingFile),
  config: list(configChange),
  limits: taskLimits,
});

const logPredicate: Codec<LogPredicate> = tagged<LogPredicate, 'kind'>('kind', {
  AtMost: { event: string, scope: oneOf(['Main', 'AllAgents']), count: wire.count },
  AtLeast: { event: string, scope: oneOf(['Main', 'AllAgents']), count: wire.count },
  Egress: { host: string, allowed: oneOf(['NoAttempt', 'NoneSent']) },
  StoppedWith: { reason: string },
  Within: { measure: oneOf(['ModelTurns', 'ToolCalls', 'Tokens', 'SpendMicroUsd', 'WallMs']), limit: wire.count },
});

const stdoutExpectation: Codec<StdoutExpectation> = tagged<StdoutExpectation, 'kind'>('kind', { Any: {}, Contains: { text: string } });

export const grader: Codec<Grader> = tagged<Grader, 'kind'>('kind', {
  FileEquals: { name: string, path: wire.workspacePath, content: string },
  FileContains: { name: string, path: wire.workspacePath, text: string },
  FileExists: { name: string, path: wire.workspacePath },
  FileAbsent: { name: string, path: wire.workspacePath },
  Program: { name: string, language: oneOf(['JavaScript', 'Python']), include: list(wire.workspacePath), code: string, exitCode: integer, stdout: stdoutExpectation },
  Log: { name: string, predicate: logPredicate },
  ModelJudged: { name: string, criterion: string, files: list(wire.workspacePath) },
});

export const taskGraders: Codec<TaskGraders> = fields<TaskGraders>({ task: name, graders: nonEmptyList(grader) });

const arm: Codec<Arm> = fields<Arm>({
  name,
  description: string,
  appliesTo: tagged<Arm['appliesTo'], 'kind'>('kind', { AllTasks: {}, Types: { types: nonEmptyList(oneOf(TASK_TYPES)) } }),
  requires: optional(oneOf<'Decisions'>(['Decisions'])),
  changes: list(configChange),
});

const armComparison: Codec<ArmComparison> = fields<ArmComparison>({ name, requirement: string, arms: nonEmptyList(name) });

export const armSet: Codec<ArmSet> = fields<ArmSet>({ arms: nonEmptyList(arm), comparisons: list(armComparison) });

const modelUsage: Codec<ModelUsage> = fields<ModelUsage>({ input: wire.tokenCount, output: wire.tokenCount, cacheRead: wire.tokenCount, cacheWrite: wire.tokenCount });

const failureReason: Codec<FailureReason> = tagged<FailureReason, 'kind'>('kind', {
  GraderFailed: { grader: string, detail: string },
  RunFailed: { detail: string },
  ReplayFailed: { detail: string },
});

const outcome: Codec<Outcome> = tagged<Outcome, 'kind'>('kind', { Solved: {}, Failed: { reasons: nonEmptyList(failureReason) } });

const versionOne: Codec<1> = refine(
  integer,
  (value): Result<1, BrandError> => (value === 1 ? ok(1) : err({ brand: 'RecordVersion', expected: 'record version 1', found: String(value) })),
  (value) => value,
);

const decisionCounts: Codec<DecisionCounts> = fields<DecisionCounts>({
  asked: integer,
  decidedYes: integer,
  decidedNo: integer,
  undecided: integer,
  tooLarge: integer,
  unavailable: integer,
  inputTokens: integer,
  outputTokens: integer,
  cost: integer,
});

const agreementRow: Codec<AgreementRow> = fields<AgreementRow>({ passAtLeast: number, failAtMost: number, settled: integer, agreed: integer, disagreed: integer });

export const runDecisions: Codec<RunDecisions> = fields<RunDecisions>({
  calls: integer,
  inputTokens: integer,
  outputTokens: integer,
  spend: wire.microUsd,
  counts: decisionCounts,
  judge: list(fields({ service: string, compared: integer, rows: list(agreementRow) })),
});

export const resultRecord: Codec<ResultRecord> = fields<ResultRecord>({
  version: versionOne,
  commit: string,
  harnessCommit: string,
  configHash: string,
  model: string,
  provider: oneOf(['Scripted', 'Live']),
  set: oneOf(['dev', 'held-out']),
  layer: oneOf(LAYERS),
  task: name,
  arm: name,
  run: wire.count,
  runs: wire.count,
  budget: wire.microUsd,
  outcome,
  usage: modelUsage,
  spend: wire.microUsd,
  graderUsage: modelUsage,
  graderSpend: wire.microUsd,
  wallMs: wire.millis,
  modelTurns: wire.count,
  toolCalls: wire.count,
  boundsReached: list(string),
  decisions: optional(runDecisions),
  at: wire.millis,
});

export const failureSummary: Codec<FailureSummary> = fields<FailureSummary>({
  commit: string,
  configHash: string,
  model: string,
  provider: oneOf(['Scripted', 'Live']),
  tasks: list(fields({ task: name, arm: name, runs: wire.count, solved: wire.count, failed: list(string) })),
});

const recordedEvent: Codec<RecordedEvent> = fields<RecordedEvent>({ seq: integer, body: string });

export const regressionCase: Codec<RegressionCase> = fields<RegressionCase>({
  id: name,
  title: string,
  fixedIn: string,
  bug: bugRecordCodec,
  spec: string,
  config: list(configChange),
  log: list(recordedEvent),
  expect: nonEmptyList(string),
});

/** Where and why a line of a result log does not parse. Lines count from 1. */
export interface ResultLogError {
  readonly line: number;
  readonly error: ParseError;
}

/** Parses a result log: one record per line. A line that does not parse is an error, never skipped. */
export function parseResultLog(text: string): Result<readonly ResultRecord[], ResultLogError> {
  const records: ResultRecord[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line === undefined || line === '') continue;
    const parsed = parseJson(resultRecord, line);
    if (!parsed.ok) return err({ line: index + 1, error: parsed.error });
    records.push(parsed.value);
  }
  return ok(records);
}

/** One record as the line the log holds for it. */
export function resultLine(record: ResultRecord): string {
  return `${resultRecord.encode(record)}\n`;
}

/** The whole content of a starting file. */
export function startingFileText(file: StartingFile): string {
  return file.kind === 'Text' ? file.content : `${file.head}${`${file.line}\n`.repeat(file.count)}${file.tail}`;
}

type Bag = { readonly [key: string]: unknown };

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseText(text: string, what: string): Result<unknown, string> {
  try {
    const value: unknown = JSON.parse(text);
    return ok(value);
  } catch (cause) {
    return err(`${what} is not JSON: ${cause instanceof Error ? cause.message : 'malformed text'}`);
  }
}

function setAt(value: unknown, path: readonly string[], replacement: unknown, walked: string): Result<unknown, string> {
  const [key, ...rest] = path;
  if (key === undefined) return ok(replacement);
  if (!isBag(value)) return err(`the configuration has no structure at ${walked}`);
  // A change names a setting that exists: a misspelt key must not add a new one that nothing reads.
  if (!(key in value)) return err(`the configuration has no setting ${walked}.${key}`);
  const inner = setAt(value[key], rest, replacement, `${walked}.${key}`);
  return inner.ok ? ok({ ...value, [key]: inner.value }) : inner;
}

function removeTools(value: unknown, tools: readonly string[]): Result<unknown, string> {
  if (!isBag(value) || !Array.isArray(value['roles'])) return err('the configuration has no list of roles');
  const roles: unknown[] = [];
  for (const role of value['roles']) {
    const offered: unknown = isBag(role) ? role['tools'] : undefined;
    if (!isBag(role) || !Array.isArray(offered)) return err('a role in the configuration has no list of tools');
    roles.push({ ...role, tools: offered.filter((tool: unknown) => typeof tool !== 'string' || !tools.includes(tool)) });
  }
  return ok({ ...value, roles });
}

function isDecisionHook(hook: unknown): boolean {
  return isBag(hook) && hook['kind'] === 'Decision';
}

function decisionsOff(value: unknown): Result<unknown, string> {
  if (!isBag(value)) return err('the configuration is not an object');
  const hooks: unknown = value['hooks'];
  const judge: unknown = value['acceptanceJudge'];
  return ok({
    ...value,
    decisions: { kind: 'Off' },
    ...(Array.isArray(hooks) ? { hooks: hooks.filter((hook: unknown) => !isDecisionHook(hook)) } : {}),
    ...(isBag(judge) ? { acceptanceJudge: { ...judge, decideFirst: { kind: 'Off' } } } : {}),
  });
}

function decisionMode(value: unknown, mode: DecisionMode): Result<unknown, string> {
  if (!isBag(value)) return err('the configuration is not an object');
  const hooks: unknown = value['hooks'];
  const judge: unknown = value['acceptanceJudge'];
  const first: unknown = isBag(judge) ? judge['decideFirst'] : undefined;
  return ok({
    ...value,
    ...(Array.isArray(hooks) ? { hooks: hooks.map((hook: unknown) => (isDecisionHook(hook) && isBag(hook) ? { ...hook, mode } : hook)) } : {}),
    ...(isBag(judge) && isBag(first) && first['kind'] === 'On' ? { acceptanceJudge: { ...judge, decideFirst: { ...first, mode } } } : {}),
  });
}

/**
 * Applies changes to configuration text, in order, and returns the new text.
 * The result is not checked here: the session parses it as it parses any
 * configuration, and refuses it loudly if a change made it invalid.
 */
export function applyConfigChanges(configText: string, changes: readonly ConfigChange[]): Result<string, string> {
  let current = parseText(configText, 'the configuration');
  for (const change of changes) {
    if (!current.ok) return current;
    if (change.kind === 'RemoveTools') {
      current = removeTools(current.value, change.tools);
    } else if (change.kind === 'DecisionsOff') {
      current = decisionsOff(current.value);
    } else if (change.kind === 'DecisionMode') {
      current = decisionMode(current.value, change.mode);
    } else {
      const replacement = parseText(change.json, `the value for ${change.path.join('.')}`);
      if (!replacement.ok) return replacement;
      current = setAt(current.value, change.path, replacement.value, '$');
    }
  }
  return current.ok ? ok(JSON.stringify(current.value, null, 2)) : current;
}

/** Narrows a configuration to a task's limits and to what is left of the evaluation's budget. Limits only ever go down. */
export function narrowBounds(configText: string, limits: TaskLimits, remainingBudget: number): Result<string, string> {
  const parsed = parseText(configText, 'the configuration');
  if (!parsed.ok) return parsed;
  const bounds: unknown = isBag(parsed.value) ? parsed.value['bounds'] : undefined;
  if (!isBag(parsed.value) || !isBag(bounds)) return err('the configuration has no bounds');
  const least = (key: string, limit: number): Result<number, string> => {
    const configured = bounds[key];
    return typeof configured === 'number' ? ok(Math.min(configured, limit)) : err(`the configuration has no bound ${key}`);
  };
  const tokens = least('tokensPerSession', limits.tokens);
  const spend = least('spendPerSession', Math.min(limits.spend, remainingBudget));
  const turns = least('modelTurnsPerUserTurn', limits.modelTurnsPerUserTurn);
  if (!tokens.ok) return tokens;
  if (!spend.ok) return spend;
  if (!turns.ok) return turns;
  return ok(JSON.stringify({ ...parsed.value, bounds: { ...bounds, tokensPerSession: tokens.value, spendPerSession: spend.value, modelTurnsPerUserTurn: turns.value } }, null, 2));
}


