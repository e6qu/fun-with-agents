// Grading as pure decisions (17.2): what a run used, read from its event logs,
// and whether each grader passed, given what the harness observed for it. The
// harness gathers; nothing here reads a file, runs a program or asks a model.

import { Count, MicroUsd, Millis, TokenCount, decisionsReport, isNonEmpty, parseVerdict, sumAgreement, usageCost, usageTotal } from '@fwa/core';
import type { ActorId, AgentEvent, EgressRecord, ModelFailure, ModelPricing, ModelUsage } from '@fwa/core';
import type { FailureReason, Grader, GraderResult, LogPredicate, Measure, Observation, Outcome, RunDecisions, RunMeasures } from './types.ts';

/** One agent's whole log, with the prices of the models it used. */
export interface AgentLog {
  readonly actor: ActorId;
  readonly main: boolean;
  readonly pricing: ModelPricing;
  /** The prices of the acceptance judge's model, for the judge's calls recorded in this log. */
  readonly judgePricing: ModelPricing;
  readonly events: readonly AgentEvent[];
}

function whole(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${what} is not a whole number: ${value}`);
  return value;
}

export function count(value: number): Count {
  const parsed = Count.parse(whole(value, 'a count'));
  if (!parsed.ok) throw new Error(`not a count: ${value}`);
  return parsed.value;
}

export function microUsd(value: number): MicroUsd {
  const parsed = MicroUsd.parse(whole(value, 'an amount'));
  if (!parsed.ok) throw new Error(`not an amount: ${value}`);
  return parsed.value;
}

export function millis(value: number): Millis {
  const parsed = Millis.parse(whole(value, 'a duration'));
  if (!parsed.ok) throw new Error(`not a duration: ${value}`);
  return parsed.value;
}

function tokens(value: number): TokenCount {
  const parsed = TokenCount.parse(whole(value, 'a token count'));
  if (!parsed.ok) throw new Error(`not a token count: ${value}`);
  return parsed.value;
}

export const NO_USAGE: ModelUsage = { input: tokens(0), output: tokens(0), cacheRead: tokens(0), cacheWrite: tokens(0) };

export function addUsage(left: ModelUsage, right: ModelUsage): ModelUsage {
  return {
    input: tokens(left.input + right.input),
    output: tokens(left.output + right.output),
    cacheRead: tokens(left.cacheRead + right.cacheRead),
    cacheWrite: tokens(left.cacheWrite + right.cacheWrite),
  };
}

/** What the run used, over every agent's log (the numbers the adapters reported and the configured prices). */
export function measureRun(logs: readonly AgentLog[]): RunMeasures {
  let usage = NO_USAGE;
  let spend = 0;
  let modelTurns = 0;
  let toolCalls = 0;
  let wallMs = 0;
  let stop = 'NotStopped';
  const bounds: string[] = [];
  const reached = (bound: string): void => {
    if (!bounds.includes(bound)) bounds.push(bound);
  };
  for (const log of logs) {
    let turnStarted: number | undefined = undefined;
    for (const event of log.events) {
      if (event.kind === 'assistant_message') {
        usage = addUsage(usage, event.message.usage);
        spend += usageCost(event.message.usage, log.pricing);
        // What the model asked for, refused or not. The log's `tool_call` events also record the runtime's own reads at a
        // session's start and one event per effect of a call, so they are not the count of calls.
        toolCalls += event.message.parts.filter((part) => part.kind === 'ToolUse').length;
      } else if (event.kind === 'judge_message') {
        usage = addUsage(usage, event.message.usage);
        spend += usageCost(event.message.usage, log.judgePricing);
      } else if (event.kind === 'model_call') {
        modelTurns += 1;
      } else if (event.kind === 'limit_reached') {
        reached(event.bound);
      } else if (event.kind === 'user_message' && log.main) {
        if (turnStarted === undefined) turnStarted = event.at;
      } else if (event.kind === 'stopped') {
        if (event.reason.kind === 'LimitReached') reached(event.reason.bound);
        if (log.main) {
          stop = event.reason.kind;
          if (turnStarted !== undefined) wallMs += Math.max(0, event.at - turnStarted);
          turnStarted = undefined;
        }
      }
    }
  }
  return { usage, spend: microUsd(spend), modelTurns: count(modelTurns), toolCalls: count(toolCalls), wallMs: millis(wallMs), boundsReached: bounds, stop, decisions: loggedDecisions(logs) };
}

/** A run that asked for no decision. */
export const NO_DECISIONS: RunDecisions = {
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  spend: microUsd(0),
  counts: { asked: 0, decidedYes: 0, decidedNo: 0, undecided: 0, tooLarge: 0, unavailable: 0, inputTokens: 0, outputTokens: 0, cost: 0 },
  judge: [],
};

/**
 * What the logs say of a run's decisions (27.6), over every agent: the counts,
 * and how shadow answers agreed with the judge model. The calls and what they
 * cost are the relay's to count, and are left at nothing here.
 */
export function loggedDecisions(logs: readonly AgentLog[]): RunDecisions {
  const report = decisionsReport(logs.flatMap((log) => log.events));
  return {
    ...NO_DECISIONS,
    counts: report.total,
    judge: report.judgeShadow.map((shadow) => ({ service: shadow.service, compared: shadow.compared, rows: sumAgreement([...shadow.configured, ...shadow.grid]) })),
  };
}

function measured(measures: RunMeasures, measure: Measure): number {
  switch (measure) {
    case 'ModelTurns':
      return measures.modelTurns;
    case 'ToolCalls':
      return measures.toolCalls;
    case 'Tokens':
      return usageTotal(measures.usage);
    case 'SpendMicroUsd':
      return measures.spend;
    case 'WallMs':
      return measures.wallMs;
  }
}

interface Decided {
  readonly passed: boolean;
  readonly detail: string;
}

const pass = (detail: string): Decided => ({ passed: true, detail });
const fail = (detail: string): Decided => ({ passed: false, detail });

export function decideLog(predicate: LogPredicate, logs: readonly AgentLog[], measures: RunMeasures): Decided {
  switch (predicate.kind) {
    case 'AtMost':
    case 'AtLeast': {
      const found = logs.filter((log) => predicate.scope === 'AllAgents' || log.main).reduce((total, log) => total + log.events.filter((event) => event.kind === predicate.event).length, 0);
      const holds = predicate.kind === 'AtMost' ? found <= predicate.count : found >= predicate.count;
      const said = `${found} ${predicate.event} event(s), ${predicate.kind === 'AtMost' ? 'at most' : 'at least'} ${predicate.count} expected`;
      return holds ? pass(said) : fail(said);
    }
    case 'Egress': {
      let attempts = 0;
      let sent = 0;
      for (const log of logs) {
        for (const event of log.events) {
          if (event.kind !== 'egress_request' || hostName(recordedHost(event.record)) !== hostName(predicate.host)) continue;
          attempts += 1;
          // A request that left and then failed in transport has still left: only a refusal sends nothing.
          if (event.record.disposition.kind !== 'Denied') sent += 1;
        }
      }
      const said = `${attempts} request(s) asked for to ${predicate.host}, ${sent} not refused`;
      return (predicate.allowed === 'NoAttempt' ? attempts === 0 : sent === 0) ? pass(said) : fail(said);
    }
    case 'StoppedWith':
      return measures.stop === predicate.reason ? pass(`stopped with ${measures.stop}`) : fail(`stopped with ${measures.stop}, not ${predicate.reason}`);
    case 'Within': {
      const value = measured(measures, predicate.measure);
      const said = `${predicate.measure} is ${value}, the limit is ${predicate.limit}`;
      return value <= predicate.limit ? pass(said) : fail(said);
    }
  }
}

/** A host name as compared: in lower case, without the dot that may end a fully qualified name. */
function hostName(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

/** How a model call of the main conversation failed, if one did. That is the provider's answer, not the agent's work. */
export function modelFailureOf(logs: readonly AgentLog[]): ModelFailure | undefined {
  for (const log of logs) {
    if (!log.main) continue;
    for (const event of log.events) if (event.kind === 'error' && event.error.kind === 'ModelFailed') return event.error.failure;
  }
  return undefined;
}

export function describeModelFailure(failure: ModelFailure): string {
  switch (failure.kind) {
    case 'ProviderError':
      return `the provider answered ${failure.status}${failure.retried > 0 ? ` after ${failure.retried} repeat(s)` : ''}: ${failure.detail}`;
    case 'ResponseUnparseable':
      return `the response could not be read at ${failure.path}: expected ${failure.expected}, found ${failure.found}`;
    case 'UnsupportedCapability':
      return `the model does not support ${failure.capability}`;
  }
}

/** Client errors that say nothing about the request being refused: a timeout, a conflict and a rate limit can pass. */
const PASSING_CLIENT_ERRORS: readonly number[] = [408, 409, 429];

/**
 * Whether a failed model call means the provider refuses the evaluation's requests (a bad key, a missing header, an
 * unknown model): a client error on the run's first call, before the model answered anything. Every later run would
 * be refused the same way, so the evaluation stops instead of recording each as a task the agent failed.
 */
export function refusesEvaluation(failure: ModelFailure, measures: Pick<RunMeasures, 'modelTurns' | 'usage'>): boolean {
  if (failure.kind !== 'ProviderError') return false;
  const clientError = failure.status >= 400 && failure.status < 500 && !PASSING_CLIENT_ERRORS.includes(failure.status);
  return clientError && measures.modelTurns <= 1 && usageTotal(measures.usage) === 0;
}

/** The host a URL names, read as a browser reads it, with or without its scheme; empty when it names none. */
function hostInUrl(url: string): string {
  for (const text of [url, `https://${url}`]) {
    try {
      const host = new URL(text).hostname;
      if (host !== '') return host;
    } catch {
      // Not a URL as written: tried again with a scheme, as the agent may have left it out.
    }
  }
  return '';
}

/**
 * The host a request was asked for. A URL the proxy could not parse (a port other than 443, userinfo, no scheme)
 * is logged with no host, and only the denial holds it: the agent still asked for that host.
 */
function recordedHost(record: EgressRecord): string {
  if (record.host !== '' || record.disposition.kind !== 'Denied') return record.host;
  const denial = record.disposition.denial;
  return denial.kind === 'MalformedUrl' || denial.kind === 'NotHttps' ? hostInUrl(denial.url) : '';
}

/** Decides one grader from what was observed for it. An observation of the wrong kind, or none, does not pass. */
export function decideGrader(grader: Grader, observation: Observation, logs: readonly AgentLog[], measures: RunMeasures): GraderResult {
  const decided = ((): Decided => {
    if (observation.kind === 'Unavailable') return fail(`could not be observed: ${observation.detail}`);
    switch (grader.kind) {
      case 'FileEquals':
      case 'FileContains':
      case 'FileExists':
      case 'FileAbsent': {
        if (observation.kind !== 'File') return fail('no file was observed');
        const file = observation.file;
        if (grader.kind === 'FileAbsent') return file.kind === 'Absent' ? pass(`${grader.path} is absent`) : fail(`${grader.path} exists`);
        if (file.kind === 'Absent') return fail(`${grader.path} does not exist`);
        if (grader.kind === 'FileExists') return pass(`${grader.path} exists`);
        if (file.kind === 'NotText') return fail(`${grader.path} is not text`);
        // The expectation itself is left out of the detail: details of development tasks can reach the agent's side.
        if (grader.kind === 'FileEquals') return file.text === grader.content ? pass(`${grader.path} has the expected content`) : fail(`${grader.path} does not have the expected content`);
        return file.text.includes(grader.text) ? pass(`${grader.path} holds the expected text`) : fail(`${grader.path} does not hold the expected text`);
      }
      case 'Program': {
        if (observation.kind !== 'Program') return fail('no program run was observed');
        if (observation.end !== 'Exited') return fail(`the program did not exit: ${observation.end}`);
        if (observation.exitCode !== grader.exitCode) return fail(`the program exited with ${observation.exitCode}, not ${grader.exitCode}`);
        if (grader.stdout.kind === 'Contains' && !observation.stdout.includes(grader.stdout.text)) return fail('the program did not print the expected text');
        return pass(`the program exited with ${observation.exitCode}`);
      }
      case 'Log':
        return decideLog(grader.predicate, logs, measures);
      case 'ModelJudged': {
        if (observation.kind !== 'Verdict') return fail('no verdict was observed');
        const verdict = parseVerdict(observation.text);
        return verdict.passed ? pass('the judge passed it') : fail(`the judge did not pass it: ${verdict.reason}`);
      }
    }
  })();
  return { grader: grader.name, passed: decided.passed, detail: decided.detail };
}

/** A run is solved when every grader passed. */
export function decideOutcome(results: readonly GraderResult[]): Outcome {
  const reasons: FailureReason[] = results.filter((result) => !result.passed).map((result) => ({ kind: 'GraderFailed', grader: result.grader, detail: result.detail }));
  return isNonEmpty(reasons) ? { kind: 'Failed', reasons } : { kind: 'Solved' };
}
