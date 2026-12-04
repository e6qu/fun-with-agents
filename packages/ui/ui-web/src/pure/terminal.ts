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

/** How a run ended, in a word or two and a number: "running", "exit 0", "exit 1", "limit: time", "denied". */
export function describeRunEnd(end: RunEnd, output = ''): string {
  switch (end.kind) {
    case 'Running':
      return 'running';
    case 'Succeeded':
      return 'exit 0';
    case 'Failed': {
      // The first line of the output says how a run that did not exit with 0 ended.
      const first = output.split('\n', 1)[0] ?? '';
      const code = /^exit code (-?\d+)/.exec(first);
      if (code !== null) return `exit ${code[1] ?? ''}`;
      const limit = /^the process was ended: it exceeded its (\S+) limit/.exec(first);
      if (limit !== null) return `limit: ${limit[1] ?? ''}`;
      if (first.startsWith('the process was killed')) return 'killed';
      return 'failed';
    }
    case 'Denied':
      return 'denied';
    case 'OutcomeUnknown':
      return 'interrupted';
  }
}

/** The first line of a run's output when it says how the run ended rather than what it wrote. */
const END_LINE = /^(?:exit code -?\d+|the process was ended: |the process was killed)/;

/**
 * A run's output as the terminal shows it: what it wrote, and what it wrote
 * to its error stream apart. The words the runtime puts round them for the
 * model ("exit code 1", "stdout:", "stderr:", "(no output)") are left out,
 * since the header says how the run ended. Output in any other form is kept
 * whole.
 */
export function splitRunOutput(output: string): { readonly out: string; readonly err: string } {
  const lines = output.split('\n');
  const rest = END_LINE.test(lines[0] ?? '') ? lines.slice(1).join('\n') : output;
  if (rest === '(no output)' || rest === '') return { out: '', err: '' };
  if (!/^(?:stdout:\n|stderr:\n|returned: )/.test(rest)) return { out: rest, err: '' };
  let out = rest;
  let err = '';
  const errAt = out.startsWith('stderr:\n') ? 0 : out.lastIndexOf('\nstderr:\n');
  if (errAt === 0) {
    err = out.slice('stderr:\n'.length);
    out = '';
  } else if (errAt > 0) {
    err = out.slice(errAt + '\nstderr:\n'.length);
    out = out.slice(0, errAt);
  }
  if (out.startsWith('stdout:\n')) out = out.slice('stdout:\n'.length);
  else {
    const at = out.indexOf('\nstdout:\n');
    if (at >= 0) out = `${out.slice(0, at)}\n${out.slice(at + '\nstdout:\n'.length)}`;
  }
  return { out, err };
}

// --- runs grouped by command (DESIGN 32.5): one Runs tab per command line --------------------------

/** The longest a Runs tab's label is. */
const LABEL_LENGTH = 24;

/** A runner a command starts with, which its tab leaves out: `npx vitest` is "vitest". */
const RUNNERS = /^(?:npx|pnpm exec|pnpm run|pnpm|npm run|npm exec|yarn run|yarn|bunx|uv run)\s+/;

function firstLine(source: string): string {
  return (source.trim().split('\n', 1)[0] ?? '').trim();
}

/** A run's command line as a tab names it: its first line, without the runner or a bare `--`, at most 24 characters. */
export function runLabel(run: Pick<TerminalRun, 'language' | 'source'>): string {
  const first = firstLine(run.source);
  const line = run.language === 'Shell' ? first.replace(RUNNERS, '').replace(/(^|\s)--(?=\s|$)/g, '$1').replace(/\s+/g, ' ').trim() : `${run.language === 'JavaScript' ? 'js' : 'python'}: ${first}`;
  return line.length > LABEL_LENGTH ? `${line.slice(0, LABEL_LENGTH - 1).trimEnd()}…` : line;
}

/** Every run of one command line, oldest first. */
export interface RunGroup {
  /** The group's key: the language and the whole command. */
  readonly key: string;
  /** The command as the header shows it: its first line. */
  readonly command: string;
  readonly label: string;
  readonly runs: readonly TerminalRun[];
}

/** The runs grouped by command line, the group first run most recently first (a JetBrains run configuration). */
export function groupRuns(runs: readonly TerminalRun[]): readonly RunGroup[] {
  const groups = new Map<string, { readonly command: string; readonly label: string; readonly runs: TerminalRun[] }>();
  for (const run of runs) {
    const key = `${run.language}\u0000${run.source.trim()}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { command: run.language === 'Shell' ? firstLine(run.source) : runLabel(run), label: runLabel(run), runs: [run] });
    else group.runs.push(run);
  }
  return [...groups.entries()].map(([key, group]) => ({ key, ...group })).reverse();
}

/** The group a call's run is in, and its place there: for ↗ from a tool line to its run. */
export function runOfCall(groups: readonly RunGroup[], call: string): { readonly group: RunGroup; readonly index: number } | undefined {
  for (const group of groups) {
    const index = group.runs.findIndex((run) => run.key === call);
    if (index >= 0) return { group, index };
  }
  return undefined;
}
