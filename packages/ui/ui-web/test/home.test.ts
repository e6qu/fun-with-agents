// The sessions view as data (design 32.6): how the side bar groups the home's
// sessions and workspaces, and the line under each session's name.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { client, parseJson } from '@fwa/codec';
import { formatAgo, freshSessionName, homeGroups, sessionMeta } from '../src/pure/index.ts';

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

function session(name: string, at: number | undefined, more: Partial<client.HomeSession> = {}): client.HomeSession {
  return { name, open: 'Closed', atRest: true, lastAt: at === undefined ? { kind: 'None' } : { kind: 'Some', value: at }, title: '', workspace: { kind: 'None' }, pinned: false, ...more };
}

test('32.6: the home is listed once each: pinned workspaces and sessions first, then the workspaces with their sessions, then the rest, most recent first', () => {
  const home: client.Home = {
    sessions: [
      session('old', NOW - 3_600_000),
      session('new', NOW - 60_000),
      session('pinned', NOW - 7_200_000, { pinned: true, workspace: { kind: 'Some', value: 'shared' } }),
      session('in-shared', NOW - 1_000, { workspace: { kind: 'Some', value: 'shared' } }),
      session('in-pinned-place', NOW - 5_000, { workspace: { kind: 'Some', value: 'kept' } }),
      session('in-unknown', NOW - 2_000, { workspace: { kind: 'Some', value: 'gone' } }),
      session('empty', undefined),
    ],
    workspaces: { kind: 'Offered', workspaces: [{ name: 'shared', running: true, pinned: false }, { name: 'kept', running: false, pinned: true }] },
  };
  const groups = homeGroups(home);
  assert.deepEqual(groups.pinnedWorkspaces.map((group) => [group.workspace.name, group.sessions.map((entry) => entry.name)]), [['kept', ['in-pinned-place']]]);
  assert.deepEqual(groups.pinnedSessions.map((entry) => entry.name), ['pinned']);
  // A pinned session is listed under Pinned, not again in its workspace.
  assert.deepEqual(groups.workspaces.map((group) => [group.workspace.name, group.sessions.map((entry) => entry.name)]), [['shared', ['in-shared']]]);
  // A session of a workspace this server does not list is with the others, so it is not lost.
  assert.deepEqual(groups.sessions.map((entry) => entry.name), ['in-unknown', 'new', 'old', 'empty']);
});

test('32.6: a session is said by how long ago it was at work, whether it stopped mid-turn, and whether another process has it open', () => {
  assert.equal(formatAgo(NOW - 10_000, NOW), 'now');
  assert.equal(formatAgo(NOW - 5 * 60_000, NOW), '5 min');
  assert.equal(formatAgo(NOW - 3 * 3_600_000, NOW), '3 h');
  assert.equal(formatAgo(NOW - 2 * 86_400_000, NOW), '2 d');
  assert.equal(formatAgo(Date.UTC(2026, 10, 1), NOW), '2026-11-01');
  for (const at of [0, Date.UTC(2000, 1, 29), Date.UTC(1999, 11, 31, 23, 59), Date.UTC(2100, 2, 1), Date.UTC(2024, 0, 1)]) assert.equal(formatAgo(at, at + 30 * 86_400_000), new Date(at).toISOString().slice(0, 10));
  assert.equal(sessionMeta(session('a', undefined), NOW), 'empty');
  assert.equal(sessionMeta(session('a', NOW - 120_000, { atRest: false, open: 'Elsewhere' }), NOW), '2 min · mid-turn · open elsewhere');
  assert.equal(sessionMeta(session('a', NOW, { open: 'Here' }), NOW), 'now');
});

test('32.6: the home\'s requests and answers read back as they were written, and a name that could leave the directory is refused', () => {
  const requests: client.HomeRequest[] = [
    { kind: 'NewSession', name: 'a', workspace: { kind: 'Some', value: 'w' } },
    { kind: 'NewWorkspace', name: 'w' },
    { kind: 'Pin', target: { kind: 'Workspace', name: 'w' }, pinned: true },
  ];
  for (const request of requests) assert.deepEqual(parseJson(client.homeRequest, client.homeRequest.encode(request)), { ok: true, value: request });
  const answer: client.HomeAnswer = { kind: 'Done', home: { sessions: [session('a', NOW, { title: 'Hi', open: 'Here' })], workspaces: { kind: 'NotOffered', reason: 'none' } } };
  assert.deepEqual(parseJson(client.homeAnswer, client.homeAnswer.encode(answer)), { ok: true, value: answer });
  for (const name of ['ok', 'A-1_b', '9']) assert.equal(client.homeNameProblem('session', name).kind, 'None', name);
  for (const name of ['', '../x', '.hidden', 'a/b', 'a.b', '-a', 'x'.repeat(65)]) assert.equal(client.homeNameProblem('workspace', name).kind, 'Some', name);
});

test('32.6: a new session is named for the person: chat- and one more than the highest such number, whatever else is named', () => {
  const home = (names: readonly string[]): client.Home => ({ sessions: names.map((name) => session(name, undefined)), workspaces: { kind: 'NotOffered', reason: 'none here' } });
  assert.equal(freshSessionName(home([])), 'chat-1');
  assert.equal(freshSessionName(home(['main', 'chat-1', 'chat-3'])), 'chat-4');
  // Names that only look like one are not counted.
  assert.equal(freshSessionName(home(['chat-0', 'chat-07', 'chat-x', 'mychat-9', 'chat-2-old'])), 'chat-1');
  assert.ok(client.homeNameProblem('session', freshSessionName(home(['chat-999999999']))).kind === 'None', 'the name is one a session may have');
});
