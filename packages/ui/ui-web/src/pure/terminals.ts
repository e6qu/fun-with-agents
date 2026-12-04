// The user's terminals (design 32.5, D58), as the page draws them: a fold over
// the terminals' log, which holds every terminal the user opened, each
// command they ran in it and how it ended. The log is the session's, so a
// reloaded page, or another one, shows the same terminals with the same
// history.
//
// A command's output is in the log once, when it ends: the shell runs a whole
// command and then reports. Until then the run shows as running.

import type { ProcessEnd, WorkspacePath } from '@fwa/core';
import type { client } from '@fwa/codec';

export type UserRunEnd =
  | { readonly kind: 'Running' }
  | { readonly kind: 'Ended'; readonly end: ProcessEnd; readonly stopped: boolean; readonly stdout: string; readonly stderr: string };

export interface UserRun {
  readonly run: number;
  readonly command: string;
  /** The directory it started in. */
  readonly cwd: WorkspacePath;
  readonly end: UserRunEnd;
}

export interface UserTerminal {
  readonly terminal: number;
  readonly name: string;
  /** The directory its next command starts in. */
  readonly cwd: WorkspacePath;
  readonly closed: boolean;
  readonly runs: readonly UserRun[];
}

/** Whether the session lets the user run commands; `Unread` until the log is first read. */
export type ShellState = client.TerminalShell | { readonly kind: 'Unread' };

export interface TerminalsState {
  readonly shell: ShellState;
  /** The sequence number of the next event of the log to read. */
  readonly next: number;
  /** Every terminal ever opened, in the order they were opened, the closed ones too. */
  readonly terminals: readonly UserTerminal[];
}

export const EMPTY_TERMINALS: TerminalsState = { shell: { kind: 'Unread' }, next: 0, terminals: [] };

function change(state: TerminalsState, terminal: number, update: (old: UserTerminal) => UserTerminal): TerminalsState {
  if (!state.terminals.some((one) => one.terminal === terminal)) throw new Error(`the terminals' log names terminal ${terminal}, which it never opened`);
  return { ...state, terminals: state.terminals.map((one) => (one.terminal === terminal ? update(one) : one)) };
}

function apply(state: TerminalsState, body: client.TerminalEventBody): TerminalsState {
  switch (body.kind) {
    case 'Opened':
      return { ...state, terminals: [...state.terminals, { terminal: body.terminal, name: body.name, cwd: body.cwd, closed: false, runs: [] }] };
    case 'Renamed':
      return change(state, body.terminal, (old) => ({ ...old, name: body.name }));
    case 'Closed':
      return change(state, body.terminal, (old) => ({ ...old, closed: true }));
    case 'Started':
      return change(state, body.terminal, (old) => ({ ...old, runs: [...old.runs, { run: body.run, command: body.command, cwd: body.cwd, end: { kind: 'Running' } }] }));
    case 'Ended':
      return change(state, body.terminal, (old) => ({
        ...old,
        cwd: body.cwd,
        runs: old.runs.map((run) => (run.run === body.run ? { ...run, end: { kind: 'Ended', end: body.end, stopped: body.stopped, stdout: body.stdout, stderr: body.stderr } } : run)),
      }));
  }
}

/**
 * Folds events of the log into the state. Events already folded are passed
 * over, so that reading again from an earlier place is harmless; a gap in
 * the log is an error, since what is missing cannot be shown.
 */
export function foldTerminals(state: TerminalsState, events: readonly client.TerminalEvent[]): TerminalsState {
  let folded = state;
  for (const event of events) {
    if (event.seq < folded.next) continue;
    if (event.seq > folded.next) throw new Error(`the terminals' log skips from event ${folded.next} to ${event.seq}`);
    folded = { ...apply(folded, event.body), next: event.seq + 1 };
  }
  return folded;
}

/** One page of the log, as the server answered it: whether the shell is allowed, and its events. */
export function readTerminals(state: TerminalsState, answer: Extract<client.TerminalAnswer, { readonly kind: 'Log' }>): TerminalsState {
  return { ...foldTerminals(state, answer.events), shell: answer.shell };
}

/** The terminals that are open, in the order they were opened. */
export function openTerminals(state: TerminalsState): readonly UserTerminal[] {
  return state.terminals.filter((terminal) => !terminal.closed);
}

/** The run a terminal is running, if any. */
export function runningRun(terminal: UserTerminal): UserRun | undefined {
  return terminal.runs.find((run) => run.end.kind === 'Running');
}

/** The commands typed into a terminal, oldest first, with a command repeated at once kept once, as shells do. */
export function commandHistory(terminal: UserTerminal): readonly string[] {
  const history: string[] = [];
  for (const run of terminal.runs) if (history[history.length - 1] !== run.command) history.push(run.command);
  return history;
}

/** A place in a terminal's history: `at` equal to the history's length is the line being typed, kept as `draft`. */
export interface HistoryPlace {
  readonly at: number;
  readonly draft: string;
}

/**
 * Up steps back through the history and Down forward, to the line that was
 * being typed. The answer is the new place and the text the prompt shows.
 */
export function stepHistory(history: readonly string[], place: HistoryPlace, line: string, key: 'Up' | 'Down'): { readonly place: HistoryPlace; readonly text: string } {
  const draft = place.at >= history.length ? line : place.draft;
  const at = key === 'Up' ? Math.max(0, Math.min(place.at, history.length) - 1) : Math.min(history.length, place.at + 1);
  if (history.length === 0) return { place: { at: 0, draft }, text: line };
  return { place: { at, draft }, text: at === history.length ? draft : (history[at] ?? draft) };
}

export type UserRunTone = 'success' | 'danger' | 'warning' | 'neutral';

/** The line a terminal shows under a run, and its tone. */
export function describeUserRun(end: UserRunEnd): { readonly text: string; readonly tone: UserRunTone } {
  if (end.kind === 'Running') return { text: 'running', tone: 'neutral' };
  if (end.stopped) return { text: 'stopped', tone: 'warning' };
  switch (end.end.kind) {
    case 'Exited':
      return end.end.code === 0 ? { text: 'exit 0', tone: 'success' } : { text: `exit ${end.end.code}`, tone: 'danger' };
    case 'LimitExceeded':
      return { text: `limit: ${limitName(end.end.limit)}`, tone: 'warning' };
    case 'Killed':
      return { text: `ended: ${end.end.detail}`, tone: 'warning' };
  }
}

function limitName(limit: Extract<ProcessEnd, { readonly kind: 'LimitExceeded' }>['limit']): string {
  switch (limit) {
    case 'Time':
      return 'time';
    case 'Memory':
      return 'memory';
    case 'Output':
      return 'output';
    case 'HostCalls':
      return 'tool call';
  }
}

/** What a run wrote: its output, then its errors. */
export function userRunOutput(end: UserRunEnd): string {
  if (end.kind === 'Running') return '';
  if (end.stderr === '') return end.stdout;
  if (end.stdout === '' || end.stdout.endsWith('\n')) return `${end.stdout}${end.stderr}`;
  return `${end.stdout}\n${end.stderr}`;
}

/** The prompt shown before a command: the tree it runs in and the directory, "main /workspace $". */
export function userPrompt(cwd: WorkspacePath, tree: string): string {
  return `${tree} ${cwd} $`;
}

/** The most of a command an announcement reads out. */
const ANNOUNCED_COMMAND = 60;

/** The short sentence said when a command ends: "sh 1: npm test, exit 0". Never its output. */
export function announceEnd(terminal: UserTerminal, run: UserRun): string {
  const command = run.command.length > ANNOUNCED_COMMAND ? `${run.command.slice(0, ANNOUNCED_COMMAND)}…` : run.command;
  return `${terminal.name}: ${command}, ${describeUserRun(run.end).text}`;
}

/** The name a new shell is given: the first "sh N" no shell of the session has had. */
export function newTerminalName(state: TerminalsState): string {
  const taken = new Set(state.terminals.map((terminal) => terminal.name));
  let number = state.terminals.length + 1;
  while (taken.has(`sh ${number}`)) number += 1;
  return `sh ${number}`;
}

/** Why the user cannot open a shell now, or nothing when they can. */
export function cannotOpen(state: TerminalsState, maxOpen: number): string | undefined {
  switch (state.shell.kind) {
    case 'Unread':
      return 'Loading…';
    case 'Refused':
      return `Shells off: ${state.shell.reason}`;
    case 'Allowed':
      return openTerminals(state).length >= maxOpen ? `Max ${maxOpen} shells` : undefined;
  }
}

// --- lines typed while a command runs (DESIGN 32.5): queued, not refused ------------------------------

/**
 * What to do with the lines waiting for a shell: run the first now, or wait.
 * A shell runs one command at a time; a line entered while one runs, or while
 * one is being started, waits in `queue` and runs when the shell is free.
 */
export type ShellStep = { readonly kind: 'Run'; readonly command: string; readonly queue: readonly string[] } | { readonly kind: 'Wait'; readonly queue: readonly string[] };

/** The shell is busy while a command runs in it or a start was asked for and is not in the log yet. */
function busy(terminal: UserTerminal, starting: boolean): boolean {
  return starting || runningRun(terminal) !== undefined;
}

/** A line entered: it runs now if the shell is free and nothing waits before it; else it joins the queue. Blank lines are dropped. */
export function enterLine(terminal: UserTerminal, queue: readonly string[], line: string, starting: boolean): ShellStep {
  if (line.trim() === '') return { kind: 'Wait', queue };
  const waiting = [...queue, line];
  return busy(terminal, starting) ? { kind: 'Wait', queue: waiting } : nextLine(terminal, waiting, starting);
}

/** The shell may be free: the first waiting line runs, if there is one and nothing runs. */
export function nextLine(terminal: UserTerminal, queue: readonly string[], starting: boolean): ShellStep {
  const [first, ...rest] = queue;
  if (first === undefined || busy(terminal, starting)) return { kind: 'Wait', queue };
  return { kind: 'Run', command: first, queue: rest };
}

/** A line of a shell's history as drawn, in the design system's terms. */
export type ShellRow =
  | { readonly kind: 'command'; readonly prompt: string; readonly command: string }
  | { readonly kind: 'output'; readonly text: string }
  | { readonly kind: 'end'; readonly text: string; readonly tone: 'ok' | 'fail' | 'warn' | 'run' }
  | { readonly kind: 'queued'; readonly command: string };

const ROW_TONES: { readonly [tone in UserRunTone]: 'ok' | 'fail' | 'warn' | 'run' } = { success: 'ok', danger: 'fail', warning: 'warn', neutral: 'run' };

/** A shell's history: each command, its output and how it ended; then the lines waiting, as "queued: cmd". */
export function shellRows(terminal: UserTerminal, queue: readonly string[], tree: string): readonly ShellRow[] {
  const rows: ShellRow[] = [];
  for (const run of terminal.runs) {
    rows.push({ kind: 'command', prompt: userPrompt(run.cwd, tree), command: run.command });
    const output = userRunOutput(run.end);
    if (output !== '') rows.push({ kind: 'output', text: output.endsWith('\n') ? output.slice(0, -1) : output });
    const said = describeUserRun(run.end);
    rows.push({ kind: 'end', text: said.text, tone: ROW_TONES[said.tone] });
  }
  for (const command of queue) rows.push({ kind: 'queued', command });
  return rows;
}
