// What one conversation looks like, computed from its events (design 21.4).
// The same function serves a conversation read from the start, a range read
// later, and events arriving live: the view is a fold over the log, so a
// reloaded tab shows what the tab before it showed (A3).

import { callKey, describeCommandLine, describeDecisionFailure, describeDenial, err, ok, patchPaths, utf8Decode } from '@fwa/core';
import type {
  ActorId,
  AgentError,
  AgentEvent,
  CallRef,
  DirectoryEvent,
  MailBody,
  Payload,
  Result,
  StopReason,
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
  readonly title: string;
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
  | { readonly kind: 'Notice'; readonly seq: number; readonly tone: 'Info' | 'Warning' | 'Error'; readonly text: string }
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
  readonly todo: readonly TodoItem[];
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
}

export function emptyView(conversation: ActorId): ConversationView {
  return {
    conversation,
    next: 0,
    items: [],
    streaming: '',
    activity: 'Idle',
    todo: [],
    nodes: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    judgments: [],
    reports: [],
    merges: [],
    reply: '',
    stopped: '',
    workflow: [],
  };
}

export function payloadText(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${payload.bytes.length} bytes of ${payload.mediaType}]`;
}

function plain(text: string): ToolDetail {
  return { kind: 'Plain', text };
}

export function describeInvocation(invocation: ToolInvocation): { readonly title: string; readonly detail: ToolDetail } {
  switch (invocation.kind) {
    case 'File': {
      const op = invocation.op;
      switch (op.kind) {
        case 'Read':
          return {
            title: `Read ${op.path}`,
            detail: plain(op.range.kind === 'Whole' ? '' : op.range.kind === 'Lines' ? `${op.range.count} lines from line ${op.range.from}` : `${op.range.length} bytes from byte ${op.range.offset}`),
          };
        case 'Write':
          return { title: `Write ${op.path}`, detail: { kind: 'Diff', path: op.path, lines: lineDiff('', payloadText(op.content)) } };
        case 'Edit':
          return { title: `Edit ${op.path}`, detail: { kind: 'Diff', path: op.path, lines: lineDiff(op.find, op.replace) } };
        case 'List':
          return { title: `List ${op.path}`, detail: plain(`to depth ${op.depth}`) };
        case 'Glob':
          return { title: `Find files ${op.pattern}`, detail: plain(`under ${op.base}`) };
        case 'Grep':
          return { title: `Search for ${op.pattern}`, detail: plain(`under ${op.base}${op.glob.kind === 'Matching' ? `, in files matching ${op.glob.pattern}` : ''}`) };
        case 'Stat':
          return { title: `Stat ${op.path}`, detail: plain('') };
        case 'MakeDirectory':
          return { title: `Make directory ${op.path}`, detail: plain('') };
        case 'Remove':
          return { title: `Remove ${op.path}`, detail: plain(op.recursive ? 'with everything under it' : '') };
        case 'Patch':
          return { title: `Apply a patch to ${op.files.length} file${op.files.length === 1 ? '' : 's'}`, detail: plain(op.files.flatMap(patchPaths).join('\n')) };
        case 'Move':
          return { title: `Move ${op.from} to ${op.to}`, detail: plain('') };
        case 'Snapshot':
          return { title: `Snapshot the workspace: ${op.label}`, detail: plain('') };
        case 'Rewind':
          return { title: 'Rewind the workspace', detail: plain(`to layer ${op.to}`) };
        case 'DiffChild':
          return { title: `Show what ${op.child} changed`, detail: plain('') };
        case 'MergeChild':
          return { title: `Merge what ${op.child} changed`, detail: plain('') };
      }
      break;
    }
    case 'Exec': {
      const program = invocation.program;
      switch (program.kind) {
        case 'JavaScript':
          return { title: 'Run JavaScript', detail: { kind: 'Terminal', language: 'JavaScript', source: program.code } };
        case 'Python':
          return { title: 'Run Python', detail: { kind: 'Terminal', language: 'Python', source: program.code } };
        case 'Shell':
          return { title: 'Run a shell command', detail: { kind: 'Terminal', language: 'Shell', source: program.command } };
        case 'Plugin':
          return { title: `Plugin tool ${program.tool}`, detail: plain(`${program.module}\n${program.input}`) };
        case 'Wasi':
          return { title: `Run ${program.tool}`, detail: { kind: 'Terminal', language: 'Shell', source: describeCommandLine(program.tool, program.args) } };
        case 'Index':
          return { title: `Index ${program.files.length} ${program.language} files`, detail: plain(program.files.join('\n')) };
        case 'Tests':
          return { title: `Run ${program.files.length} test files`, detail: plain(program.files.join('\n')) };
        case 'Typecheck':
          return program.target.kind === 'Files'
            ? { title: `Type check ${program.target.files.length} files`, detail: plain(program.target.files.join('\n')) }
            : { title: 'Type check a project', detail: plain(program.target.tsconfig) };
      }
      break;
    }
    case 'Fetch':
      return { title: `${invocation.method} ${invocation.url}`, detail: plain(invocation.body.kind === 'Body' ? payloadText(invocation.body.payload) : '') };
    case 'Todo':
      return { title: 'Update the todo list', detail: { kind: 'Todo', items: invocation.items } };
    case 'Spawn':
      return { title: `Delegate to a ${invocation.brief.role.role}`, detail: plain(invocation.brief.objective) };
    case 'SpawnWorkflow':
      return { title: `Start a workflow of ${invocation.workflow.nodes.length} nodes`, detail: plain(invocation.workflow.nodes.map((node) => `${node.id}: ${node.brief.objective}`).join('\n')) };
    case 'Send':
      return { title: `Message to ${invocation.to}`, detail: plain(invocation.text) };
    case 'Wait':
      return { title: 'Wait', detail: plain(invocation.target.kind === 'AnyChild' ? 'for any child' : `for ${invocation.target.children.join(', ')}`) };
    case 'Cancel':
      return { title: `Cancel ${invocation.child}`, detail: plain('') };
    case 'ListAgents':
      return { title: 'List agents', detail: plain('') };
    case 'Judge':
      return { title: `Acceptance check: ${invocation.name}`, detail: plain(invocation.criterion) };
    case 'LoadTools':
      return { title: `Search tools: ${invocation.query}`, detail: plain(invocation.tools.join('\n')) };
    case 'Opaque':
      return { title: invocation.tool, detail: plain(payloadText(invocation.args)) };
    case 'Invalid':
      return { title: `${invocation.tool} (not a valid call)`, detail: plain(`${invocation.problem}\n${payloadText(invocation.args)}`) };
  }
  throw new Error('unreachable');
}

function describeStop(reason: StopReason): string {
  switch (reason.kind) {
    case 'Completed':
      return 'Completed';
    case 'UserStopped':
      return 'Stopped by the user';
    case 'Cancelled':
      return `Cancelled by ${reason.by}`;
    case 'LimitReached':
      return `Stopped at a limit: ${reason.bound}`;
    case 'LoopDetected':
      return `Stopped in a loop: ${reason.pattern}`;
    case 'HookFailed':
      return `Stopped because the hook ${reason.hook} failed`;
    case 'Failed':
      return `Failed: ${reason.detail}`;
    case 'CoreFault':
      return `Stopped by a fault in the agent core: ${reason.detail}`;
    case 'RecoveryFailed':
      return `Could not recover: ${reason.detail}`;
  }
}

function describeError(error: AgentError): string {
  switch (error.kind) {
    case 'UnexpectedMessage':
      return `Unexpected ${error.message} while ${error.phase}: ${error.detail}`;
    case 'ModelFailed': {
      const failure = error.failure;
      switch (failure.kind) {
        case 'ProviderError':
          return `The model provider answered ${failure.status}: ${failure.detail} (repeated ${failure.retried} times)`;
        case 'ResponseUnparseable':
          return `The model's response did not parse at ${failure.path}: expected ${failure.expected}, found ${failure.found}`;
        case 'UnsupportedCapability':
          return `The model does not support ${failure.capability}`;
      }
      break;
    }
    case 'EffectFailed':
      return `Effect ${error.effect} failed: ${error.failure.kind === 'DeadlineExceeded' ? 'its deadline passed' : error.failure.detail}`;
    case 'HookFailed':
      return `The hook ${error.hook} failed: ${error.detail}`;
    case 'ReplayMismatch':
      return `A program asked for something else when replayed (call ${error.index} of ${error.execution})`;
    case 'LateAnswer':
      return `An answer to ${error.effect} arrived after it stopped being awaited`;
    case 'LateModelAnswer':
      return `A model answered ${error.effect} after it stopped being awaited; its cost is counted`;
    case 'DecisionFailed':
      return `The decision service gave no usable answer (${describeDecisionFailure(error.failure)}); ${error.then === 'Stopped' ? 'the turn stopped' : 'the agent went on without one'}`;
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
        ? `Result (${body.result.outcome.provenance.kind === 'Verified' ? `verified by ${body.result.outcome.provenance.checks.join(', ')}` : 'unverified'}): ${payloadText(body.result.outcome.output)}`
        : `Failed: ${body.result.outcome.reason}`;
    case 'Input':
      return `Input "${body.input.name}"`;
    case 'WorkflowResult':
      return `Workflow ${body.result.succeeded ? 'succeeded' : 'failed'}: ${body.result.nodes.map((node) => `${node.node} ${node.state}`).join(', ')}`;
  }
}

/** The working copy a fold changes. Nothing outside `foldEvents` sees it. */
interface Draft {
  readonly items: ChatItem[];
  readonly cards: Map<string, number>;
  readonly nodes: Map<string, WorkflowNodeRow>;
  streaming: string;
  activity: ConversationView['activity'];
  todo: readonly TodoItem[];
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  readonly judgments: Judgment[];
  readonly reports: Report[];
  readonly merges: Merge[];
  reply: string;
  stopped: string;
  readonly workflow: WorkflowEvent[];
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
  const at = draft.cards.get(key);
  const existing = at === undefined ? undefined : draft.items[at];
  if (at !== undefined && existing !== undefined && existing.kind === 'Tool') {
    draft.items[at] = { ...existing, status };
    return;
  }
  const described = describeInvocation(invocation);
  draft.cards.set(key, draft.items.length);
  draft.items.push({ kind: 'Tool', seq, key, origin: ref.kind, tool: invocation.tool, title: described.title, detail: described.detail, status, output: '', changed: [] });
}

function settle(draft: Draft, seq: number, ref: CallRef, status: ToolStatus, output: string, changed: readonly string[]): void {
  const at = draft.cards.get(callKey(ref));
  const existing = at === undefined ? undefined : draft.items[at];
  if (at === undefined || existing === undefined || existing.kind !== 'Tool') {
    // A range that starts after the call: the result is shown without its request.
    draft.items.push({ kind: 'Tool', seq, key: callKey(ref), origin: ref.kind, tool: '', title: 'A call made earlier', detail: plain(''), status, output, changed });
    return;
  }
  draft.items[at] = { ...existing, status, output, changed };
}

function applyAgent(draft: Draft, event: AgentEvent): void {
  const seq = event.seq;
  const notice = (tone: 'Info' | 'Warning' | 'Error', text: string): void => {
    draft.items.push({ kind: 'Notice', seq, tone, text });
  };
  switch (event.kind) {
    case 'user_message':
      draft.items.push({ kind: 'User', seq, text: event.text, priority: event.priority, images: event.images.length });
      draft.activity = 'Working';
      return;
    case 'model_call':
      draft.activity = 'Working';
      draft.streaming = '';
      if (event.purpose !== 'Turn') notice('Info', event.purpose === 'Summary' ? 'Summarising the conversation so far…' : `Model call: ${event.purpose}`);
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
    case 'tool_call':
      card(draft, seq, event.ref, event.invocation, 'Running');
      if (event.invocation.kind === 'Todo') draft.todo = event.invocation.items;
      if (event.invocation.kind === 'Judge') {
        draft.judgments.push({ key: callKey(event.ref), effect: event.effect, name: event.invocation.name, criterion: event.invocation.criterion, verdict: '', status: 'Running' });
      }
      if (event.invocation.kind === 'File' && event.invocation.op.kind === 'MergeChild') {
        draft.merges.push({ key: callKey(event.ref), child: event.invocation.op.child, status: 'Running', output: '' });
      }
      return;
    case 'tool_result':
      if (event.outcome.kind === 'Succeeded') {
        settle(draft, seq, event.ref, 'Succeeded', payloadText(event.outcome.content), event.outcome.changes.map((change) => change.path));
        settleSide(draft, event.ref, 'Succeeded', payloadText(event.outcome.content));
      } else {
        settle(draft, seq, event.ref, 'Failed', payloadText(event.outcome.content), []);
        settleSide(draft, event.ref, 'Failed', payloadText(event.outcome.content));
      }
      return;
    case 'tool_outcome_unknown':
      settle(draft, seq, event.ref, 'OutcomeUnknown', 'The call was interrupted; whether it took effect is not known.', []);
      settleSide(draft, event.ref, 'OutcomeUnknown', '');
      return;
    case 'policy_denied':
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
      notice(record.disposition.kind === 'Sent' ? 'Info' : 'Warning', `Network: ${record.method} https://${record.host}${record.path} → ${outcome}${record.secret.kind === 'Attached' ? ` (credential ${record.secret.id} attached by the proxy)` : ''}`);
      return;
    }
    case 'limit_reached':
      notice('Warning', `Limit reached: ${event.bound} (${event.value} of ${event.limit})`);
      return;
    case 'loop_detected':
      notice('Warning', `${event.stage === 'Warned' ? 'Possible loop' : 'Loop'}: ${event.pattern}, ${event.detail}`);
      return;
    case 'compaction':
      notice('Info', `Context compacted at ${event.contextTokens} tokens`);
      return;
    case 'epoch_start':
      notice('Info', event.reason === 'Handoff' ? 'The work was handed off to a fresh context' : event.reason === 'ModelChanged' ? `The model changed to ${event.model.provider}/${event.model.model}` : 'A new context started from the summary');
      draft.todo = event.todo;
      return;
    case 'spawn':
      draft.items.push({ kind: 'Link', seq, label: event.what === 'Agent' ? `Delegated to a ${event.role}` : 'Started a workflow', conversation: event.child, text: '' });
      return;
    case 'mail_in':
      draft.items.push({ kind: 'Link', seq, label: 'From', conversation: event.from, text: describeMail(event.body) });
      if (event.body.kind === 'TaskResult') {
        const outcome = event.body.result.outcome;
        draft.reports.push({ seq, child: event.body.result.child, succeeded: outcome.kind === 'Succeeded', text: outcome.kind === 'Succeeded' ? payloadText(outcome.output) : outcome.reason });
      }
      return;
    case 'mail_out':
      draft.items.push({ kind: 'Link', seq, label: 'To', conversation: event.to, text: describeMail(event.body) });
      return;
    case 'layer_changed':
      notice('Info', event.cause === 'Snapshot' ? 'Workspace snapshot taken' : 'Workspace rewound');
      return;
    case 'process_killed':
      notice('Warning', `A program was stopped: ${event.detail}`);
      return;
    case 'sandbox_notice':
      notice('Info', `Sandbox: ${event.text}`);
      return;
    case 'workspace_moved':
      notice(
        event.move.kind === 'ImportAbandoned' ? 'Warning' : 'Info',
        event.move.kind === 'Imported'
          ? `Imported ${event.move.files} files from ${event.move.source}`
          : event.move.kind === 'ImportAbandoned'
            ? `An import from ${event.move.source} was dropped: ${event.move.detail}`
            : `Rewound to the start of turn ${event.move.turn}`,
      );
      return;
    case 'skill_loaded':
      notice('Info', `Skill ${event.skill} loaded${event.tools.kind === 'Only' ? `; until this turn ends only these tools may be used: ${event.tools.tools.join(', ') || 'none'}` : ''}`);
      return;
    case 'stopped':
      draft.streaming = '';
      draft.activity = 'Stopped';
      draft.stopped = describeStop(event.reason);
      draft.items.push({ kind: 'Stopped', seq, completed: event.reason.kind === 'Completed', text: describeStop(event.reason) });
      return;
    case 'error':
      notice('Error', describeError(event.error));
      return;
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
      draft.items.push({ kind: 'Notice', seq, tone: 'Info', text: 'The workflow started' });
      return;
    case 'node_preparing':
      row(event.node, { state: 'Preparing' });
      return;
    case 'node_started':
      row(event.node, { state: 'Running', agent: { kind: 'Some', value: event.agent } });
      draft.items.push({ kind: 'Link', seq, label: `Node ${event.node} runs as`, conversation: event.agent, text: '' });
      return;
    case 'node_succeeded':
      row(event.node, { state: 'Succeeded', detail: `${event.provenance.kind === 'Verified' ? `verified by ${event.provenance.checks.join(', ')}` : 'unverified'}; ${event.tokens} tokens` });
      draft.items.push({ kind: 'Notice', seq, tone: 'Info', text: `Node ${event.node} succeeded: ${payloadText(event.output)}` });
      return;
    case 'node_failed':
      row(event.node, { state: event.final ? 'Failed' : 'Retrying', detail: event.reason });
      draft.items.push({ kind: 'Notice', seq, tone: event.final ? 'Error' : 'Warning', text: `Node ${event.node} failed${event.final ? '' : ' and will run again'}: ${event.reason}` });
      return;
    case 'node_skipped':
      row(event.node, { state: 'Skipped' });
      draft.items.push({ kind: 'Notice', seq, tone: 'Info', text: `Node ${event.node} was skipped` });
      return;
    case 'node_cancelled':
      row(event.node, { state: 'Cancelled' });
      draft.items.push({ kind: 'Notice', seq, tone: 'Warning', text: `Node ${event.node} was cancelled` });
      return;
    case 'workflow_finished':
      draft.activity = 'Stopped';
      draft.stopped = event.succeeded ? 'The workflow succeeded' : 'The workflow failed';
      draft.items.push({ kind: 'Stopped', seq, completed: event.succeeded, text: event.succeeded ? 'The workflow succeeded' : 'The workflow failed' });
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
  });
  const draft: Draft = {
    items: [...view.items],
    cards,
    nodes: new Map(view.nodes.map((row) => [row.node, row])),
    streaming: view.streaming,
    activity: view.activity,
    todo: view.todo,
    tokens: view.tokens,
    judgments: [...view.judgments],
    reports: [...view.reports],
    merges: [...view.merges],
    reply: view.reply,
    stopped: view.stopped,
    workflow: [...view.workflow],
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
    todo: draft.todo,
    nodes: [...draft.nodes.values()],
    tokens: draft.tokens,
    judgments: draft.judgments,
    reports: draft.reports,
    merges: draft.merges,
    reply: draft.reply,
    stopped: draft.stopped,
    workflow: draft.workflow,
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
      return 'Not reported to its parent yet';
    case 'Reported':
      return state.succeeded ? 'Reported to its parent; not merged' : 'Reported a failure to its parent; nothing to merge';
    case 'Merging':
      return 'Being merged into its parent';
    case 'Merged':
      return 'Merged into its parent';
    case 'MergeFailed':
      return `The merge into its parent failed: ${state.detail}`;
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
