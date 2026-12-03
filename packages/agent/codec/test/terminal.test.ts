// The user's terminals in the client protocol (design 32.5, D58): every
// request, answer and log event goes through its codec and back unchanged,
// and the codecs refuse what the protocol does not have: an event that is not
// the user's, a kind it does not know, a field missing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkspacePath } from '@fwa/core';
import { client, parseJson } from '../src/index.ts';
import type { Codec } from '../src/index.ts';

function path(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (!parsed.ok) throw new Error(`not a workspace path: ${text}`);
  return parsed.value;
}

function roundTrip<T>(codec: Codec<T>, value: T): void {
  const parsed = parseJson(codec, codec.encode(value));
  assert.ok(parsed.ok, parsed.ok ? '' : `${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
  assert.deepEqual(parsed.value, value);
}

const EVENTS: readonly client.TerminalEventBody[] = [
  { kind: 'Opened', terminal: 1, name: 'Terminal 1', cwd: path('/workspace') },
  { kind: 'Renamed', terminal: 1, name: 'build' },
  { kind: 'Started', terminal: 1, run: 1, command: 'cd src && export MODE=fast', cwd: path('/workspace') },
  { kind: 'Ended', terminal: 1, run: 1, end: { kind: 'Exited', code: 0 }, stopped: false, stdout: '', stderr: '', cwd: path('/workspace/src'), env: [{ name: 'MODE', value: 'fast' }] },
  { kind: 'Started', terminal: 1, run: 2, command: 'seq 1 1000000', cwd: path('/workspace/src') },
  { kind: 'Ended', terminal: 1, run: 2, end: { kind: 'LimitExceeded', limit: 'Output' }, stopped: false, stdout: '1\n2\n', stderr: 'cut\n', cwd: path('/workspace/src'), env: [{ name: 'MODE', value: 'fast' }] },
  { kind: 'Ended', terminal: 1, run: 3, end: { kind: 'Killed', detail: 'stopped by the user' }, stopped: true, stdout: 'é�', stderr: '', cwd: path('/workspace/src'), env: [] },
  { kind: 'Closed', terminal: 1 },
];

test('32.5: every event of the terminals\' log goes through its codec and back unchanged', () => {
  for (const [seq, body] of EVENTS.entries()) roundTrip<client.TerminalEvent>(client.terminalEvent, { seq, at: 1_700_000_000_000 + seq, by: 'User', body });
});

test('32.5: every terminal request and answer goes through its codec and back, and inside the Terminal call and answer of the channel', () => {
  const requests: readonly client.TerminalRequest[] = [
    { kind: 'Log', from: 0, limit: client.MAX_TERMINAL_PAGE },
    { kind: 'Open', name: 'Terminal 1' },
    { kind: 'Rename', terminal: 1, name: 'docs' },
    { kind: 'Close', terminal: 1 },
    { kind: 'Run', terminal: 2, command: 'ls -la' },
    { kind: 'Wait', terminal: 2, run: 7 },
    { kind: 'Stop', terminal: 2 },
  ];
  for (const request of requests) {
    roundTrip(client.terminalRequest, request);
    roundTrip(client.channelCall, { kind: 'Terminal', id: 9, request });
  }
  const answers: readonly client.TerminalAnswer[] = [
    { kind: 'Log', shell: { kind: 'Allowed' }, events: [{ seq: 0, at: 1, by: 'User', body: EVENTS[0] ?? { kind: 'Closed', terminal: 1 } }], end: 1 },
    { kind: 'Log', shell: { kind: 'Refused', reason: 'the session\'s configuration sets "userShell" to "off"' }, events: [], end: 0 },
    { kind: 'Opened', terminal: 3 },
    { kind: 'Started', run: 4 },
    { kind: 'Ended', run: 4 },
    { kind: 'Done' },
    { kind: 'Stopping' },
  ];
  for (const answer of answers) {
    roundTrip(client.terminalAnswer, answer);
    roundTrip(client.channelAnswer, { kind: 'Terminal', answer });
  }
});

test('32.5, D58: the codecs refuse an event that is not the user\'s, a kind the protocol does not have, and a request with a field missing', () => {
  const agents = '{"seq":0,"at":1,"by":"Agent","body":{"kind":"Closed","terminal":1}}';
  assert.equal(parseJson(client.terminalEvent, agents).ok, false, 'nothing but the user writes the terminals\' log');
  assert.equal(parseJson(client.terminalRequest, '{"kind":"Type","terminal":1,"text":"ls"}').ok, false);
  assert.equal(parseJson(client.terminalRequest, '{"kind":"Run","terminal":1}').ok, false);
  assert.equal(parseJson(client.terminalRequest, '{"kind":"Run","terminal":1.5,"command":"ls"}').ok, false);
  assert.equal(parseJson(client.terminalAnswer, '{"kind":"Log","shell":{"kind":"Maybe"},"events":[],"end":0}').ok, false);
});
