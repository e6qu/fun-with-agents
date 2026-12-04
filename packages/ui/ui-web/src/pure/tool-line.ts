// A tool call as one line on the chat's rail (DESIGN 32.4): the verb, the
// object, how it ended, and what it links to (its run, its diff, the agent it
// started). The words come from the card; this decides the rest.

import { describeRunEnd } from './terminal.ts';
import type { ToolCard } from './view.ts';

export type ToolLineTone = 'ok' | 'fail' | 'run' | 'muted';

export interface ToolLineFacts {
  readonly verb: string;
  readonly object: string;
  /** How it ended: ✓ with no text, "exit 1", "denied", "interrupted"; a dot while it runs. */
  readonly result: { readonly tone: ToolLineTone; readonly text: string };
  /** The call ran a program, so it has a run in the panel. */
  readonly run: boolean;
  /** Lines added and removed, for a call that changed a file. */
  readonly diff: { readonly path: string; readonly added: number; readonly removed: number } | undefined;
  /** The agent or workflow the call started; empty when none. */
  readonly agent: string;
  /** Shown only in the verbose density: plan updates. */
  readonly verboseOnly: boolean;
}

function resultOf(card: ToolCard): ToolLineFacts['result'] {
  switch (card.status) {
    case 'Proposed':
    case 'Running':
      return { tone: 'run', text: '' };
    case 'Succeeded':
      return { tone: 'ok', text: '' };
    case 'Failed':
      return { tone: 'fail', text: card.detail.kind === 'Terminal' ? describeRunEnd({ kind: 'Failed' }, card.output) : 'failed' };
    case 'Denied':
      return { tone: 'fail', text: 'denied' };
    case 'OutcomeUnknown':
      return { tone: 'muted', text: 'interrupted' };
  }
}

export function toolLineFacts(card: ToolCard): ToolLineFacts {
  const detail = card.detail;
  let diff: ToolLineFacts['diff'];
  if (detail.kind === 'Diff') {
    let added = 0;
    let removed = 0;
    for (const line of detail.lines) {
      if (line.kind === 'Added') added += 1;
      if (line.kind === 'Removed') removed += 1;
    }
    diff = { path: detail.path, added, removed };
  }
  const verb = card.verb === '' ? card.title : card.verb;
  const object = card.verb === '' ? '' : card.title.startsWith(card.verb) ? card.title.slice(card.verb.length).trim() : card.subject;
  return { verb, object, result: resultOf(card), run: detail.kind === 'Terminal', diff, agent: card.agent, verboseOnly: detail.kind === 'Todo' };
}

/** The last lines of a call's output, for the verbose peek under a running shell line and the expanded tail. */
export function outputTail(output: string, lines: number): string {
  const all = output.replace(/\n+$/, '').split('\n');
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}
