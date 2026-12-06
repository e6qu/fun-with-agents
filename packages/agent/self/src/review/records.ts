// Records the agent keeps about itself (X5, 18.1): bugs and improvement
// candidates. A record is data; text inside it is never treated as
// instructions (O2), and every field says where it came from.

import { describeDecisionFailure, hashText } from '@fwa/core';
import type { ActorId, AgentError, AgentEvent, Identity, Millis, Option } from '@fwa/core';
import { fields, integer, list, oneOf, optional, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { buildIdentityCodec as build } from '../manifest/manifest.ts';

/** Where a field of a record came from. */
export type RecordOrigin = 'agent_observed' | 'user_reported' | 'from_untrusted_content';

/** A field of a record with its own origin (18.1). */
export interface Sourced<T> {
  readonly value: T;
  readonly origin: RecordOrigin;
}

export type Severity = 'low' | 'medium' | 'high';

/** One exchange with a port as the log holds it: which event, of what kind, and what it was about. Never a payload. */
export interface PortInteraction {
  readonly seq: number;
  readonly kind: string;
  readonly detail: string;
}

export type Reproduction =
  /**
   * For the pure core: the state it was in, as the log position to fold to, and
   * the message that produced the fault. Replaying it is the failing test.
   */
  | { readonly kind: 'CoreMessage'; readonly actor: ActorId; readonly foldThrough: number; readonly message: string }
  /** For the imperative shell: the recorded port interactions that led to the failure, oldest first. */
  | { readonly kind: 'PortInteractions'; readonly actor: ActorId; readonly interactions: readonly PortInteraction[] }
  /** For an evaluation failure: the task that failed and where its result record is. */
  | { readonly kind: 'EvaluationTask'; readonly suite: string; readonly task: string; readonly commit: string; readonly reference: string }
  | { readonly kind: 'Description'; readonly text: string };

/** What led to the record being made. `retrospective` is waste a retrospective found in the logs by itself. */
export type RecordCause = 'core_fault' | 'error_event' | 'process_killed' | 'effect_failed' | 'evaluation_failure' | 'retrospective' | 'agent' | 'user';

export interface BugRecord {
  readonly kind: 'Bug';
  readonly id: string;
  readonly at: Millis;
  readonly cause: RecordCause;
  readonly summary: Sourced<string>;
  readonly expected: Sourced<string>;
  readonly actual: Sourced<string>;
  readonly severity: Sourced<Severity>;
  readonly component: Sourced<string>;
  /** The build that made the record. The running program states it; nobody else can. */
  readonly build: Identity;
  readonly reproduction: Sourced<Reproduction>;
}

/** An improvement candidate: something that works and could be better. */
export interface ImprovementRecord {
  readonly kind: 'Improvement';
  readonly id: string;
  readonly at: Millis;
  readonly cause: RecordCause;
  readonly summary: Sourced<string>;
  readonly rationale: Sourced<string>;
  readonly component: Sourced<string>;
  readonly evidence: Sourced<string>;
  /**
   * The change itself, as a unified diff against the agent's repository (18.4):
   * how the agent suggests a change to a path it may not write, for the owner
   * to read. Making the record makes no branch and no pull request.
   */
  readonly suggestedDiff: Option<Sourced<string>>;
  readonly build: Identity;
}

export type SelfRecord = BugRecord | ImprovementRecord;

export const recordOriginCodec: Codec<RecordOrigin> = oneOf(['agent_observed', 'user_reported', 'from_untrusted_content']);
const cause: Codec<RecordCause> = oneOf(['core_fault', 'error_event', 'process_killed', 'effect_failed', 'evaluation_failure', 'retrospective', 'agent', 'user']);
export const severityCodec: Codec<Severity> = oneOf(['low', 'medium', 'high']);

function sourced<T>(value: Codec<T>): Codec<Sourced<T>> {
  return fields<Sourced<T>>({ value, origin: recordOriginCodec });
}

const text = sourced(string);

export const reproductionCodec: Codec<Reproduction> = tagged<Reproduction, 'kind'>('kind', {
  CoreMessage: { actor: wire.actorId, foldThrough: integer, message: string },
  PortInteractions: { actor: wire.actorId, interactions: list(fields<PortInteraction>({ seq: integer, kind: string, detail: string })) },
  EvaluationTask: { suite: string, task: string, commit: string, reference: string },
  Description: { text: string },
});

const bugFields = {
  id: string,
  at: wire.millis,
  cause,
  summary: text,
  expected: text,
  actual: text,
  severity: sourced(severityCodec),
  component: text,
  build,
  reproduction: sourced(reproductionCodec),
};

/** A bug record on its own, for places that hold bugs and nothing else (a regression case). */
export const bugRecordCodec: Codec<BugRecord> = tagged<BugRecord, 'kind'>('kind', { Bug: bugFields });

export const selfRecordCodec: Codec<SelfRecord> = tagged<SelfRecord, 'kind'>('kind', {
  Bug: bugFields,
  Improvement: { id: string, at: wire.millis, cause, summary: text, rationale: text, component: text, evidence: text, suggestedDiff: optional(text), build },
});

function observed<T>(value: T): Sourced<T> {
  return { value, origin: 'agent_observed' };
}

/** Sixteen hex digits that name a record by what it says, so the same finding is the same record. */
function fingerprint(parts: readonly string[]): string {
  return hashText(parts.join('\u0000')).slice(0, 16);
}

/** The record for a fault in the pure core (K6): it carries the sequence that reproduces it. */
export function coreFaultRecord(identity: Identity, actor: ActorId, at: Millis, foldThrough: number, message: string, detail: string): BugRecord {
  return {
    kind: 'Bug',
    id: `core-${actor}-${foldThrough}`,
    at,
    cause: 'core_fault',
    summary: observed(`The core faulted while handling a message: ${detail}`),
    expected: observed('step returns events and effects for every message'),
    actual: observed(detail),
    severity: observed('high'),
    component: observed('core'),
    build: identity,
    reproduction: observed({ kind: 'CoreMessage', actor, foldThrough, message }),
  };
}

/** How many interactions before a failure are kept as its reproduction. Enough to see the exchange; small enough to read. */
export const INTERACTION_WINDOW = 20;

function interactionOf(event: AgentEvent): PortInteraction | undefined {
  const entry = (detail: string): PortInteraction => ({ seq: event.seq, kind: event.kind, detail });
  switch (event.kind) {
    case 'model_call':
      return entry(`${event.purpose} ${event.model.provider}/${event.model.model}`);
    case 'tool_call':
      return entry(event.invocation.tool);
    case 'tool_result':
      return entry(event.outcome.kind);
    case 'tool_outcome_unknown':
      return entry('the outcome was never learned');
    case 'hook_call':
      return entry(event.hook.hook);
    case 'hook_verdict':
      return entry(`${event.hook.hook}: ${event.answer.kind}`);
    case 'decision':
      return entry(`${event.record.use.kind}: ${event.record.outcome.kind}`);
    case 'egress_request':
      return entry(`${event.record.method} ${event.record.host}: ${event.record.disposition.kind}`);
    case 'egress_hook':
      return entry(`${event.hook.hook} at ${event.hook.point} on ${event.event.method} ${event.event.host}: ${event.answer.kind}`);
    case 'process_killed':
      return entry(event.detail);
    case 'error':
      return entry(event.error.kind);
    default:
      return undefined;
  }
}

/**
 * The reproduction of a failure in the imperative shell (18.1): the port
 * interactions the log recorded before it. `events` is the tail of one agent's
 * log, ending with the failure. Payloads stay in the log; this names them.
 */
export function portInteractions(actor: ActorId, events: readonly AgentEvent[]): Reproduction {
  const interactions: PortInteraction[] = [];
  for (const event of events) {
    const found = interactionOf(event);
    if (found !== undefined) interactions.push(found);
  }
  return { kind: 'PortInteractions', actor, interactions: interactions.slice(-INTERACTION_WINDOW) };
}

interface Described {
  readonly cause: RecordCause;
  readonly component: string;
  /** What distinguishes this failure from another of its kind. No number that changes from one occurrence to the next. */
  readonly what: string;
  readonly actual: string;
  /** `from_untrusted_content` when `actual` quotes text a provider, a hook or a service wrote (18.1). */
  readonly actualOrigin: RecordOrigin;
  readonly severity: Severity;
}

function describeError(error: AgentError): Described {
  switch (error.kind) {
    case 'UnexpectedMessage':
      return {
        cause: 'error_event',
        component: 'core',
        what: `${error.message} in ${error.phase}`,
        actual: `unexpected ${error.message} in phase ${error.phase}: ${error.detail}`,
        actualOrigin: 'agent_observed',
        severity: 'medium',
      };
    case 'ModelFailed':
      return {
        cause: 'error_event',
        component: 'model-provider',
        what: error.failure.kind === 'ProviderError' ? `ProviderError ${error.failure.status}` : error.failure.kind,
        actual: error.failure.kind === 'ProviderError' ? `the provider answered ${error.failure.status}: ${error.failure.detail}` : `the model call failed: ${error.failure.kind}`,
        // The detail of a provider's error is the provider's own text.
        actualOrigin: error.failure.kind === 'ProviderError' ? 'from_untrusted_content' : 'agent_observed',
        severity: 'medium',
      };
    case 'EffectFailed':
      return {
        cause: 'effect_failed',
        component: 'ports',
        what: error.failure.kind,
        actual: error.failure.kind === 'PortFault' ? `an effect failed in its port: ${error.failure.detail}` : 'an effect passed its deadline',
        // A port's fault is the message it failed with, which can carry what a server or a program sent it.
        actualOrigin: error.failure.kind === 'PortFault' ? 'from_untrusted_content' : 'agent_observed',
        severity: 'medium',
      };
    case 'HookFailed':
      // What a hook threw or returned is the hook's own text, and may quote the event it was given.
      return { cause: 'error_event', component: 'hooks', what: error.hook, actual: `hook ${error.hook} failed: ${error.detail}`, actualOrigin: 'from_untrusted_content', severity: 'medium' };
    case 'ReplayMismatch':
      return {
        cause: 'error_event',
        component: 'code-mode',
        what: 'ReplayMismatch',
        actual: `a replayed program asked for a different call at index ${error.index}`,
        actualOrigin: 'agent_observed',
        severity: 'high',
      };
    case 'LateAnswer':
      return {
        cause: 'error_event',
        component: 'core',
        what: `late ${error.message}`,
        actual: `an answer of kind ${error.message} arrived for an effect no longer awaited`,
        actualOrigin: 'agent_observed',
        severity: 'low',
      };
    case 'LateModelAnswer':
      return { cause: 'error_event', component: 'core', what: 'late model answer', actual: 'a model answered a call that was no longer awaited', actualOrigin: 'agent_observed', severity: 'low' };
    case 'DecisionFailed':
      return {
        cause: 'error_event',
        component: 'decisions',
        what: error.failure.kind === 'Status' ? `Status ${error.failure.status}` : error.failure.kind,
        actual: `the decision service gave no usable answer: ${describeDecisionFailure(error.failure)}`,
        // A status's detail, a malformed answer, the model it names and the reason for a refusal are the service's text.
        actualOrigin: error.failure.kind === 'Status' || error.failure.kind === 'Malformed' || error.failure.kind === 'WrongModel' || error.failure.kind === 'Refused' ? 'from_untrusted_content' : 'agent_observed',
        severity: error.then === 'Stopped' ? 'medium' : 'low',
      };
  }
}

/** Ids of records made without anyone asking start with this, and only theirs do. */
export const AUTOMATIC_PREFIX = 'auto-';

function automatic(identity: Identity, at: Millis, described: Described, reproduction: Reproduction): BugRecord {
  return {
    kind: 'Bug',
    // The same failure in the same component is one record, however often it happens (flood control, 18.1).
    id: `${AUTOMATIC_PREFIX}${fingerprint([described.cause, described.component, described.what])}`,
    at,
    cause: described.cause,
    summary: observed(`${described.component}: ${described.what}`),
    expected: observed('the operation completes without an error event'),
    actual: { value: described.actual, origin: described.actualOrigin },
    severity: observed(described.severity),
    component: observed(described.component),
    build: identity,
    reproduction: observed(reproduction),
  };
}

/** The record made automatically from an `error` event, a failed effect among them. `tail` ends with that event. */
export function errorRecord(identity: Identity, actor: ActorId, at: Millis, error: AgentError, tail: readonly AgentEvent[]): BugRecord {
  return automatic(identity, at, describeError(error), portInteractions(actor, tail));
}

/** The record made automatically from a `process_killed` event. Digits are left out of its name: executions are numbered. */
export function processKilledRecord(identity: Identity, actor: ActorId, at: Millis, detail: string, tail: readonly AgentEvent[]): BugRecord {
  const what = detail.replace(/[0-9]+/g, '#');
  return automatic(identity, at, { cause: 'process_killed', component: 'workspace', what, actual: `a process was killed: ${detail}`, actualOrigin: 'agent_observed', severity: 'medium' }, portInteractions(actor, tail));
}

/** What an evaluation run says about one task that failed. The text comes from a grader, so it is untrusted. */
export interface EvaluationFailureSummary {
  readonly suite: string;
  readonly task: string;
  readonly commit: string;
  readonly expected: string;
  readonly actual: string;
  /** Where the result record is, for a person or a tool that may read it. */
  readonly reference: string;
}

/** The record made from an evaluation failure (18.1). What the grader wrote keeps the mark of untrusted content. */
export function evaluationFailureRecord(identity: Identity, at: Millis, failure: EvaluationFailureSummary): BugRecord {
  return {
    kind: 'Bug',
    id: `eval-${fingerprint([failure.suite, failure.task])}`,
    at,
    cause: 'evaluation_failure',
    summary: observed(`evaluation task ${failure.suite}/${failure.task} failed`),
    expected: { value: failure.expected, origin: 'from_untrusted_content' },
    actual: { value: failure.actual, origin: 'from_untrusted_content' },
    severity: observed('medium'),
    component: observed('evaluation'),
    build: identity,
    reproduction: observed({ kind: 'EvaluationTask', suite: failure.suite, task: failure.task, commit: failure.commit, reference: failure.reference }),
  };
}

/** What an agent or a user gives to record a bug. The origin of each field is decided by who gives it, never by the text. */
export interface BugReport {
  readonly summary: string;
  readonly expected: string;
  readonly actual: string;
  readonly severity: Severity;
  readonly component: string;
  readonly reproduction: Reproduction;
}

export interface ImprovementReport {
  readonly summary: string;
  readonly rationale: string;
  readonly component: string;
  readonly evidence: string;
  readonly suggestedDiff: Option<string>;
}

/**
 * A bug recorded by the agent or a user. `origin` applies to every field the
 * reporter wrote; `reproductionOrigin` is separate because an agent may quote
 * a sequence it observed while the words around it came from elsewhere.
 */
export function reportedBug(identity: Identity, at: Millis, report: BugReport, by: 'agent' | 'user', origin: RecordOrigin, reproductionOrigin: RecordOrigin): BugRecord {
  const from = <T>(value: T): Sourced<T> => ({ value, origin });
  return {
    kind: 'Bug',
    id: `bug-${fingerprint([report.summary, report.expected, report.actual, report.component])}`,
    at,
    cause: by,
    summary: from(report.summary),
    expected: from(report.expected),
    actual: from(report.actual),
    severity: from(report.severity),
    component: from(report.component),
    build: identity,
    reproduction: { value: report.reproduction, origin: reproductionOrigin },
  };
}

export function reportedImprovement(identity: Identity, at: Millis, report: ImprovementReport, by: 'agent' | 'user', origin: RecordOrigin): ImprovementRecord {
  const from = <T>(value: T): Sourced<T> => ({ value, origin });
  return {
    kind: 'Improvement',
    id: `improvement-${fingerprint([report.summary, report.rationale, report.component])}`,
    at,
    cause: by,
    summary: from(report.summary),
    rationale: from(report.rationale),
    component: from(report.component),
    evidence: from(report.evidence),
    suggestedDiff: report.suggestedDiff.kind === 'Some' ? { kind: 'Some', value: from(report.suggestedDiff.value) } : report.suggestedDiff,
    build: identity,
  };
}

/** How often a record's finding has been seen. Kept beside the records, so a repeat adds a count and not a record. */
export interface RecordCount {
  readonly id: string;
  readonly count: number;
  readonly lastAt: Millis;
}

export const recordCountsCodec: Codec<readonly RecordCount[]> = list(fields<RecordCount>({ id: string, count: integer, lastAt: wire.millis }));

/** The id under which automatic records beyond the limit are counted. */
export const OVERFLOW_ID = `${AUTOMATIC_PREFIX}overflow`;

/** Whether automatic records are limited. Records of core faults are bounded by the crash-loop limit instead (K6). */
export type AutomaticLimit = { readonly kind: 'Unlimited' } | { readonly kind: 'AtMost'; readonly records: number };

export type Filing =
  /** A new record: it is stored. */
  | { readonly kind: 'Store'; readonly counts: readonly RecordCount[] }
  /** The finding is already recorded, or the limit on automatic records is reached: only a count changes. */
  | { readonly kind: 'CountOnly'; readonly counts: readonly RecordCount[]; readonly counted: string };

/**
 * Decides what filing `record` does (18.1): a record whose id is known is
 * counted, not stored again; and no more than the limit of distinct automatic
 * records are stored, the rest being counted under one id. Whether a record is
 * automatic is decided by its id (`AUTOMATIC_PREFIX`): a record an agent or a
 * user files is never dropped for the limit.
 */
export function fileRecord(counts: readonly RecordCount[], record: SelfRecord, limit: AutomaticLimit): Filing {
  const bump = (id: string): readonly RecordCount[] =>
    counts.some((entry) => entry.id === id)
      ? counts.map((entry) => (entry.id === id ? { id, count: entry.count + 1, lastAt: record.at } : entry))
      : [...counts, { id, count: 1, lastAt: record.at }];
  if (counts.some((entry) => entry.id === record.id)) return { kind: 'CountOnly', counts: bump(record.id), counted: record.id };
  const stored = counts.filter((entry) => entry.id.startsWith(AUTOMATIC_PREFIX) && entry.id !== OVERFLOW_ID).length;
  if (record.id.startsWith(AUTOMATIC_PREFIX) && limit.kind === 'AtMost' && stored >= limit.records) {
    return { kind: 'CountOnly', counts: bump(OVERFLOW_ID), counted: OVERFLOW_ID };
  }
  return { kind: 'Store', counts: bump(record.id) };
}
