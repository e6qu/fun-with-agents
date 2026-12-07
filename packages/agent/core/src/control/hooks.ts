// Hooks as the core sees them (26.3): which hooks exist, where they attach,
// what they are told and what they may answer. The hook's source is not here;
// the agent cannot see it (H1).

import type { ActorId, EffectId, HookName, HostName, RoleName, ToolPattern } from '../base/brand.ts';
import type { HttpMethod } from '../domain/egress.ts';
import { none, some } from '../base/result.ts';
import type { NonEmptyArray, Option } from '../base/result.ts';
import type { ToolInvocation } from '../domain/tools.ts';
import type { Brief } from '../delegation/brief.ts';
import type { Payload } from '../base/payload.ts';
import { utf8Decode } from '../base/bytes.ts';
import type { FileChange, ProcessEnd } from '../domain/workspace.ts';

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
  | 'BeforeStop'
  // The points of 26.4.
  | 'UserPromptSubmit'
  | 'SubagentStop'
  | 'SessionEnd'
  | 'AfterCompaction'
  | 'Notification';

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
  'UserPromptSubmit',
  'SubagentStop',
  'SessionEnd',
  'AfterCompaction',
  'Notification',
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
    case 'UserPromptSubmit':
      return true;
    case 'SessionStart':
    case 'AfterModelCall':
    case 'AfterToolCall':
    case 'AfterEgress':
    case 'OnLoopDetected':
    // 26.4: a child that has stopped has already ended, and the others report what has happened.
    case 'SubagentStop':
    case 'SessionEnd':
    case 'AfterCompaction':
    case 'Notification':
      return false;
  }
}

/**
 * Where a command hook may attach (D52): the tool-call, compaction and stop
 * points. Not the egress points, whose requests are already in flight, nor the
 * points around a turn (a user message, the session's start and end, a
 * notification), which other kinds of hook serve.
 */
export function commandHookAllowedAt(point: HookPoint): boolean {
  switch (point) {
    case 'BeforeToolCall':
    case 'AfterToolCall':
    case 'BeforeCompaction':
    case 'AfterCompaction':
    case 'BeforeStop':
    case 'SubagentStop':
      return true;
    case 'SessionStart':
    case 'BeforeModelCall':
    case 'AfterModelCall':
    case 'BeforeEgress':
    case 'AfterEgress':
    case 'BeforeSpawn':
    case 'OnLoopDetected':
    case 'UserPromptSubmit':
    case 'SessionEnd':
    case 'Notification':
      return false;
  }
}

export type Scope<T> = { readonly kind: 'Any' } | { readonly kind: 'Only'; readonly values: NonEmptyArray<T> };

/** Which of an agent's messages a hook at `UserPromptSubmit` is asked about: all, or the one that opens the session (27.4). */
export type PromptScope = 'All' | 'First';

export const PROMPT_SCOPES: NonEmptyArray<PromptScope> = ['All', 'First'];

export interface HookFilter {
  /** Exact names or globs, as other harnesses' matchers name tools (26.4). */
  readonly tools: Scope<ToolPattern>;
  readonly roles: Scope<RoleName>;
  readonly hosts: Scope<HostName>;
  /**
   * At `BeforeStop`, the kinds of stop the hook is asked about: a completed
   * end and a blocked one ask different things (25.4). `Only` keeps the hook
   * from every other point, where there is no stop.
   */
  readonly stops: Scope<StopKind>;
  /**
   * Globs over the workspace paths a file tool writes, `*` crossing `/`: the
   * hook is asked about a call that writes at least one path that matches.
   * `Only` keeps it from every call that writes no file (27.4).
   */
  readonly paths: Scope<string>;
  /** `First`: only the message that opens the session, before the task is set; at no other point. */
  readonly prompts: PromptScope;
}

/** A filter that lets every call through: what a hook with no filter has. */
export const ANY_FILTER: HookFilter = { tools: { kind: 'Any' }, roles: { kind: 'Any' }, hosts: { kind: 'Any' }, stops: { kind: 'Any' }, paths: { kind: 'Any' }, prompts: 'All' };

export interface HookDefinition {
  readonly name: HookName;
  /**
   * `Program`: a sealed function. `Decision`: a yes/no question put to the
   * decision service (27.4); the core needs that only for the deadline.
   * `Command`: a shell command line run in the realm (D52), which the core
   * starts as a program run of the agent's own. Its text is not here (H1).
   */
  readonly kind: 'Program' | 'Decision' | 'Command';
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
  | 'Blocked'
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
    }
  /** A user message, before it reaches the agent (26.4). */
  | { readonly point: 'UserPromptSubmit'; readonly agent: ActorId; readonly role: RoleName; readonly text: string }
  /** A child has ended, and its one result has reached this agent, its parent. */
  | {
      readonly point: 'SubagentStop';
      readonly agent: ActorId;
      readonly role: RoleName;
      readonly child: ActorId;
      readonly what: 'Task' | 'Workflow';
      readonly outcome: 'Succeeded' | 'Failed';
    }
  /** The root agent has stopped in a way no message can resume. */
  | { readonly point: 'SessionEnd'; readonly agent: ActorId; readonly role: RoleName; readonly reason: StopKind }
  | {
      readonly point: 'AfterCompaction';
      readonly agent: ActorId;
      readonly role: RoleName;
      /** The epoch the summary starts. */
      readonly epoch: number;
      readonly reason: 'Compaction' | 'Handoff' | 'ModelChanged';
    }
  /** The session would tell the user something: so far only that the root agent's turn has ended (30.6). */
  | {
      readonly point: 'Notification';
      readonly agent: ActorId;
      readonly role: RoleName;
      readonly notification: 'TurnEnded';
      readonly reason: StopKind;
    };

export type HookVerdict =
  | { readonly kind: 'Allow' }
  | { readonly kind: 'Deny'; readonly reason: string }
  | { readonly kind: 'AddContext'; readonly text: string };

/** What comes back from running a hook: a verdict, or a failure (H4). */
export type HookAnswer =
  | { readonly kind: 'Verdict'; readonly verdict: HookVerdict }
  /**
   * A program hook at `BeforeToolCall` gave the call new arguments (D51). The
   * shell parsed them with the tool's own parser, so the log holds both calls
   * and a replay takes the rewritten one without asking the hook again (H7).
   */
  | {
      readonly kind: 'Rewritten';
      readonly reason: string;
      /** The arguments as the hook gave them. */
      readonly arguments: Payload;
      readonly original: ToolInvocation;
      /** `Invalid` when the arguments do not parse; the core then counts the rewrite as a denial. */
      readonly rewritten: ToolInvocation;
    }
  /** A command hook ran (D52). Its exit status is its verdict, which `commandVerdict` reads. */
  | {
      readonly kind: 'Ran';
      readonly end: ProcessEnd;
      readonly stdout: Payload;
      readonly stderr: Payload;
      /** What it changed in the agent's layer: the agent's own changes. */
      readonly changes: readonly FileChange[];
    }
  | { readonly kind: 'Threw'; readonly message: string }
  | { readonly kind: 'Malformed'; readonly detail: string }
  | { readonly kind: 'TimedOut' }
  /**
   * A decision hook whose question could not be answered, in a configuration
   * that says the turn stops then (27.3). It is not a broken hook: H4 does not
   * apply, and the turn ends as failed at every point.
   */
  | { readonly kind: 'Unavailable'; readonly detail: string };

/**
 * What the Hooks port returns for a program hook: an answer, or new arguments
 * for the call it was told of (D51), which the shell parses before the core
 * sees them.
 */
export type ProgramHookAnswer = HookAnswer | { readonly kind: 'Rewrite'; readonly reason: string; readonly arguments: Payload };

/** What a program hook's function returns: a verdict, or new arguments for the call (D51). */
export type HookOutput = HookVerdict | { readonly kind: 'Rewrite'; readonly reason: string; readonly arguments: Payload };

function inScope<T>(scope: Scope<T>, value: T): boolean {
  return scope.kind === 'Any' || scope.values.includes(value);
}

/** A glob over a whole name: `*` is any run of characters, `?` one character, anything else itself. */
export function globMatches(pattern: string, name: string): boolean {
  // One point to back up to, so that no pattern takes more than |pattern| x |name| steps.
  let p = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    const c = pattern[p];
    if (c !== undefined && c !== '*' && (c === '?' || c === name[n])) {
      p += 1;
      n += 1;
    } else if (c === '*') {
      star = p;
      resume = n;
      p += 1;
    } else if (star >= 0) {
      p = star + 1;
      resume += 1;
      n = resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p += 1;
  return p === pattern.length;
}

/**
 * What is wrong with a filter at the points a hook attaches to: a filter that
 * names what no point it is at has would keep the hook from ever running
 * there. A stop is only at `BeforeStop`, a path a call writes only at the
 * tool-call points, and a session's opening message only at `UserPromptSubmit`.
 */
export function hookFilterProblems(points: readonly HookPoint[], filter: HookFilter): readonly string[] {
  const problems: string[] = [];
  const outside = (allowed: readonly HookPoint[]): HookPoint[] => points.filter((point) => !allowed.includes(point));
  const stops = outside(['BeforeStop']);
  if (filter.stops.kind === 'Only' && stops.length > 0) problems.push(`filter.stops names kinds of stop, and only BeforeStop has a stop; not ${stops.join(', ')}`);
  const paths = outside(['BeforeToolCall', 'AfterToolCall']);
  if (filter.paths.kind === 'Only' && paths.length > 0) problems.push(`filter.paths names paths a call writes, and only BeforeToolCall and AfterToolCall have a call; not ${paths.join(', ')}`);
  if (filter.paths.kind === 'Only' && filter.paths.values.some((pattern) => pattern.trim() === '')) problems.push('filter.paths has an empty pattern');
  const prompts = outside(['UserPromptSubmit']);
  if (filter.prompts === 'First' && prompts.length > 0) problems.push(`filter.prompts is "First", the message that opens the session, and only UserPromptSubmit has a message; not ${prompts.join(', ')}`);
  return problems;
}

export interface HookSubject {
  readonly role: RoleName;
  readonly tool: { readonly kind: 'NoTool' } | { readonly kind: 'Tool'; readonly name: string };
  readonly host: { readonly kind: 'NoHost' } | { readonly kind: 'Host'; readonly name: string };
  /** The stop a stopping hook is asked about. */
  readonly stop: { readonly kind: 'NoStop' } | { readonly kind: 'Stop'; readonly reason: StopKind };
  /** The paths the call writes: none for a call that writes no file. */
  readonly written: readonly string[];
  /** Whether this is the message that opens the session. */
  readonly firstPrompt: boolean;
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
      if (!hook.filter.tools.values.some((pattern) => globMatches(pattern, name))) continue;
    }
    if (hook.filter.hosts.kind === 'Only') {
      if (subject.host.kind === 'NoHost') continue;
      const name = subject.host.name;
      if (!hook.filter.hosts.values.some((h) => h === name)) continue;
    }
    if (hook.filter.stops.kind === 'Only') {
      if (subject.stop.kind === 'NoStop' || !hook.filter.stops.values.includes(subject.stop.reason)) continue;
    }
    if (hook.filter.paths.kind === 'Only') {
      const patterns = hook.filter.paths.values;
      if (!subject.written.some((path) => patterns.some((pattern) => globMatches(pattern, path)))) continue;
    }
    if (hook.filter.prompts === 'First' && !subject.firstPrompt) continue;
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
  | { readonly kind: 'Stop'; readonly detail: string }
  /** The call goes on with new arguments, once the core has checked them against the policy (D51). */
  | { readonly kind: 'Rewrite'; readonly invocation: ToolInvocation; readonly reason: string };

function text(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `${payload.bytes.length} bytes that are not text`;
}

/**
 * A command hook's verdict from its exit status (D52), as other harnesses
 * read one: 0 allows, and its standard output, when there is any, is context;
 * 2 denies, with its standard error as the reason; any other status, a limit
 * or a kill is a failed hook (H4). At a point that cannot deny, 2 gives its
 * standard error as context instead, as those harnesses do after a tool call.
 */
export function commandVerdict(
  point: HookPoint,
  answer: Extract<HookAnswer, { kind: 'Ran' }>,
): { readonly kind: 'Verdict'; readonly verdict: HookVerdict } | { readonly kind: 'Failed'; readonly detail: string } {
  const end = answer.end;
  switch (end.kind) {
    case 'LimitExceeded':
      return { kind: 'Failed', detail: `the command went over its ${end.limit} limit` };
    case 'Killed':
      return { kind: 'Failed', detail: `the command was killed: ${end.detail}` };
    case 'Exited': {
      const stdout = text(answer.stdout).trim();
      const stderr = text(answer.stderr).trim();
      if (end.code === 0) return { kind: 'Verdict', verdict: stdout === '' ? { kind: 'Allow' } : { kind: 'AddContext', text: stdout } };
      if (end.code === 2) {
        if (pointCanDeny(point)) return { kind: 'Verdict', verdict: { kind: 'Deny', reason: stderr === '' ? 'the hook command exited with status 2' : stderr } };
        return { kind: 'Verdict', verdict: stderr === '' ? { kind: 'Allow' } : { kind: 'AddContext', text: stderr } };
      }
      return { kind: 'Failed', detail: `the command exited with status ${end.code}${stderr === '' ? '' : `: ${stderr}`}` };
    }
  }
}

/** The verdict an answer amounts to, when it is one: what the agent's context shows of it. */
export function verdictOf(point: HookPoint, answer: HookAnswer): Option<HookVerdict> {
  if (answer.kind === 'Verdict') return some(answer.verdict);
  if (answer.kind !== 'Ran') return none;
  const read = commandVerdict(point, answer);
  return read.kind === 'Verdict' ? some(read.verdict) : none;
}

export function judgeHookAnswer(point: HookPoint, answer: HookAnswer): HookJudgement {
  switch (answer.kind) {
    case 'Verdict':
      if (answer.verdict.kind === 'Deny') {
        return pointCanDeny(point) ? { kind: 'Deny', reason: answer.verdict.reason } : { kind: 'Broken', detail: `a hook at ${point} may not deny` };
      }
      return { kind: 'Pass' };
    case 'Ran': {
      const read = commandVerdict(point, answer);
      return read.kind === 'Failed' ? { kind: 'Broken', detail: read.detail } : judgeHookAnswer(point, read);
    }
    case 'Rewritten':
      // D51: only a call can be rewritten, only before it runs, and only into a call of the same tool that parses.
      if (point !== 'BeforeToolCall') return { kind: 'Broken', detail: `a hook at ${point} may not rewrite a call` };
      if (answer.rewritten.tool !== answer.original.tool) return { kind: 'Broken', detail: `the rewrite names the tool "${answer.rewritten.tool}", not "${answer.original.tool}"` };
      if (answer.rewritten.kind === 'Invalid') return { kind: 'Broken', detail: `the rewritten arguments do not parse: ${answer.rewritten.problem}` };
      return { kind: 'Rewrite', invocation: answer.rewritten, reason: answer.reason };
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
