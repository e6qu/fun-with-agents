import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync, truncateSync, unlinkSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { jsonPayload } from '@fwa/core';
import { realmMessage } from '@fwa/ports';
import { RealmClient } from '@fwa/runtime';
import { layer, path } from '../../../agent/core/test/support.ts';
import { NodeWorkspace } from '../src/realm/node-workspace.ts';
import { sandboxSettings } from '../src/sandbox/sandbox-protocol.ts';
import { worker } from '../src/sandbox/fleet/worker.ts';
import { SandboxCapacity } from '../src/sandbox/fleet/capacity.ts';
import { remoteStarter } from '../src/sandbox/fleet/client.ts';
import { block, commit, hash, Replica } from '../src/sandbox/fleet/replica.ts';
import { tempDirectory, workspaceOptions } from '../test/support.ts';

const root = layer('L1');
function ready(database: 'Created' | 'Opened', id = root) {
  return realmMessage.encode({ id: 0, body: { kind: 'Ready', database, root: id } });
}
const old = Buffer.from('committed');
const next = Buffer.from('replacement');
const frames = (data: Buffer) => [block(0, data), commit(data.length, [hash(data)])];

async function fixture() {
  const options = workspaceOptions(tempDirectory('worker-recovery'), '');
  const file = options.realm.database;
  const { maxFileBytes, maxLayerDepth, pageCacheBytes, chunking } = options.realm;
  const settings = { workingDirectory: '/workspace', pageCacheBytes, maxFileBytes, maxLayerDepth, processKillGraceMs: 2000, chunking };
  let input: (line: string) => void = () => assert.fail();
  let end: () => void = () => assert.fail();
  const starter = (existing: boolean) => remoteStarter({
    connect(receive, ended) {
      input = receive;
      end = ended;
      return { send: async () => {}, close() {} };
    },
  }, file, settings, existing);
  let start = starter(false);
  async function connect() {
    const replies: string[] = [];
    const errors: string[] = [];
    const link = start({ line: line => replies.push(line), ended: reason => errors.push(reason) });
    input('A');
    await tick();
    return { input, end, link, replies, errors };
  }
  const first = await connect();
  frames(old).forEach(first.input);
  first.input('R' + ready('Created'));
  assert.equal(first.replies.length, 1);
  first.end();
  function stored() {
    const replica = new Replica(file, true);
    try { return [...replica.restore()]; } finally { replica.close(); }
  }
  return { connect, stored, file, settings, restart() { start = starter(true); } };
}

for (const [failure, reply] of [
  ['disconnect after seal', ''],
  ['fresh database', ready('Created')],
  ['wrong root', ready('Opened', layer('L2'))],
  ['invalid reply', '{}'],
  ['startup fault', realmMessage.encode({ id: 0, body: { kind: 'Fault', detail: 'cannot restore' } })],
]) {
  test(`failed workspace restore preserves committed data on ${failure}`, async () => {
    const f = await fixture();
    const session = await f.connect();
    frames(next).forEach(session.input);
    if (reply) session.input('R' + reply);
    session.end();
    assert.deepEqual(f.stored(), frames(old));
    assert.deepEqual(session.replies, []);
    assert.equal(session.errors.length, 1);
  });
}

test('a stale Ready without a sealed image cannot acknowledge a new connection', async () => {
  const f = await fixture();
  const session = await f.connect();
  session.input('R' + ready('Opened'));
  session.end();
  assert.deepEqual(session.replies, []);
  assert.deepEqual(f.stored(), frames(old));
});

test('a connection cannot update the replica with an unsolicited answer', async () => {
  const f = await fixture();
  const s = await f.connect();
  s.input(frames(old)[1]!);
  s.input('R' + ready('Opened'));
  frames(next).forEach(s.input);
  s.input('R' + realmMessage.encode({ id: 9, body: { kind: 'Done' } }));
  s.end();
  assert.deepEqual(f.stored(), frames(old));
  assert.deepEqual(s.replies, [ready('Opened')]);
});

test('wake waits for the previous worker to release the only capacity slot', async () => {
  const options = workspaceOptions(tempDirectory('realm-closing'), '');
  const capacity = new SandboxCapacity(1);
  let starts = 0;
  let closing: () => void = () => assert.fail();
  const idle = new Promise<void>(resolve => { closing = resolve; });
  let finish: () => void = () => assert.fail();
  const start = capacity.wrap(events => {
    starts++;
    queueMicrotask(() => events.line(ready('Opened')));
    const close = () => events.ended('closed');
    return {
      send: line => events.line(realmMessage.encode({ id: JSON.parse(line).id, body: { kind: 'Done' } })),
      kill: close,
      leave: () => { finish = close; closing(); },
    };
  });
  const { workspace } = await RealmClient.open({ ...options, start, idleMs: 10 });
  await idle;
  const pending = Promise.allSettled([workspace.commitMounts(), workspace.commitMounts()]);
  await tick();
  finish();
  const replies = await pending;
  assert.deepEqual(replies.map(r => r.status), ['fulfilled', 'fulfilled']);
  assert.equal(starts, 2);
  const leaving = workspace.terminate();
  await tick();
  finish();
  await leaving;
});

test('a stopped local realm never initializes a new database while resuming a workspace', async () => {
  const options = workspaceOptions(tempDirectory('missing-after-idle'), '');
  const opened = await NodeWorkspace.open(options);
  await opened.workspace.terminate();
  truncateSync(options.realm.database);
  try {
    await assert.rejects(opened.workspace.fs({ kind: 'Stat', layer: opened.root, path: path('/') }), /missing or empty/);
  } finally {
    await opened.workspace.terminate();
  }
});

const done = 'R' + realmMessage.encode({ id: 9, body: { kind: 'Done' } });
const request = JSON.stringify({ id: 9, body: { kind: 'CommitMounts' }, trace: { kind: 'None' } });

for (const [failure, reply] of [
  ['lost link', ''],
  ['wrong answer type', 'R' + realmMessage.encode({ id: 9, body: { kind: 'Started' } })],
  ['wrong request id', 'R' + realmMessage.encode({ id: 10, body: { kind: 'Done' } })],
  ['malformed answer', 'R{}'],
] as const) {
  test(`unacknowledged workspace update rolls back on ${failure}`, async () => {
    const f = await fixture();
    const s = await f.connect();
    s.input(frames(old)[1]!);
    s.input('R' + ready('Opened'));
    s.link.send(request);
    await tick();
    frames(next).forEach(s.input);
    if (reply) s.input(reply);
    s.end();
    assert.deepEqual(f.stored(), frames(old));
    assert.deepEqual(s.replies, [ready('Opened')]);
  });
}

test('a matching answer publishes the delta once even if a duplicate arrives', async () => {
  const f = await fixture();
  const s = await f.connect();
  s.input(frames(old)[1]!);
  s.input('R' + ready('Opened'));
  s.link.send(request);
  await tick();
  frames(next).forEach(s.input);
  s.input(done);
  frames(old).forEach(s.input);
  s.input(done);
  s.end();
  assert.deepEqual(f.stored(), frames(next));
  assert.deepEqual(s.replies, [ready('Opened'), done.slice(1)]);
});

test('legacy replicas pin their root on the first successful reopen', async () => {
  const f = await fixture();
  const db = new DatabaseSync(f.file);
  db.exec('DROP TABLE identity');
  db.close();
  await assert.rejects(f.connect(), /root changed/);
  f.restart();
  const s = await f.connect();
  s.input(frames(old)[1]!);
  s.input('R' + ready('Opened', layer('L2')));
  s.end();
  assert.equal(s.replies.length, 1);
  const retry = await f.connect();
  frames(next).forEach(retry.input);
  retry.input('R' + ready('Opened'));
  retry.end();
  assert.deepEqual(retry.replies, []);
  assert.deepEqual(f.stored(), frames(old));
});

test('a wake never creates a replacement for a missing or empty replica', async () => {
  const f = await fixture();
  truncateSync(f.file);
  await assert.rejects(f.connect(), /missing or corrupt/);
  assert.equal(statSync(f.file).size, 0);
  unlinkSync(f.file);
  await assert.rejects(f.connect(), /missing or corrupt/);
  assert.equal(existsSync(f.file), false);
});

test('disconnecting during upload releases the database even if the transport cannot close', async () => {
  const f = await fixture();
  let deliver: (line: string) => void = () => assert.fail();
  const start = remoteStarter({
    connect(receive, end) {
      deliver = receive;
      return {
        async send(line) { if (line.startsWith('B')) end(); },
        close() { throw new Error('transport failed'); },
      };
    },
  }, f.file, f.settings, true);
  const errors: string[] = [];
  start({ line: () => assert.fail(), ended: reason => errors.push(reason) });
  deliver('A');
  await tick();
  assert.equal(errors.length, 1);
  assert.deepEqual(f.stored(), frames(old));
});

test('worker stops sending the snapshot when the link closes during a block', { timeout: 15_000 }, async () => {
  const f = await fixture();
  const sent: string[] = [];
  let stopped: () => void = () => assert.fail();
  const closed = new Promise<void>(resolve => { stopped = resolve; });
  const w = worker({
    async send(line) {
      sent.push(line[0]!);
      if (line.startsWith('B')) w.ended();
    },
    close: stopped,
  }, '');
  try {
    w.message('FWA1 ');
    w.message('S' + sandboxSettings.encode(f.settings));
    w.message(commit(0, []));
    await closed;
    await tick();
    assert.deepEqual(sent, ['A', 'B']);
  } finally {
    w.ended();
  }
});

for (const failure of ['host call before start', 'duplicate start']) {
  test(`a ${failure} cannot publish a workspace delta`, async () => {
    const f = await fixture();
    const s = await f.connect();
    s.input(frames(old)[1]!);
    s.input('R' + ready('Opened'));
    s.link.send(JSON.stringify({ id: 8, body: { kind: 'Exec' } }));
    await tick();
    const start = 'R' + realmMessage.encode({ id: 8, body: { kind: 'Started' } });
    if (failure === 'duplicate start') s.input(start);
    frames(next).forEach(s.input);
    s.input(failure === 'duplicate start' ? start : 'R' + realmMessage.encode({
      id: 8, body: { kind: 'HostCall', tool: 'read', index: 0, args: jsonPayload('{}') },
    }));
    s.end();
    assert.deepEqual(f.stored(), frames(old));
    assert.deepEqual(s.errors, ['unexpected worker reply']);
  });
}

for (const failure of ['bad reply', 'send throws']) {
  test(`broken link (${failure}) releases the last slot and never retries a write`, async () => {
    let launches = 0;
    let sends = 0;
    const start = new SandboxCapacity(1).wrap(events => {
      launches++;
      events.line(ready('Opened'));
      const close = () => events.ended('closed');
      return {
        send(line) {
          sends++;
          if (launches === 1) {
            if (failure === 'send throws') throw new Error('broken pipe');
            events.line('invalid');
          } else events.line(realmMessage.encode({ id: JSON.parse(line).id, body: { kind: 'Done' } }));
        },
        leave: close, kill: close,
      };
    });
    const options = workspaceOptions(tempDirectory('broken-realm'), '');
    const { workspace } = await RealmClient.open({ ...options, start });
    try {
      await assert.rejects(workspace.commitMounts(), /broken pipe|does not parse/);
      assert.equal(sends, 1);
      await workspace.commitMounts();
      assert.equal(sends, 2);
      assert.equal(launches, 2);
    } finally {
      await workspace.terminate();
    }
  });
}
