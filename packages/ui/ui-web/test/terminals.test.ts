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
  enterLine,
  nextLine,
  shellRows,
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
  { kind: 'Opened', terminal: 1, name: 'sh 1', cwd: path('/workspace') },
  { kind: 'Opened', terminal: 2, name: 'sh 2', cwd: path('/workspace') },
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
      [1, 'sh 1', '/workspace/src'],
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
  assert.equal(userPrompt(terminal(state, 1).cwd, 'main'), 'main /workspace/src $');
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
  assert.equal(newTerminalName(closed), 'sh 3', 'a new shell is not named as one the session had');
});

test('32.5, D58: whether a terminal can be opened, and why not: the log not yet read, the shell refused with its reason, or too many open', () => {
  assert.equal(cannotOpen(EMPTY_TERMINALS, 16), 'Loading…');
  const refused = readTerminals(EMPTY_TERMINALS, { kind: 'Log', shell: { kind: 'Refused', reason: 'the session\'s configuration sets "userShell" to "off"' }, events: [], end: 0 });
  assert.equal(cannotOpen(refused, 16), 'Shells off: the session\'s configuration sets "userShell" to "off"');
  const allowed = readTerminals(EMPTY_TERMINALS, { kind: 'Log', shell: { kind: 'Allowed' }, events: LOG, end: LOG.length });
  assert.equal(cannotOpen(allowed, 16), undefined);
  assert.equal(cannotOpen(allowed, 2), 'Max 2 shells');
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
  assert.deepEqual(describeUserRun({ kind: 'Running' }), { text: 'running', tone: 'neutral' });
  assert.deepEqual(describeUserRun(ended({ kind: 'Exited', code: 0 })), { text: 'exit 0', tone: 'success' });
  assert.deepEqual(describeUserRun(ended({ kind: 'Exited', code: 2 })), { text: 'exit 2', tone: 'danger' });
  assert.deepEqual(describeUserRun(ended({ kind: 'Killed', detail: 'stopped by the user' }, true)), { text: 'stopped', tone: 'warning' });
  assert.equal(describeUserRun(ended({ kind: 'LimitExceeded', limit: 'Output' })).text, 'limit: output');
  assert.match(describeUserRun(ended({ kind: 'Killed', detail: 'the server stopped before the command ended' })).text, /^ended: the server stopped/);
  const state = foldTerminals(EMPTY_TERMINALS, LOG);
  const one = terminal(state, 1);
  const run = one.runs[1];
  assert.ok(run !== undefined);
  assert.equal(announceEnd(one, run), 'sh 1: cat missing, exit 1');
  const long = { ...run, command: 'x'.repeat(200) };
  assert.ok(announceEnd(one, long).length < 100, 'a long command is cut short');
  assert.doesNotMatch(announceEnd(one, run), /partial|not found/, 'the output is not read out');
});

test('32.5: a line typed while a command runs waits in the queue, shows as queued, and runs when the shell is free', () => {
  const state = foldTerminals(EMPTY_TERMINALS, LOG);
  const busy = terminal(state, 2);
  const free = terminal(state, 1);
  assert.deepEqual(enterLine(free, [], 'ls', false), { kind: 'Run', command: 'ls', queue: [] }, 'a free shell runs the line at once');
  assert.deepEqual(enterLine(free, [], '  ', false), { kind: 'Wait', queue: [] }, 'a blank line is dropped');
  assert.deepEqual(enterLine(free, [], 'ls', true), { kind: 'Wait', queue: ['ls'] }, 'a start not yet in the log keeps the shell busy');
  const first = enterLine(busy, [], 'npm test', false);
  assert.deepEqual(first, { kind: 'Wait', queue: ['npm test'] });
  const second = enterLine(busy, first.queue, 'git status', false);
  assert.deepEqual(second.queue, ['npm test', 'git status'], 'lines wait in the order typed');
  assert.deepEqual(nextLine(busy, second.queue, false), { kind: 'Wait', queue: ['npm test', 'git status'] }, 'nothing runs while one runs');
  assert.deepEqual(nextLine(free, second.queue, false), { kind: 'Run', command: 'npm test', queue: ['git status'] });
  assert.deepEqual(nextLine(free, [], false), { kind: 'Wait', queue: [] });
  const rows = shellRows(free, ['git status'], 'main');
  assert.deepEqual(rows, [
    { kind: 'command', prompt: 'main /workspace $', command: 'cd src' },
    { kind: 'end', text: 'exit 0', tone: 'ok' },
    { kind: 'command', prompt: 'main /workspace/src $', command: 'cat missing' },
    { kind: 'output', text: 'partial\ncat: missing: not found' },
    { kind: 'end', text: 'exit 1', tone: 'fail' },
    { kind: 'queued', command: 'git status' },
  ]);
  assert.deepEqual(shellRows(busy, [], 'main').at(-1), { kind: 'end', text: 'running', tone: 'run' });
});
