// What one conversation looks like, computed from its events (design 21.4).
// The same function serves a conversation read from the start, a range read
// later, and events arriving live: the view is a fold over the log, so a
// reloaded tab shows what the tab before it showed (A3).

import { callKey, describeCommandLine, describeDecisionFailure, describeDenial, describeStanding, err, none, ok, patchPaths, some, standing, utf8Decode } from '@fwa/core';
import type {
  ActorId,
  AgentError,
  AgentEvent,
  CallRef,
  DirectoryEvent,
  MailBody,
  Payload,
  PlanRecord,
  Result,
  StopReason,
  TaskStanding,
  TodoItem,
  ToolInvocation,
  WorkflowEvent,
} from '@fwa/core';
import type { client } from '@fwa/codec';
import { lineDiff } from './diff.ts';
import type { DiffLine } from './diff.ts';

export type ToolStatus = 'Proposed' | 'Running' | 'Succeeded' | 'Failed' | 'Denied' | 'OutcomeUnknown';

/** How a tool call is shown: what it asked for, in the form that reads best. */
export type ToolDetail =
  | { readonly kind: 'Plain'; readonly text: string }
  | { readonly kind: 'Diff'; readonly path: string; readonly lines: readonly DiffLine[] }
  | { readonly kind: 'Terminal'; readonly language: 'JavaScript' | 'Python' | 'Shell'; readonly source: string }
  | { readonly kind: 'Todo'; readonly items: readonly TodoItem[] };

export interface ToolCard {
  readonly kind: 'Tool';
  /** The sequence number of the event that first showed the call. */
  readonly seq: number;
  readonly key: string;
  /** Who asked: the model, a running program, or the agent core itself. */
  readonly origin: CallRef['kind'];
  readonly tool: string;
  /** The kind of call; `Earlier` for a result whose call came before the range read. */
  readonly call: ToolInvocation['kind'] | 'Earlier';
  /** What the call does, in words, with its subject: "Run ls -la", "Edit lib/greet.py". */
  readonly title: string;
  /** What the call did, as its line shows it: "Edit", "$", "Delegate →". The title is the verb and the subject. */
  readonly verb: string;
  /** The agent or workflow a delegation started, once it has one; else empty. */
  readonly agent: string;
  /** The part of the title a reader would copy (a path, a command, an id), set apart from the words; empty when there is none. */
  readonly subject: string;
  readonly detail: ToolDetail;
  readonly status: ToolStatus;
  readonly output: string;
  readonly changed: readonly string[];
}

export type ChatItem =
  /** `images`: how many images the message carried (PJ3). */
  | { readonly kind: 'User'; readonly seq: number; readonly text: string; readonly priority: string; readonly images: number }
  | { readonly kind: 'Assistant'; readonly seq: number; readonly text: string }
  | ToolCard
  /**
   * The start of a turn, where the agent core kept a snapshot of the
   * workspace: a divider, not a card, unless the snapshot failed.
   */
  | { readonly kind: 'Turn'; readonly seq: number; readonly label: string; readonly card: ToolCard }
  /**
   * `more`: detail most readers do not need, such as a provider's own words.
   * `retry`: the turn stopped for a reason that sending the message again may get past.
   */
  | { readonly kind: 'Notice'; readonly seq: number; readonly tone: 'Info' | 'Warning' | 'Error'; readonly text: string; readonly more: string; readonly retry: boolean }
  /** A line that names another conversation, which the client can open. */
  | { readonly kind: 'Link'; readonly seq: number; readonly label: string; readonly conversation: ActorId; readonly text: string }
  | { readonly kind: 'Stopped'; readonly seq: number; readonly completed: boolean; readonly text: string };

export interface WorkflowNodeRow {
  readonly node: string;
  readonly state: 'Preparing' | 'Running' | 'Succeeded' | 'Failed' | 'Retrying' | 'Skipped' | 'Cancelled';
  readonly agent: { readonly kind: 'None' } | { readonly kind: 'Some'; readonly value: ActorId };
  readonly detail: string;
}

/** One acceptance check a judge model was asked about, with what it said (32.3). */
export interface Judgment {
  readonly key: string;
  readonly effect: string;
  readonly name: string;
  readonly criterion: string;
  /** The judge's own words, once it answered. */
  readonly verdict: string;
  readonly status: ToolStatus;
}

/** A delegated child's result, as the agent that started it received it (32.3). */
export interface Report {
  readonly seq: number;
  readonly child: ActorId;
  readonly succeeded: boolean;
  readonly text: string;
}

/** An agent's request to merge a child's layer into its own, and how it went (32.3). */
export interface Merge {
  readonly key: string;
  readonly child: ActorId;
  readonly status: ToolStatus;
  readonly output: string;
}

export interface ConversationView {
  readonly conversation: ActorId;
  /** The sequence number of the next event this view has not seen. */
  readonly next: number;
  readonly items: readonly ChatItem[];
  /** Model text that is still streaming. It is replaced by the message once that is stored. */
  readonly streaming: string;
  readonly activity: 'Idle' | 'Working' | 'Stopped';
  /**
   * How many times it has stopped: each turn's end, and a workflow's. A turn
   * can begin and end in one batch of events, where its working is never seen.
   */
  readonly stops: number;
  readonly todo: readonly TodoItem[];
  /** The agent's plan (20.8), with what it handed on and how each of those ended; none while it has written none. */
  readonly plan: PlanRecord | undefined;
  readonly nodes: readonly WorkflowNodeRow[];
  readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
  readonly judgments: readonly Judgment[];
  readonly reports: readonly Report[];
  readonly merges: readonly Merge[];
  /** The agent's last reply: a delegated agent's result is its last reply (9.1). */
  readonly reply: string;
  /** How it stopped, in words; empty while it has not. */
  readonly stopped: string;
  /** A workflow's own events, which its graph is folded from (32.3). */
  readonly workflow: readonly WorkflowEvent[];
  /** The writes and edits the agent's calls made, in order, to work out what each file became (`fileChanges`). */
  readonly fileEdits: readonly FileEdit[];
  /** Writes and edits asked for whose result has not come yet, by call. */
  readonly pendingEdits: readonly { readonly key: string; readonly edit: FileEdit }[];
}

/** A whole-file write or a find-and-replace edit that one of the agent's calls made. */
export type FileEdit =
  | { readonly kind: 'Write'; readonly path: string; readonly content: string }
  | { readonly kind: 'Edit'; readonly path: string; readonly find: string; readonly replace: string; readonly all: boolean };

/**
 * What each file the agent wrote or edited became, as one diff per file: a file
 * written and then edited is shown as written with the edits in it, not as its
 * last edit. A write is shown against nothing, as its call's card shows it; edits
 * to a file whose content is not known are shown one after another.
 */
export function fileChanges(edits: readonly FileEdit[]): readonly { readonly path: string; readonly lines: readonly DiffLine[] }[] {
  type Known = { readonly kind: 'Content'; readonly text: string } | { readonly kind: 'Edits'; readonly lines: readonly DiffLine[] };
  const files = new Map<string, Known>();
  for (const edit of edits) {
    const was = files.get(edit.path);
    if (edit.kind === 'Write') {
      files.set(edit.path, { kind: 'Content', text: edit.content });
    } else if (was?.kind === 'Content' && edit.find !== '' && was.text.includes(edit.find)) {
      // A function as the replacement, so that "$&" and the like in the new text stay as they are.
      const text = edit.all ? was.text.split(edit.find).join(edit.replace) : was.text.replace(edit.find, () => edit.replace);
      files.set(edit.path, { kind: 'Content', text });
    } else {
      const before = was === undefined ? [] : was.kind === 'Content' ? lineDiff('', was.text) : was.lines;
      files.set(edit.path, { kind: 'Edits', lines: [...before, ...lineDiff(edit.find, edit.replace)] });
    }
  }
  return [...files.entries()].map(([path, known]) => ({ path, lines: known.kind === 'Content' ? lineDiff('', known.text) : known.lines }));
}

/** A task of a plan as its graph shows it (20.8). */
export interface PlanRow {
  readonly id: string;
  readonly text: string;
  /** The longest chain of tasks before this one, from 0: the tasks of a stage do not wait for one another. */
  readonly stage: number;
  /** "yours", or the role the task was delegated to. */
  readonly who: string;
  readonly standing: TaskStanding;
  /** How the standing reads, with a capital. */
  readonly said: string;
  readonly after: readonly string[];
}

/** A plan's tasks by stage, in the order the plan gives them within a stage. */
export function planRows(record: PlanRecord): readonly PlanRow[] {
  const tasks = record.plan.tasks;
  const stages = new Map<string, number>();
  const stageOf = (id: string, seen: ReadonlySet<string>): number => {
    const known = stages.get(id);
    if (known !== undefined) return known;
    const task = tasks.find((candidate) => candidate.id === id);
    // A plan is a graph (checked when it was written); a cycle here would be a bad log, and is not followed.
    const before = task === undefined || seen.has(id) ? [] : task.after.map((upstream) => stageOf(upstream, new Set([...seen, id])) + 1);
    const stage = Math.max(0, ...before);
    stages.set(id, stage);
    return stage;
  };
  const rows = tasks.map((task, index) => {
    const now = standing(record, task);
    const said = describeStanding(now);
    return {
      index,
      row: {
        id: task.id,
        text: task.text,
        stage: stageOf(task.id, new Set()),
        who: task.work.kind === 'Own' ? 'yours' : task.work.brief.role.role,
        standing: now,
        said: `${said.slice(0, 1).toUpperCase()}${said.slice(1)}`,
        after: task.after,
      },
    };
  });
  return rows.sort((a, b) => a.row.stage - b.row.stage || a.index - b.index).map((entry) => entry.row);
}

export function emptyView(conversation: ActorId): ConversationView {
  return {
    conversation,
    next: 0,
    items: [],
    streaming: '',
    activity: 'Idle',
    stops: 0,
    todo: [],
    plan: undefined,
    nodes: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    judgments: [],
    reports: [],
    merges: [],
    reply: '',
    stopped: '',
    workflow: [],
    fileEdits: [],
    pendingEdits: [],
  };
}

export function payloadText(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${payload.bytes.length} bytes of ${payload.mediaType}]`;
}

function plain(text: string): ToolDetail {
  return { kind: 'Plain', text };
}

/** The longest a command is shown in a card's title before it is cut, with an ellipsis. */
const COMMAND_IN_TITLE = 60;

/** A command as a title shows it: its first line, cut with an ellipsis when it goes on. */
export function shortCommand(command: string): string {
  const lines = command.trim().split('\n');
  const first = (lines[0] ?? '').trim();
  if (first.length > COMMAND_IN_TITLE) return `${first.slice(0, COMMAND_IN_TITLE).trimEnd()}…`;
  return lines.length > 1 ? `${first}…` : first;
}

interface Described {
  readonly title: string;
  readonly verb: string;
  readonly subject: string;
  readonly detail: ToolDetail;
}

function described(verb: string, subject: string, detail: ToolDetail): Described {
  return { title: subject === '' ? verb : `${verb} ${subject}`, verb, subject, detail };
}

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? '' : 's'}`;
}

/** A call as its line names it (DESIGN 32.4): a short verb and what it acted on, never a sentence. */
export function describeInvocation(invocation: ToolInvocation): Described {
  switch (invocation.kind) {
    case 'File': {
      const op = invocation.op;
      switch (op.kind) {
        case 'Read':
          return described('Read', op.path, plain(op.range.kind === 'Whole' ? '' : op.range.kind === 'Lines' ? `lines ${op.range.from}–${op.range.from + op.range.count - 1}` : `bytes ${op.range.offset}–${op.range.offset + op.range.length - 1}`));
        case 'Write':
          return described('Write', op.path, { kind: 'Diff', path: op.path, lines: lineDiff('', payloadText(op.content)) });
        case 'Edit':
          return described('Edit', op.path, { kind: 'Diff', path: op.path, lines: lineDiff(op.find, op.replace) });
        case 'List':
          return described('List', op.path, plain(`depth ${op.depth}`));
        case 'Glob':
          return described('Find', op.pattern, plain(op.base));
        case 'Grep':
          return described('Search', op.pattern, plain(`${op.base}${op.glob.kind === 'Matching' ? ` ${op.glob.pattern}` : ''}`));
        case 'Stat':
          return described('Stat', op.path, plain(''));
        case 'MakeDirectory':
          return described('Mkdir', op.path, plain(''));
        case 'Remove':
          return described(op.recursive ? 'Remove -r' : 'Remove', op.path, plain(''));
        case 'Patch':
          return described('Patch', plural(op.files.length, 'file'), plain(op.files.flatMap(patchPaths).join('\n')));
        case 'Move':
          return described('Move', `${op.from} → ${op.to}`, plain(''));
        case 'Snapshot':
          return described('Snapshot', op.label, plain(''));
        case 'Rewind':
          return described('Rewind', '', plain(`layer ${op.to}`));
        case 'DiffChild':
          return described('Diff', op.child, plain(''));
        case 'MergeChild':
          return described('Merge', op.child, plain(''));
      }
      break;
    }
    case 'Exec': {
      const program = invocation.program;
      switch (program.kind) {
        case 'JavaScript':
          return described('Run JS', shortCommand(program.code), { kind: 'Terminal', language: 'JavaScript', source: program.code });
        case 'Python':
          return described('Run Python', shortCommand(program.code), { kind: 'Terminal', language: 'Python', source: program.code });
        case 'Shell':
          return described('$', shortCommand(program.command), { kind: 'Terminal', language: 'Shell', source: program.command });
        case 'Plugin':
          return described('Plugin', program.tool, plain(`${program.module}\n${program.input}`));
        case 'Wasi':
          return described('$', shortCommand(describeCommandLine(program.tool, program.args)), { kind: 'Terminal', language: 'Shell', source: describeCommandLine(program.tool, program.args) });
        case 'Index':
          return described('Index', plural(program.files.length, `${program.language} file`), plain(program.files.join('\n')));
        case 'Tests':
          return described('Test', plural(program.files.length, 'file'), plain(program.files.join('\n')));
        case 'Typecheck':
          return program.target.kind === 'Files'
            ? described('Typecheck', plural(program.target.files.length, 'file'), plain(program.target.files.join('\n')))
            : described('Typecheck', program.target.tsconfig, plain(program.target.tsconfig));
      }
      break;
    }
    case 'Fetch':
      // The URL is held parsed; a title shows it as it is written.
      return described(invocation.method, `https://${invocation.url.host}${invocation.url.path}${invocation.url.query === '' ? '' : `?${invocation.url.query}`}`, plain(invocation.body.kind === 'Body' ? payloadText(invocation.body.payload) : ''));
    case 'Todo':
      return described('Plan', plural(invocation.items.length, 'item'), { kind: 'Todo', items: invocation.items });
    case 'Blocked':
      return described('Blocked', '', plain(invocation.reason));
    case 'Plan':
      return described(
        'Plan',
        plural(invocation.plan.tasks.length, 'task'),
        plain(invocation.plan.tasks.map((task) => `${task.id} [${task.work.kind === 'Own' ? 'yours' : `${task.work.brief.role.role}${task.work.cancelled ? ', cancelled' : ''}`}]${task.after.length === 0 ? '' : ` after ${task.after.join(', ')}`}: ${task.text}`).join('\n')),
      );
    case 'Spawn':
      return described('Delegate →', invocation.brief.role.role, plain(invocation.brief.objective));
    case 'SpawnWorkflow':
      return described('Workflow', plural(invocation.workflow.nodes.length, 'node'), plain(invocation.workflow.nodes.map((node) => `${node.id}: ${node.brief.objective}`).join('\n')));
    case 'Send':
      return described('Message', invocation.to, plain(invocation.text));
    case 'Wait':
      return invocation.target.kind === 'AnyChild' ? described('Wait any', '', plain('')) : described('Wait', invocation.target.children.join(', '), plain(''));
    case 'Cancel':
      return described('Cancel', invocation.child, plain(''));
    case 'ListAgents':
      return described('List agents', '', plain(''));
    case 'Judge':
      return described('Check:', invocation.name, plain(invocation.criterion));
    case 'LoadTools':
      return described('Find tools', invocation.query, plain(invocation.tools.join('\n')));
    case 'Opaque':
      return described(invocation.tool, '', plain(payloadText(invocation.args)));
    case 'Invalid':
      return described('Invalid call', invocation.tool, plain(`${invocation.problem}\n${payloadText(invocation.args)}`));
  }
  throw new Error('unreachable');
}

function describeStop(reason: StopReason): string {
  switch (reason.kind) {
    case 'Completed':
      return 'Done';
    case 'Blocked':
      return `Blocked: ${reason.detail}`;
    case 'UserStopped':
      return 'Stopped';
    case 'Cancelled':
      return `Cancelled by ${reason.by}`;
    case 'LimitReached':
      return `Limit: ${reason.bound}`;
    case 'LoopDetected':
      return `Loop: ${reason.pattern}`;
    case 'HookFailed':
      return `Hook ${reason.hook} failed`;
    case 'Failed':
      return `Stopped: ${reason.detail}`;
    case 'CoreFault':
      return `Fault: ${reason.detail}`;
    case 'RecoveryFailed':
      return `Couldn't recover: ${reason.detail}`;
  }
}

/** An error as a notice says it: what happened and what to do, with the detail behind a disclosure where there is one. */
function errorNotice(error: AgentError): { readonly text: string; readonly more: string; readonly retry: boolean } {
  if (error.kind === 'ModelFailed' && error.failure.kind === 'ProviderError') {
    const failure = error.failure;
    return {
      text: `Provider error (HTTP ${failure.status})${failure.retried > 0 ? ` ×${failure.retried + 1}` : ''}`,
      more: failure.detail,
      retry: true,
    };
  }
  return { text: describeError(error), more: '', retry: false };
}

function describeError(error: AgentError): string {
  switch (error.kind) {
    case 'UnexpectedMessage':
      return `Unexpected ${error.message} (${error.phase}): ${error.detail}`;
    case 'ModelFailed': {
      const failure = error.failure;
      switch (failure.kind) {
        case 'ProviderError':
          return `Provider ${failure.status}: ${failure.detail}${failure.retried > 0 ? ` ×${failure.retried}` : ''}`;
        case 'ResponseUnparseable':
          return `Bad model response at ${failure.path}: expected ${failure.expected}, found ${failure.found}`;
        case 'UnsupportedCapability':
          return `Model lacks ${failure.capability}`;
      }
      break;
    }
    case 'EffectFailed':
      return `${error.effect} failed: ${error.failure.kind === 'DeadlineExceeded' ? 'deadline passed' : error.failure.detail}`;
    case 'HookFailed':
      return `Hook ${error.hook} failed: ${error.detail}`;
    case 'ReplayMismatch':
      return `Replay mismatch: call ${error.index} of ${error.execution}`;
    case 'LateAnswer':
      return `Late answer to ${error.effect}`;
    case 'LateModelAnswer':
      return `Late model answer to ${error.effect} (cost counted)`;
    case 'DecisionFailed':
      return `Decision failed: ${describeDecisionFailure(error.failure)}${error.then === 'Stopped' ? '' : ' (went on)'}`;
  }
  throw new Error('unreachable');
}

function describeMail(body: MailBody): string {
  switch (body.kind) {
    case 'Text':
      return body.text;
    case 'Cancel':
      return 'Cancel.';
    case 'TaskResult':
      return body.result.outcome.kind === 'Succeeded'
        ? `${body.result.outcome.provenance.kind === 'Verified' ? `Verified by ${body.result.outcome.provenance.checks.join(', ')}.` : 'Not verified.'} ${payloadText(body.result.outcome.output)}`
        : `Failed: ${body.result.outcome.reason}`;
    case 'Input':
      return `Input "${body.input.name}"`;
    case 'WorkflowResult':
      return `Workflow ${body.result.succeeded ? 'succeeded' : 'failed'}: ${body.result.nodes.map((node) => `${node.node} ${node.state}`).join(', ')}`;
    case 'PlanGrow':
      return `Hand on ${body.workflow.nodes.map((node) => node.id).join(', ')}`;
    case 'PlanCancel':
      return `Cancel ${body.tasks.join(', ')}`;
    case 'PlanTask':
      return body.report.end === 'Succeeded' && body.report.output.kind === 'Some'
        ? `Task ${body.report.task} succeeded. ${body.report.provenance.kind === 'Verified' ? `Verified by ${body.report.provenance.checks.join(', ')}.` : 'Not verified.'} ${payloadText(body.report.output.value)}`
        : `Task ${body.report.task} ${body.report.end.toLowerCase()}${body.report.detail === '' ? '' : `: ${body.report.detail}`}`;
  }
}

/** The working copy a fold changes. Nothing outside `foldEvents` sees it. */
interface Draft {
  readonly items: ChatItem[];
  readonly cards: Map<string, number>;
  readonly nodes: Map<string, WorkflowNodeRow>;
  streaming: string;
  activity: ConversationView['activity'];
  stops: number;
  todo: readonly TodoItem[];
  plan: PlanRecord | undefined;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  readonly judgments: Judgment[];
  readonly reports: Report[];
  readonly merges: Merge[];
  reply: string;
  stopped: string;
  readonly workflow: WorkflowEvent[];
  readonly fileEdits: FileEdit[];
  pendingEdits: readonly { readonly key: string; readonly edit: FileEdit }[];
}

/** The write or edit a call asks for, if it is one. */
function fileEditOf(invocation: ToolInvocation): FileEdit | undefined {
  if (invocation.kind !== 'File') return undefined;
  const op = invocation.op;
  if (op.kind === 'Write') return { kind: 'Write', path: op.path, content: payloadText(op.content) };
  if (op.kind === 'Edit') return { kind: 'Edit', path: op.path, find: op.find, replace: op.replace, all: op.occurrence === 'All' };
  return undefined;
}

/** Takes a call's write or edit off the pending list, and keeps it if the call succeeded. */
function settleEdit(draft: Draft, ref: CallRef, succeeded: boolean): void {
  const key = callKey(ref);
  const pending = draft.pendingEdits.find((entry) => entry.key === key);
  if (pending === undefined) return;
  draft.pendingEdits = draft.pendingEdits.filter((entry) => entry.key !== key);
  if (succeeded) draft.fileEdits.push(pending.edit);
}

/** Settles the judgment or the merge that a tool call's result answers, if it is one. */
function settleSide(draft: Draft, ref: CallRef, status: ToolStatus, output: string): void {
  const key = callKey(ref);
  const judged = draft.judgments.findIndex((judgment) => judgment.key === key);
  const judgment = draft.judgments[judged];
  if (judgment !== undefined) draft.judgments[judged] = { ...judgment, status, verdict: judgment.verdict === '' ? output : judgment.verdict };
  const merged = draft.merges.findIndex((merge) => merge.key === key);
  const merge = draft.merges[merged];
  if (merge !== undefined) draft.merges[merged] = { ...merge, status, output };
}

function card(draft: Draft, seq: number, ref: CallRef, invocation: ToolInvocation, status: ToolStatus): void {
  const key = callKey(ref);
  // A model's call is first seen in its message, a system call as it starts: either way it waits for its result.
  const edit = fileEditOf(invocation);
  if (edit !== undefined && !draft.pendingEdits.some((entry) => entry.key === key)) draft.pendingEdits = [...draft.pendingEdits, { key, edit }];
  const at = draft.cards.get(key);
  const existing = at === undefined ? undefined : draft.items[at];
  if (at !== undefined && existing !== undefined && existing.kind === 'Tool') {
    draft.items[at] = { ...existing, status };
    return;
  }
  if (at !== undefined && existing !== undefined && existing.kind === 'Turn') {
    draft.items[at] = { ...existing, card: { ...existing.card, status } };
    return;
  }
  const described = describeInvocation(invocation);
  const made: ToolCard = { kind: 'Tool', seq, key, origin: ref.kind, tool: invocation.tool, call: invocation.kind, title: described.title, verb: described.verb, agent: '', subject: described.subject, detail: described.detail, status, output: '', changed: [] };
  if (ref.kind === 'System' && ref.purpose === 'TurnSnapshot' && invocation.kind === 'File' && invocation.op.kind === 'Snapshot') {
    // The snapshot kept as a turn opens is housekeeping: it marks where the turn starts, before the message that opened it.
    const last = draft.items[draft.items.length - 1];
    const at = last !== undefined && last.kind === 'User' ? draft.items.length - 1 : draft.items.length;
    draft.items.splice(at, 0, { kind: 'Turn', seq, label: capitalised(invocation.op.label), card: made });
    draft.cards.set(key, at);
    return;
  }
  draft.cards.set(key, draft.items.length);
  draft.items.push(made);
}

/** Whether a failed result is the core's read of a memory index that does not exist yet. */
function noNotesYet(ref: CallRef, output: string): boolean {
  return ref.kind === 'System' && ref.purpose === 'MemoryIndex' && output.startsWith('no such file or directory:');
}

function capitalised(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** The line under a card that names what it changed, or nothing when its title already names the one file. */
export function changedLine(card: ToolCard): string {
  if (card.changed.length === 0) return '';
  const only = card.changed.length === 1 ? (card.changed[0] ?? '') : '';
  const named = card.subject !== '' && only !== '' && (only === card.subject || only.endsWith(`/${card.subject}`) || card.subject.endsWith(`/${only}`));
  return named ? '' : `Changed: ${card.changed.join(', ')}`;
}

/** What the agent is doing now, for the working line: the call that runs, or the model it waits for. */
export function currentStep(view: ConversationView): string {
  if (view.activity !== 'Working') return '';
  for (let index = view.items.length - 1; index >= 0; index -= 1) {
    const item = view.items[index];
    if (item === undefined) continue;
    if (item.kind === 'Tool' && (item.status === 'Running' || item.status === 'Proposed')) return item.title;
    if (item.kind === 'User' || item.kind === 'Stopped') break;
  }
  return view.streaming === '' ? 'Thinking' : 'Writing';
}

function settle(draft: Draft, seq: number, ref: CallRef, status: ToolStatus, output: string, changed: readonly string[]): void {
  const at = draft.cards.get(callKey(ref));
  const existing = at === undefined ? undefined : draft.items[at];
  if (at !== undefined && existing !== undefined && existing.kind === 'Turn') {
    draft.items[at] = { ...existing, card: { ...existing.card, status, output, changed } };
    return;
  }
  if (at === undefined || existing === undefined || existing.kind !== 'Tool') {
    // A range that starts after the call: the result is shown without its request.
    draft.items.push({ kind: 'Tool', seq, key: callKey(ref), origin: ref.kind, tool: '', call: 'Earlier', title: 'Earlier call', verb: 'Earlier call', agent: '', subject: '', detail: plain(''), status, output, changed });
    return;
  }
  draft.items[at] = { ...existing, status, output, changed };
}

function applyAgent(draft: Draft, event: AgentEvent): void {
  const seq = event.seq;
  const notice = (tone: 'Info' | 'Warning' | 'Error', text: string): void => {
    draft.items.push({ kind: 'Notice', seq, tone, text, more: '', retry: false });
  };
  switch (event.kind) {
    case 'user_message':
      draft.items.push({ kind: 'User', seq, text: event.text, priority: event.priority, images: event.images.length });
      draft.activity = 'Working';
      return;
    case 'model_call':
      draft.activity = 'Working';
      draft.streaming = '';
      if (event.purpose !== 'Turn') notice('Info', event.purpose === 'Summary' ? 'Summarising…' : `Model call: ${event.purpose}`);
      return;
    case 'assistant_message': {
      draft.streaming = '';
      draft.tokens = {
        input: draft.tokens.input + event.message.usage.input,
        output: draft.tokens.output + event.message.usage.output,
        cacheRead: draft.tokens.cacheRead + event.message.usage.cacheRead,
        cacheWrite: draft.tokens.cacheWrite + event.message.usage.cacheWrite,
      };
      let text = '';
      for (const part of event.message.parts) {
        if (part.kind === 'Text') {
          text += part.text;
        } else if (part.kind === 'ToolUse') {
          if (text !== '') draft.items.push({ kind: 'Assistant', seq, text });
          text = '';
          card(draft, seq, { kind: 'Model', call: part.call }, part.invocation, 'Proposed');
        }
      }
      if (text !== '') draft.items.push({ kind: 'Assistant', seq, text });
      const whole = event.message.parts.map((part) => (part.kind === 'Text' ? part.text : '')).join('');
      if (whole !== '') draft.reply = whole;
      return;
    }
    case 'judge_message': {
      const said = event.message.parts.map((part) => (part.kind === 'Text' ? part.text : '')).join('');
      notice('Info', `Judge: ${said}`);
      const at = draft.judgments.findIndex((judgment) => judgment.effect === event.effect);
      const judgment = draft.judgments[at];
      if (judgment !== undefined) draft.judgments[at] = { ...judgment, verdict: said };
      return;
    }
    case 'tool_call': {
      card(draft, seq, event.ref, event.invocation, 'Running');
      if (event.invocation.kind === 'Todo') draft.todo = event.invocation.items;
      if (event.invocation.kind === 'Judge') {
        draft.judgments.push({ key: callKey(event.ref), effect: event.effect, name: event.invocation.name, criterion: event.invocation.criterion, verdict: '', status: 'Running' });
      }
      if (event.invocation.kind === 'File' && event.invocation.op.kind === 'MergeChild') {
        draft.merges.push({ key: callKey(event.ref), child: event.invocation.op.child, status: 'Running', output: '' });
      }
      return;
    }
    case 'tool_result':
      settleEdit(draft, event.ref, event.outcome.kind === 'Succeeded');
      if (event.outcome.kind === 'Succeeded') {
        settle(draft, seq, event.ref, 'Succeeded', payloadText(event.outcome.content), event.outcome.changes.map((change) => change.path));
        settleSide(draft, event.ref, 'Succeeded', payloadText(event.outcome.content));
      } else if (noNotesYet(event.ref, payloadText(event.outcome.content))) {
        // C6: a workspace with no memory index has remembered nothing yet, an ordinary state the core
        // reads at the start of every epoch, so it is not shown as a failed step.
        settle(draft, seq, event.ref, 'Succeeded', 'No notes yet', []);
      } else {
        settle(draft, seq, event.ref, 'Failed', payloadText(event.outcome.content), []);
        settleSide(draft, event.ref, 'Failed', payloadText(event.outcome.content));
      }
      return;
    case 'tool_outcome_unknown':
      settleEdit(draft, event.ref, false);
      settle(draft, seq, event.ref, 'OutcomeUnknown', 'Interrupted; outcome unknown', []);
      settleSide(draft, event.ref, 'OutcomeUnknown', '');
      return;
    case 'policy_denied':
      settleEdit(draft, event.ref, false);
      settle(draft, seq, event.ref, 'Denied', describeDenial(event.denial), []);
      settleSide(draft, event.ref, 'Denied', describeDenial(event.denial));
      return;
    case 'egress_request': {
      const record = event.record;
      // Y2: a denial names the rule or grant that was missing, as every denial does.
      const outcome =
        record.disposition.kind === 'Sent'
          ? `${record.disposition.status}`
          : record.disposition.kind === 'Denied'
            ? describeDenial({ kind: 'Egress', denial: record.disposition.denial })
            : `failed: ${record.disposition.detail}`;
      notice(record.disposition.kind === 'Sent' ? 'Info' : 'Warning', `${record.method} https://${record.host}${record.path} → ${outcome}${record.secret.kind === 'Attached' ? ` (credential ${record.secret.id})` : ''}`);
      return;
    }
    case 'limit_reached':
      notice('Warning', `Limit: ${event.bound} (${event.value} / ${event.limit})`);
      return;
    case 'loop_detected':
      notice('Warning', `${event.stage === 'Warned' ? 'Possible loop' : 'Loop'}: ${event.pattern}, ${event.detail}`);
      return;
    case 'compaction':
      notice('Info', 'Compacted');
      return;
    case 'epoch_start':
      notice('Info', event.reason === 'Handoff' ? 'Handed off' : event.reason === 'ModelChanged' ? `Model: ${event.model.provider}/${event.model.model}` : 'New context');
      draft.todo = event.todo;
      draft.plan = event.plan.kind === 'Some' ? event.plan.value : undefined;
      return;
    case 'plan_changed':
      // What was handed on, and how it ended, is kept: a plan written again changes only what is to come.
      draft.plan = { plan: event.plan, workflow: draft.plan?.workflow ?? none, released: draft.plan?.released ?? [], reports: draft.plan?.reports ?? [] };
      return;
    case 'plan_released':
      if (draft.plan !== undefined) draft.plan = { ...draft.plan, workflow: some(event.workflow), released: [...draft.plan.released, ...event.tasks] };
      return;
    case 'spawn': {
      // The line that asked for the child links to it, now that it has an id; a child with no such line is said on its own.
      const call = event.what === 'Agent' ? 'Spawn' : 'SpawnWorkflow';
      const asking = draft.items.findLastIndex((item) => item.kind === 'Tool' && item.call === call && item.agent === '' && item.status !== 'Failed');
      const card = draft.items[asking];
      if (card !== undefined && card.kind === 'Tool') draft.items[asking] = { ...card, agent: event.child };
      else draft.items.push({ kind: 'Link', seq, label: event.what === 'Agent' ? `Delegate → ${event.role}` : 'Workflow', conversation: event.child, text: '' });
      return;
    }
    case 'mail_in':
      draft.items.push({ kind: 'Link', seq, label: 'From', conversation: event.from, text: describeMail(event.body) });
      if (event.body.kind === 'TaskResult') {
        const outcome = event.body.result.outcome;
        draft.reports.push({ seq, child: event.body.result.child, succeeded: outcome.kind === 'Succeeded', text: outcome.kind === 'Succeeded' ? payloadText(outcome.output) : outcome.reason });
      }
      if (event.body.kind === 'PlanTask') {
        const report = event.body.report;
        const plan = draft.plan;
        if (plan !== undefined && !plan.reports.some((known) => known.task === report.task)) draft.plan = { ...plan, reports: [...plan.reports, report] };
      }
      return;
    case 'mail_out':
      draft.items.push({ kind: 'Link', seq, label: 'To', conversation: event.to, text: describeMail(event.body) });
      return;
    case 'layer_changed':
      // A snapshot is shown by the turn's divider, or by the card that asked for it; a rewind is news.
      if (event.cause !== 'Snapshot') notice('Info', 'Workspace rewound');
      return;
    case 'process_killed':
      notice('Warning', `Stopped: ${event.detail}`);
      return;
    case 'sandbox_notice':
      notice('Info', `Sandbox: ${event.text}`);
      return;
    case 'workspace_moved':
      if (event.move.kind === 'RewindAbandoned') {
        notice('Warning', `Could not rewind to turn ${event.move.turn}: ${event.move.detail}`);
        return;
      }
      notice(
        event.move.kind === 'ImportAbandoned' ? 'Warning' : 'Info',
        event.move.kind === 'Imported'
          ? `Imported ${event.move.files} files from ${event.move.source}`
          : event.move.kind === 'ImportAbandoned'
            ? `Import dropped: ${event.move.detail}`
            : `Rewound to turn ${event.move.turn}`,
      );
      return;
    case 'skill_loaded':
      notice('Info', `Skill ${event.skill}${event.tools.kind === 'Only' ? ` · tools: ${event.tools.tools.join(', ') || 'none'}` : ''}`);
      return;
    case 'stopped': {
      draft.streaming = '';
      draft.activity = 'Stopped';
      draft.stops += 1;
      // A turn the model provider failed has its notice just before, which says the rest.
      const last = draft.items[draft.items.length - 1];
      const text = event.reason.kind === 'Failed' && last !== undefined && last.kind === 'Notice' && last.retry ? 'Stopped: provider error' : describeStop(event.reason);
      draft.stopped = text;
      draft.items.push({ kind: 'Stopped', seq, completed: event.reason.kind === 'Completed', text });
      return;
    }
    case 'error': {
      const said = errorNotice(event.error);
      draft.items.push({ kind: 'Notice', seq, tone: 'Error', text: said.text, more: said.more, retry: said.retry });
      return;
    }
    case 'hook_call':
    case 'hook_verdict':
    // An egress hook's denial is seen through the request's record and the tool's result.
    case 'egress_hook':
    // A decision changes what the reader sees only through its hook's verdict or the check's result.
    case 'decision':
    case 'host_call':
    case 'checkpoint':
      return;
  }
}

function applyWorkflow(draft: Draft, event: WorkflowEvent): void {
  const seq = event.seq;
  draft.workflow.push(event);
  const row = (node: string, change: Partial<WorkflowNodeRow>): void => {
    const existing = draft.nodes.get(node) ?? { node, state: 'Preparing', agent: { kind: 'None' }, detail: '' };
    draft.nodes.set(node, { ...existing, ...change });
  };
  switch (event.kind) {
    case 'workflow_started':
      draft.activity = 'Working';
      draft.items.push({ kind: 'Notice', seq, tone: 'Info', text: 'Workflow started', more: '', retry: false });
      return;
    case 'node_preparing':
      row(event.node, { state: 'Preparing' });
      return;
    case 'node_started':
      row(event.node, { state: 'Running', agent: { kind: 'Some', value: event.agent } });
      draft.items.push({ kind: 'Link', seq, label: `Node ${event.node}:`, conversation: event.agent, text: '' });
      return;
    case 'node_succeeded':
      row(event.node, { state: 'Succeeded', detail: `${event.provenance.kind === 'Verified' ? `verified by ${event.provenance.checks.join(', ')}` : 'unverified'}; ${event.tokens} tokens` });
      draft.items.push({ kind: 'Notice', seq, tone: 'Info', text: `Node ${event.node}: succeeded`, more: payloadText(event.output), retry: false });
      return;
    case 'node_failed':
      row(event.node, { state: event.final ? 'Failed' : 'Retrying', detail: event.reason });
      draft.items.push({ kind: 'Notice', seq, tone: event.final ? 'Error' : 'Warning', text: `Node ${event.node}: ${event.final ? 'failed' : 'retrying'}: ${event.reason}`, more: '', retry: false });
      return;
    case 'node_skipped':
      row(event.node, { state: 'Skipped' });
      draft.items.push({ kind: 'Notice', seq, tone: 'Info', text: `Node ${event.node}: skipped`, more: '', retry: false });
      return;
    case 'node_cancelled':
      row(event.node, { state: 'Cancelled' });
      draft.items.push({ kind: 'Notice', seq, tone: 'Warning', text: `Node ${event.node}: cancelled`, more: '', retry: false });
      return;
    case 'workflow_finished':
      draft.activity = 'Stopped';
      draft.stops += 1;
      draft.stopped = event.succeeded ? 'Workflow succeeded' : 'Workflow failed';
      draft.items.push({ kind: 'Stopped', seq, completed: event.succeeded, text: draft.stopped });
      return;
    case 'workflow_halted':
      draft.activity = 'Stopped';
      draft.stops += 1;
      draft.stopped = `Workflow halted: ${event.reason.detail}`;
      draft.items.push({ kind: 'Stopped', seq, completed: false, text: draft.stopped });
      return;
  }
}

function applyDirectory(draft: Draft, event: DirectoryEvent): void {
  switch (event.kind) {
    case 'conversation_recorded':
      draft.items.push({ kind: 'Link', seq: event.seq, label: `${event.entry.conversation} is ${event.entry.state}:`, conversation: event.entry.id, text: event.entry.role });
      return;
    case 'link_recorded':
      draft.items.push({ kind: 'Link', seq: event.seq, label: `${event.entry.source} ${event.entry.link}`, conversation: event.entry.target, text: event.entry.detail });
      return;
  }
}

/**
 * The view after `events`. They must continue the view: the first has the
 * sequence number `view.next`, and each follows the one before. Anything else
 * is a fault in the client, and is refused rather than shown wrongly.
 */
export function foldEvents(view: ConversationView, events: readonly client.ConversationEvent[]): ConversationView {
  if (events.length === 0) return view;
  const cards = new Map<string, number>();
  view.items.forEach((item, index) => {
    if (item.kind === 'Tool') cards.set(item.key, index);
    if (item.kind === 'Turn') cards.set(item.card.key, index);
  });
  const draft: Draft = {
    items: [...view.items],
    cards,
    nodes: new Map(view.nodes.map((row) => [row.node, row])),
    streaming: view.streaming,
    activity: view.activity,
    stops: view.stops,
    todo: view.todo,
    plan: view.plan,
    tokens: view.tokens,
    judgments: [...view.judgments],
    reports: [...view.reports],
    merges: [...view.merges],
    reply: view.reply,
    stopped: view.stopped,
    workflow: [...view.workflow],
    fileEdits: [...view.fileEdits],
    pendingEdits: view.pendingEdits,
  };
  let next = view.next;
  for (const entry of events) {
    if (entry.event.seq !== next) throw new Error(`conversation ${view.conversation}: expected event ${next}, was given event ${entry.event.seq}`);
    next += 1;
    switch (entry.kind) {
      case 'Agent':
        applyAgent(draft, entry.event);
        break;
      case 'Workflow':
        applyWorkflow(draft, entry.event);
        break;
      case 'Directory':
        applyDirectory(draft, entry.event);
        break;
    }
  }
  return {
    conversation: view.conversation,
    next,
    items: draft.items,
    streaming: draft.streaming,
    activity: draft.activity,
    stops: draft.stops,
    todo: draft.todo,
    plan: draft.plan,
    nodes: [...draft.nodes.values()],
    tokens: draft.tokens,
    judgments: draft.judgments,
    reports: draft.reports,
    merges: draft.merges,
    reply: draft.reply,
    stopped: draft.stopped,
    workflow: draft.workflow,
    fileEdits: draft.fileEdits,
    pendingEdits: draft.pendingEdits,
  };
}

/** Where a child's work stands in the agent that started it: reported, and merged or not (32.3). */
export type MergeState =
  | { readonly kind: 'NotReported' }
  | { readonly kind: 'Reported'; readonly succeeded: boolean }
  | { readonly kind: 'Merging' }
  | { readonly kind: 'Merged' }
  | { readonly kind: 'MergeFailed'; readonly detail: string };

export function mergeStateOf(parent: ConversationView, child: ActorId): MergeState {
  const merges = parent.merges.filter((merge) => merge.child === child);
  const last = merges[merges.length - 1];
  if (last !== undefined) {
    if (last.status === 'Succeeded') return { kind: 'Merged' };
    if (last.status === 'Running' || last.status === 'Proposed') return { kind: 'Merging' };
    return { kind: 'MergeFailed', detail: last.output };
  }
  const report = parent.reports.find((candidate) => candidate.child === child);
  return report === undefined ? { kind: 'NotReported' } : { kind: 'Reported', succeeded: report.succeeded };
}

export function describeMergeState(state: MergeState): string {
  switch (state.kind) {
    case 'NotReported':
      return 'Pending';
    case 'Reported':
      return state.succeeded ? 'Reported' : 'Failed';
    case 'Merging':
      return 'Merging';
    case 'Merged':
      return 'Merged';
    case 'MergeFailed':
      return `Merge failed: ${state.detail}`;
  }
}

/** A view of a conversation read from sequence number `from` rather than from its start. */
export function viewFrom(conversation: ActorId, from: number): ConversationView {
  return { ...emptyView(conversation), next: from };
}

export function applyDelta(view: ConversationView, text: string): ConversationView {
  return { ...view, streaming: view.streaming + text, activity: 'Working' };
}

/** What the status line says about a followed conversation after some of its frames. */
export type FollowStatus =
  /** The frames said nothing about the status: it stays as it was. */
  | { readonly kind: 'Unchanged' }
  /** The view has caught up with the log: whatever the line said is over. */
  | { readonly kind: 'Clear' }
  | { readonly kind: 'Fault'; readonly detail: string };

/**
 * The view after the frames of one follow, in the order they came, and what
 * the status line is to say. Frames of another conversation are not this
 * view's. An event that does not continue the view is a fault in the client
 * or the server: the frames are refused whole, and the view is left as it
 * was, which is right up to `view.next`.
 */
export function foldFrames(view: ConversationView, frames: readonly client.Frame[]): Result<{ readonly view: ConversationView; readonly status: FollowStatus }, string> {
  let next = view.next;
  for (const frame of frames) {
    if (frame.conversation !== view.conversation || frame.kind !== 'Event') continue;
    if (frame.event.event.seq !== next) return err(`conversation ${view.conversation}: expected event ${next}, was given event ${frame.event.event.seq}`);
    next += 1;
  }
  let folded = view;
  let status: FollowStatus = { kind: 'Unchanged' };
  let batch: client.ConversationEvent[] = [];
  const settle = (): void => {
    folded = foldEvents(folded, batch);
    batch = [];
  };
  for (const frame of frames) {
    if (frame.conversation !== view.conversation) continue;
    switch (frame.kind) {
      case 'Event':
        batch.push(frame.event);
        break;
      case 'Delta':
        settle();
        folded = applyDelta(folded, frame.text);
        break;
      case 'CaughtUp':
        settle();
        status = { kind: 'Clear' };
        break;
      case 'Fault':
        settle();
        status = { kind: 'Fault', detail: frame.detail };
        break;
    }
  }
  settle();
  return ok({ view: folded, status });
}
