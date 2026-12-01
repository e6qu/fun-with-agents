// Hooks as the core sees them (26.3): which hooks exist, where they attach,
// what they are told and what they may answer. The hook's source is not here;
// the agent cannot see it (H1).

import type { ActorId, EffectId, HookName, HostName, RoleName, ToolName } from '../base/brand.ts';
import type { HttpMethod } from '../domain/egress.ts';
import { none, some } from '../base/result.ts';
import type { NonEmptyArray, Option } from '../base/result.ts';
import type { ToolInvocation } from '../domain/tools.ts';
import type { Brief } from '../delegation/brief.ts';

export type HookPoint =
  | 'SessionStart'
  | 'BeforeModelCall'
  | 'AfterModelCall'
  | 'BeforeToolCall'
  | 'AfterToolCall'
  | 'BeforeEgress'
  | 'AfterEgress'
  | 'BeforeSpawn'
  | 'BeforeCompaction'
  | 'OnLoopDetected'
  | 'BeforeStop';

export const HOOK_POINTS: NonEmptyArray<HookPoint> = [
  'SessionStart',
  'BeforeModelCall',
  'AfterModelCall',
  'BeforeToolCall',
  'AfterToolCall',
  'BeforeEgress',
  'AfterEgress',
  'BeforeSpawn',
  'BeforeCompaction',
  'OnLoopDetected',
  'BeforeStop',
];

/** A hook at one of these points may deny. At every other point only `Allow` and `AddContext` are legal. */
export function pointCanDeny(point: HookPoint): boolean {
  switch (point) {
    case 'BeforeModelCall':
    case 'BeforeToolCall':
    case 'BeforeEgress':
    case 'BeforeSpawn':
    case 'BeforeCompaction':
    case 'BeforeStop':
      return true;
    case 'SessionStart':
    case 'AfterModelCall':
    case 'AfterToolCall':
    case 'AfterEgress':
    case 'OnLoopDetected':
      return false;
  }
}

export type Scope<T> = { readonly kind: 'Any' } | { readonly kind: 'Only'; readonly values: NonEmptyArray<T> };

export interface HookFilter {
  readonly tools: Scope<ToolName>;
  readonly roles: Scope<RoleName>;
  readonly hosts: Scope<HostName>;
}

export interface HookDefinition {
  readonly name: HookName;
  /** `Program`: a sealed function. `Decision`: a yes/no question put to the decision service (27.4). The core needs it only for the deadline. */
  readonly kind: 'Program' | 'Decision';
  readonly points: NonEmptyArray<HookPoint>;
  readonly filter: HookFilter;
}

export interface HookRef {
  readonly point: HookPoint;
  readonly hook: HookName;
}

export type ToolOutcomeSummary = 'Succeeded' | 'Failed' | 'OutcomeUnknown';

export type StopKind =
  | 'Completed'
  | 'UserStopped'
  | 'Cancelled'
  | 'LimitReached'
  | 'LoopDetected'
  | 'HookFailed'
  | 'Failed'
  | 'CoreFault'
  | 'RecoveryFailed';

/** What a hook is told. One variant per point, carrying exactly that point's data. */
export type HookEvent =
  | { readonly point: 'SessionStart'; readonly agent: ActorId; readonly role: RoleName }
  | { readonly point: 'BeforeModelCall'; readonly agent: ActorId; readonly role: RoleName; readonly modelTurn: number }
  | {
      readonly point: 'AfterModelCall';
      readonly agent: ActorId;
      readonly role: RoleName;
      readonly tools: readonly string[];
      readonly text: string;
    }
  | { readonly point: 'BeforeToolCall'; readonly agent: ActorId; readonly role: RoleName; readonly invocation: ToolInvocation }
  | {
      readonly point: 'AfterToolCall';
      readonly agent: ActorId;
      readonly role: RoleName;
      readonly invocation: ToolInvocation;
      readonly outcome: ToolOutcomeSummary;
    }
  | {
      readonly point: 'BeforeEgress';
      readonly agent: ActorId;
      readonly role: RoleName;
      readonly method: HttpMethod;
      readonly host: string;
      readonly path: string;
    }
  | {
      readonly point: 'AfterEgress';
      readonly agent: ActorId;
      readonly role: RoleName;
      readonly method: HttpMethod;
      readonly host: string;
      readonly path: string;
      readonly status: number;
    }
  | { readonly point: 'BeforeSpawn'; readonly agent: ActorId; readonly role: RoleName; readonly brief: Brief }
  | { readonly point: 'BeforeCompaction'; readonly agent: ActorId; readonly role: RoleName; readonly contextTokens: number }
  | {
      readonly point: 'OnLoopDetected';
      readonly agent: ActorId;
      readonly role: RoleName;
      readonly pattern: string;
      readonly stage: 'Warned' | 'Stopped';
    }
  | {
      readonly point: 'BeforeStop';
      readonly agent: ActorId;
      readonly role: RoleName;
      readonly reason: StopKind;
      readonly filesChanged: number;
      readonly acceptance: readonly { readonly name: string; readonly passed: boolean }[];
    };

export type HookVerdict =
  | { readonly kind: 'Allow' }
  | { readonly kind: 'Deny'; readonly reason: string }
  | { readonly kind: 'AddContext'; readonly text: string };

/** What comes back from running a hook: a verdict, or a failure (H4). */
export type HookAnswer =
  | { readonly kind: 'Verdict'; readonly verdict: HookVerdict }
  | { readonly kind: 'Threw'; readonly message: string }
  | { readonly kind: 'Malformed'; readonly detail: string }
  | { readonly kind: 'TimedOut' }
  /**
   * A decision hook whose question could not be answered, in a configuration
   * that says the turn stops then (27.3). It is not a broken hook: H4 does not
   * apply, and the turn ends as failed at every point.
   */
  | { readonly kind: 'Unavailable'; readonly detail: string };

function inScope<T>(scope: Scope<T>, value: T): boolean {
  return scope.kind === 'Any' || scope.values.includes(value);
}

export interface HookSubject {
  readonly role: RoleName;
  readonly tool: { readonly kind: 'NoTool' } | { readonly kind: 'Tool'; readonly name: string };
  readonly host: { readonly kind: 'NoHost' } | { readonly kind: 'Host'; readonly name: string };
}

/** The hooks that run at `point` for `subject`, in declared order (26.3). */
export function hooksAt(hooks: readonly HookDefinition[], point: HookPoint, subject: HookSubject): readonly HookRef[] {
  const out: HookRef[] = [];
  for (const hook of hooks) {
    if (!hook.points.includes(point)) continue;
    if (!inScope(hook.filter.roles, subject.role)) continue;
    if (hook.filter.tools.kind === 'Only') {
      if (subject.tool.kind === 'NoTool') continue;
      const name = subject.tool.name;
      if (!hook.filter.tools.values.some((t) => t === name)) continue;
    }
    if (hook.filter.hosts.kind === 'Only') {
      if (subject.host.kind === 'NoHost') continue;
      const name = subject.host.name;
      if (!hook.filter.hosts.values.some((h) => h === name)) continue;
    }
    out.push({ point, hook: hook.name });
  }
  return out;
}

/** What a hook's answer means at its point (H4): it passes, it denies, or the hook is broken. */
export type HookJudgement =
  | { readonly kind: 'Pass' }
  | { readonly kind: 'Deny'; readonly reason: string }
  | { readonly kind: 'Broken'; readonly detail: string }
  /** A decision hook with no answer, configured to stop the turn then (27.3). */
  | { readonly kind: 'Stop'; readonly detail: string };

export function judgeHookAnswer(point: HookPoint, answer: HookAnswer): HookJudgement {
  switch (answer.kind) {
    case 'Verdict':
      if (answer.verdict.kind === 'Deny') {
        return pointCanDeny(point) ? { kind: 'Deny', reason: answer.verdict.reason } : { kind: 'Broken', detail: `a hook at ${point} may not deny` };
      }
      return { kind: 'Pass' };
    case 'Threw':
      return { kind: 'Broken', detail: `the hook threw: ${answer.message}` };
    case 'Malformed':
      return { kind: 'Broken', detail: `the hook returned something that does not parse: ${answer.detail}` };
    case 'TimedOut':
      return { kind: 'Broken', detail: 'the hook did not answer by its deadline' };
    case 'Unavailable':
      return { kind: 'Stop', detail: answer.detail };
  }
}

/** An egress hook's event: what it is told about one request an effect made (26.3). */
export type EgressHookEvent = Extract<HookEvent, { readonly point: 'BeforeEgress' | 'AfterEgress' }>;

/** One verdict of an egress hook on a request made inside an effect, as the log keeps it (26.3, H7). */
export interface EgressHookVerdict {
  readonly effect: EffectId;
  /** The request's place among the requests the effect made, from 0. */
  readonly index: number;
  readonly hook: HookRef;
  readonly event: EgressHookEvent;
  readonly answer: HookAnswer;
}

function sameEgressEvent(a: EgressHookEvent, b: EgressHookEvent): boolean {
  if (a.agent !== b.agent || a.role !== b.role || a.method !== b.method || a.host !== b.host || a.path !== b.path) return false;
  if (a.point === 'BeforeEgress') return b.point === 'BeforeEgress';
  return b.point === 'AfterEgress' && a.status === b.status;
}

/**
 * The answer the log already holds for this hook on the `index`-th request of
 * an effect that runs again after a restart, when that request is the same
 * one. A hook is a pure function of its event (H2), so the recorded answer is
 * the one it would give, and it is not asked twice.
 */
export function recordedEgressAnswer(recorded: readonly EgressHookVerdict[], index: number, hook: HookRef, event: EgressHookEvent): Option<HookAnswer> {
  const found = recorded.find(
    (entry) => entry.index === index && entry.hook.hook === hook.hook && entry.hook.point === hook.point && sameEgressEvent(entry.event, event),
  );
  return found === undefined ? none : some(found.answer);
}
