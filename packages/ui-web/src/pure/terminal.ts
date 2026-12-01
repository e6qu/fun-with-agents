// The terminal view of a conversation (design 5.1 `ui-web`): its program runs,
// in order, as a terminal shows them: what was run, what it wrote, and how it
// ended. A fold over the same events as the conversation, so a reloaded tab
// shows the same terminal (A3).
//
// A run's output is in the log once, when the run ends: the realm reports
// output with the exit, not as it is written. Until then a run shows as
// running. The log records whether a run exited with 0; any other ending is
// stated in the first line of its output, which is shown as it was recorded.

import type { ChatItem, ConversationView, ToolCard } from './view.ts';

export type RunEnd =
  | { readonly kind: 'Running' }
  /** Exited with 0. */
  | { readonly kind: 'Succeeded' }
  /** Exited with another code, or was stopped at a limit or killed: the output says which. */
  | { readonly kind: 'Failed' }
  | { readonly kind: 'Denied' }
  /** The agent was interrupted while it ran; whether it took effect is not known. */
  | { readonly kind: 'OutcomeUnknown' };

export interface TerminalRun {
  /** The sequence number of the event that first showed the run. */
  readonly seq: number;
  readonly key: string;
  readonly language: 'JavaScript' | 'Python' | 'Shell';
  readonly source: string;
  /** Who asked for it: the model, or a program the model wrote (code mode). */
  readonly origin: ToolCard['origin'];
  readonly output: string;
  readonly end: RunEnd;
}

function endOf(card: ToolCard): RunEnd {
  switch (card.status) {
    case 'Proposed':
    case 'Running':
      return { kind: 'Running' };
    case 'Succeeded':
      return { kind: 'Succeeded' };
    case 'Failed':
      return { kind: 'Failed' };
    case 'Denied':
      return { kind: 'Denied' };
    case 'OutcomeUnknown':
      return { kind: 'OutcomeUnknown' };
  }
}

function runOf(item: ChatItem): readonly TerminalRun[] {
  if (item.kind !== 'Tool' || item.detail.kind !== 'Terminal') return [];
  return [{ seq: item.seq, key: item.key, language: item.detail.language, source: item.detail.source, origin: item.origin, output: item.output, end: endOf(item) }];
}

/** Every program run of the conversation, in the order the runs were asked for. */
export function terminalRuns(view: ConversationView): readonly TerminalRun[] {
  return view.items.flatMap(runOf);
}

/** The line a terminal shows under a run. */
export function describeRunEnd(end: RunEnd): string {
  switch (end.kind) {
    case 'Running':
      return 'running…';
    case 'Succeeded':
      return 'exit 0';
    case 'Failed':
      return 'failed';
    case 'Denied':
      return 'not run: denied by policy';
    case 'OutcomeUnknown':
      return 'interrupted: whether it took effect is not known';
  }
}
