// The user's terminals as the web client folds them (design 32.5, D58): the
// log gives each terminal its name, directory, runs and whether one runs;
// reading again from an earlier place changes nothing; a gap is an error.
// The history steps as a shell's does, and an end is said in one short
// sentence, never with its output.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkspacePath } from '@fwa/core';
import type { ProcessEnd } from '@fwa/core';
import type { client } from '@fwa/codec';
import {
  EMPTY_TERMINALS,
  announceEnd,
  cannotOpen,
  commandHistory,
  describeUserRun,
  foldTerminals,
  newTerminalName,
  openTerminals,
  readTerminals,
  runningRun,
  stepHistory,
  userPrompt,
  userRunOutput,
} from '../src/pure/terminals.ts';
import type { HistoryPlace, UserTerminal } from '../src/pure/terminals.ts';

function path(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (!parsed.ok) throw new Error(`not a workspace path: ${text}`);
  return parsed.value;
}

function events(...bodies: readonly client.TerminalEventBody[]): client.TerminalEvent[] {
  return bodies.map((body, seq) => ({ seq, at: 1000 + seq, by: 'User', body }));
}

const LOG = events(
  { kind: 'Opened', terminal: 1, name: 'Terminal 1', cwd: path('/workspace') },
  { kind: 'Opened', terminal: 2, name: 'Terminal 2', cwd: path('/workspace') },
  { kind: 'Started', terminal: 1, run: 1, command: 'cd src', cwd: path('/workspace') },
  { kind: 'Ended', terminal: 1, run: 1, end: { kind: 'Exited', code: 0 }, stopped: false, stdout: '', stderr: '', cwd: path('/workspace/src'), env: [] },
  { kind: 'Started', terminal: 2, run: 2, command: 'ls', cwd: path('/workspace') },
  { kind: 'Renamed', terminal: 2, name: 'docs' },
  { kind: 'Started', terminal: 1, run: 3, command: 'cat missing', cwd: path('/workspace/src') },
  { kind: 'Ended', terminal: 1, run: 3, end: { kind: 'Exited', code: 1 }, stopped: false, stdout: 'partial', stderr: 'cat: missing: not found\n', cwd: path('/workspace/src'), env: [] },
);

function terminal(state: ReturnType<typeof foldTerminals>, number: number): UserTerminal {
  const found = state.terminals.find((one) => one.terminal === number);
  if (found === undefined) throw new Error(`no terminal ${number}`);
  return found;
}

test('32.5: the fold gives each terminal its name, its directory and its runs, and says which run is still running', () => {
  const state = foldTerminals(EMPTY_TERMINALS, LOG);
  assert.equal(state.next, LOG.length);
  assert.deepEqual(
    openTerminals(state).map((one) => [one.terminal, one.name, one.cwd]),
    [
      [1, 'Terminal 1', '/workspace/src'],
      [2, 'docs', '/workspace'],
    ],
  );
  assert.equal(runningRun(terminal(state, 1)), undefined);
  assert.equal(runningRun(terminal(state, 2))?.command, 'ls', 'a run with no end yet is running');
  assert.deepEqual(terminal(state, 1).runs.map((run) => [run.run, run.cwd, describeUserRun(run.end).text]), [
    [1, '/workspace', 'exit 0'],
    [3, '/workspace/src', 'exit 1'],
  ]);
  assert.equal(userRunOutput(terminal(state, 1).runs[1]?.end ?? { kind: 'Running' }), 'partial\ncat: missing: not found\n', 'the errors follow the output on a line of their own');
  assert.equal(userPrompt(terminal(state, 1).cwd), '/workspace/src $ ');
});

test('32.5: reading the log again from an earlier place changes nothing; a gap in it is an error; a close takes the terminal out of the tabs', () => {
  const half = foldTerminals(EMPTY_TERMINALS, LOG.slice(0, 4));
  const whole = foldTerminals(half, LOG);
  assert.deepEqual(whole, foldTerminals(EMPTY_TERMINALS, LOG));
  assert.throws(() => foldTerminals(half, LOG.slice(5)), /skips from event 4 to 5/);
  assert.throws(() => foldTerminals(EMPTY_TERMINALS, events({ kind: 'Closed', terminal: 4 })), /never opened/);
  const closed = foldTerminals(whole, [{ seq: LOG.length, at: 2000, by: 'User', body: { kind: 'Closed', terminal: 2 } }]);
  assert.deepEqual(openTerminals(closed).map((one) => one.terminal), [1]);
  assert.equal(closed.terminals.length, 2, 'a closed terminal stays in the log');
  assert.equal(newTerminalName(closed), 'Terminal 3', 'a new terminal is not named as one the session had');
});

test('32.5, D58: whether a terminal can be opened, and why not: the log not yet read, the shell refused with its reason, or too many open', () => {
  assert.match(cannotOpen(EMPTY_TERMINALS, 16) ?? '', /^Reading/);
  const refused = readTerminals(EMPTY_TERMINALS, { kind: 'Log', shell: { kind: 'Refused', reason: 'the session\'s configuration sets "userShell" to "off"' }, events: [], end: 0 });
  assert.equal(cannotOpen(refused, 16), 'Terminals are off: the session\'s configuration sets "userShell" to "off"');
  const allowed = readTerminals(EMPTY_TERMINALS, { kind: 'Log', shell: { kind: 'Allowed' }, events: LOG, end: LOG.length });
  assert.equal(cannotOpen(allowed, 16), undefined);
  assert.match(cannotOpen(allowed, 2) ?? '', /At most 2 terminals/);
});

test('32.5: Up steps back through a terminal\'s commands and Down forward to the line being typed, which is kept', () => {
  const state = foldTerminals(EMPTY_TERMINALS, [
    ...LOG,
    { seq: LOG.length, at: 3000, by: 'User', body: { kind: 'Started', terminal: 1, run: 4, command: 'cat missing', cwd: path('/workspace/src') } },
  ]);
  const history = commandHistory(terminal(state, 1));
  assert.deepEqual(history, ['cd src', 'cat missing'], 'a command repeated at once is kept once');
  let place: HistoryPlace = { at: Number.MAX_SAFE_INTEGER, draft: '' };
  const step = (key: 'Up' | 'Down', line: string): string => {
    const stepped = stepHistory(history, place, line, key);
    place = stepped.place;
    return stepped.text;
  };
  assert.equal(step('Up', 'half typed'), 'cat missing');
  assert.equal(step('Up', 'cat missing'), 'cd src');
  assert.equal(step('Up', 'cd src'), 'cd src', 'Up stops at the oldest');
  assert.equal(step('Down', 'cd src'), 'cat missing');
  assert.equal(step('Down', 'cat missing'), 'half typed', 'Down past the newest gives back the line being typed');
  assert.equal(step('Down', 'half typed'), 'half typed');
  assert.deepEqual(stepHistory([], { at: 0, draft: '' }, 'x', 'Up').text, 'x', 'with no history the line stays');
});

test('32.5: a run\'s end is described in words with a tone, and announced in one short sentence without its output', () => {
  const ended = (end: ProcessEnd, stopped = false) => ({ kind: 'Ended' as const, end, stopped, stdout: 'secret output', stderr: '' });
  assert.deepEqual(describeUserRun({ kind: 'Running' }), { text: 'running…', tone: 'neutral' });
  assert.deepEqual(describeUserRun(ended({ kind: 'Exited', code: 0 })), { text: 'exit 0', tone: 'success' });
  assert.deepEqual(describeUserRun(ended({ kind: 'Exited', code: 2 })), { text: 'exit 2', tone: 'danger' });
  assert.deepEqual(describeUserRun(ended({ kind: 'Killed', detail: 'stopped by the user' }, true)), { text: 'stopped (Ctrl+C)', tone: 'warning' });
  assert.match(describeUserRun(ended({ kind: 'LimitExceeded', limit: 'Output' })).text, /output limit; the directory and variables are as before/);
  assert.match(describeUserRun(ended({ kind: 'Killed', detail: 'the server stopped before the command ended' })).text, /^ended: the server stopped/);
  const state = foldTerminals(EMPTY_TERMINALS, LOG);
  const one = terminal(state, 1);
  const run = one.runs[1];
  assert.ok(run !== undefined);
  assert.equal(announceEnd(one, run), 'Terminal 1: cat missing: exit 1.');
  const long = { ...run, command: 'x'.repeat(200) };
  assert.ok(announceEnd(one, long).length < 100, 'a long command is cut short');
  assert.doesNotMatch(announceEnd(one, run), /partial|not found/, 'the output is not read out');
});
