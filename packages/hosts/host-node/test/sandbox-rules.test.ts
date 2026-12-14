// What a named sandbox decides by rule (section 28): whose program runs next,
// which names and settings it takes, and what its sessions are told.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import process from 'node:process';
import { sandboxPaths } from '../src/sandbox/sandbox-paths.ts';
import { none, some } from '@fwa/core';
import { joinedNotice, rewoundByOther, rewoundBySelf, sandboxNameProblem, settingsDifferences } from '../src/sandbox/pure/sandbox-rules.ts';
import { nextTurn } from '../src/sandbox/pure/turns.ts';
import type { Waiting } from '../src/sandbox/pure/turns.ts';

test('28: sandbox socket paths fit the host limit in UTF-8 bytes, including the directory', () => {
  const limit = process.platform === 'darwin' ? 103 : 107;
  const root = '/é' + 'x'.repeat(limit - 3 - '/a/socket'.length);
  assert.equal(sandboxPaths(root, 'a').socket, `${root}/a/socket`);
  assert.throws(() => sandboxPaths(root, 'ab'), new RegExp(`${limit + 1} bytes long, and the platform allows ${limit}`));
});

function order(waiting: readonly Waiting<string>[], ring: readonly string[]): string[] {
  const served: string[] = [];
  let left = waiting;
  let last: ReturnType<typeof some<string>> | typeof none = none;
  for (;;) {
    const turn = nextTurn(left, ring, last);
    if (turn.kind === 'None') return served;
    served.push(turn.value.chosen.item);
    last = some(turn.value.chosen.member);
    left = turn.value.rest;
  }
}

test('programs of several sessions run in turn, one session after another, each session\'s in the order it asked (section 28, 7)', () => {
  const waiting = [
    { member: 's1', item: 'a1' },
    { member: 's1', item: 'a2' },
    { member: 's1', item: 'a3' },
    { member: 's2', item: 'b1' },
    { member: 's3', item: 'c1' },
    { member: 's2', item: 'b2' },
  ];
  assert.deepEqual(order(waiting, ['s1', 's2', 's3']), ['a1', 'b1', 'c1', 'a2', 'b2', 'a3']);
  // After s2 ran last, s3 is next, then round to s1.
  const turn = nextTurn(waiting, ['s1', 's2', 's3'], some('s2'));
  assert.ok(turn.kind === 'Some');
  assert.equal(turn.value.chosen.item, 'c1');
  // A program of a session the ring does not name yet is not left waiting.
  assert.deepEqual(order([{ member: 's9', item: 'z' }, { member: 's1', item: 'a' }], ['s1']), ['z', 'a']);
  assert.equal(nextTurn([], ['s1'], none).kind, 'None');
});

test('a sandbox name is one directory name, and a session joins only a sandbox with its own realm settings (section 28)', () => {
  assert.equal(sandboxNameProblem('web-2.dev_1').kind, 'None');
  for (const bad of ['', '../up', 'a/b', '.hidden', 'x'.repeat(65), 'with space']) assert.equal(sandboxNameProblem(bad).kind, 'Some', bad);
  const settings = {
    workingDirectory: '/workspace',
    maxFileBytes: 10,
    maxLayerDepth: 8,
    pageCacheBytes: 100,
    processKillGraceMs: 2_000,
    chunking: { minBytes: 1_024, averageBytes: 4_096, maxBytes: 16_384 },
  };
  assert.deepEqual(settingsDifferences(settings, settings), []);
  assert.deepEqual(settingsDifferences(settings, { ...settings, workingDirectory: '/work', maxLayerDepth: 4 }), [
    'workingDirectory is "/workspace" in the sandbox and "/work" in this session\'s configuration',
    'maxLayerDepth is 8 in the sandbox and 4 in this session\'s configuration',
  ]);
  // A session that cut content into other chunks would store the shared tree differently (6.2).
  assert.deepEqual(settingsDifferences(settings, { ...settings, chunking: { ...settings.chunking, averageBytes: 8_192 } }), [
    'chunking.averageBytes is 4096 in the sandbox and 8192 in this session\'s configuration',
  ]);
});

test('the sessions of a sandbox are told who rewound their tree, to where, and what changed (section 28)', () => {
  const by = { directory: '/home/me/one', session: 'main' };
  const other = { directory: '/home/me/two', session: 'main' };
  const rewind = { sandbox: 'web', to: 'L1', paths: ['/workspace/a.txt', '/workspace/b.txt'], total: 3 };
  assert.equal(
    rewoundByOther(rewind, by),
    'session "main" in /home/me/one rewound the working tree of sandbox "web", which this session shares, to snapshot L1. 3 paths changed back, among them: /workspace/a.txt, /workspace/b.txt. Read again what you rely on.',
  );
  assert.match(rewoundBySelf({ ...rewind, total: 0, paths: [] }, [other]), /changed it for every session in the sandbox; told: session "main" in \/home\/me\/two\. No file had changed since then\.$/);
  assert.match(joinedNotice('web', []), /so far: no other session/);
});
