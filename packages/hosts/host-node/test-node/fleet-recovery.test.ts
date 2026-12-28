import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync, truncateSync, unlinkSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { jsonPayload, none, octetPayload, textPayload } from '@fwa/core';
import { realmMessage } from '@fwa/ports';
import { RealmClient } from '@fwa/runtime';
import type { StartRealm } from '@fwa/runtime';
import { count, effect, layer, millis, path } from '../../../agent/core/test/support.ts';
import { NodeWorkspace } from '../src/realm/node-workspace.ts';
import { sandboxSettings } from '../src/sandbox/sandbox-protocol.ts';
import { worker } from '../src/sandbox/fleet/worker.ts';
import { SandboxCapacity } from '../src/sandbox/fleet/capacity.ts';
import { remoteStarter } from '../src/sandbox/fleet/client.ts';
import { block, commit, hash, Replica } from '../src/sandbox/fleet/replica.ts';
import { tempDirectory, workspaceOptions } from '../test/support.ts';

const root = layer('L1');
function ready(database: 'Created' | 'Opened', id = root) {
  return realmMessage.encode({ id: 0, body: { kind: 'Ready', base: none, database, root: id } });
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
  ['matching fault', 'R' + realmMessage.encode({ id: 9, body: { kind: 'Fault', detail: 'write failed' } })],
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

test('worker streams a disk snapshot and stops when the link closes during a block', { timeout: 15_000 }, async t => {
  t.mock.method(DatabaseSync.prototype, 'serialize', () => assert.fail('serialized the entire workspace'));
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

for (const replacement of ['wrong root', 'created', 'died at readiness']) {
  test(`recovery bounds each wake to one attempt on replacement failure (${replacement})`, async () => {
    const options = workspaceOptions(tempDirectory('realm-wake'), '');
    let launches = 0;
    let sends = 0;
    const start = new SandboxCapacity(1).wrap(events => {
      const n = ++launches;
      const close = () => events.ended('closed');
      if (n === 2) {
        events.line(ready(replacement === 'created' ? 'Created' : 'Opened', replacement === 'wrong root' ? layer('L2') : root));
        if (replacement === 'died at readiness') close();
      } else events.line(ready(n === 1 ? 'Created' : 'Opened'));
      return {
        send(line) {
          sends++;
          events.line(realmMessage.encode({ id: JSON.parse(line).id, body: { kind: 'Done' } }));
        },
        leave: close, kill: close,
      };
    });
    const { workspace } = await RealmClient.open({ ...options, start });
    await workspace.terminate();
    const callers = await Promise.allSettled([workspace.commitMounts(), workspace.commitMounts()]);
    assert.deepEqual(callers.map(c => c.status), ['rejected', 'rejected']);
    assert.equal(launches, 2);
    assert.equal(sends, 0);
    await workspace.commitMounts();
    assert.equal(launches, 3);
    assert.equal(sends, 1);
    await workspace.terminate();
  });
}

test('a private realm fault retires its whole generation before another reply can escape', async () => {
  const options = workspaceOptions(tempDirectory('realm-fault'), '');
  let launches = 0;
  let left = 0;
  const sent: number[] = [];
  const start: StartRealm = events => {
    const n = ++launches;
    events.line(ready('Opened'));
    const close = () => {
      left++;
      // A late buffered success cannot acknowledge a sibling after retirement.
      events.line(realmMessage.encode({ id: sent[0]!, body: { kind: 'Done' } }));
      events.ended('closed');
    };
    return {
      send(line) {
        const id: number = JSON.parse(line).id;
        sent.push(id);
        if (n === 1 && sent.length === 2) events.line(realmMessage.encode({ id, body: { kind: 'Fault', detail: 'write failed' } }));
        if (n > 1) events.line(realmMessage.encode({ id, body: { kind: 'Done' } }));
      },
      leave: close, kill: close,
    };
  };
  const { workspace } = await RealmClient.open({ ...options, start });
  const a = workspace.commitMounts();
  const b = workspace.commitMounts();
  await Promise.all([assert.rejects(a, /write failed/), assert.rejects(b, /write failed/)]);
  assert.equal(left, 1);
  assert.equal(sent.length, 2);
  await workspace.commitMounts();
  assert.equal(launches, 2);
  assert.equal(sent.length, 3);
  await Promise.all([workspace.terminate(), workspace.terminate()]);
  assert.equal(left, 2);
});

test('silent startup expires and releases the only slot before a new attempt', { timeout: 5000 }, async () => {
  const options = workspaceOptions(tempDirectory('realm-ready'), '');
  let launches = 0;
  let leaves = 0;
  const start = new SandboxCapacity(1).wrap(events => {
    if (++launches !== 2) events.line(ready('Opened'));
    const close = () => { leaves++; events.ended('closed'); };
    return {
      send: line => events.line(realmMessage.encode({ id: JSON.parse(line).id, body: { kind: 'Done' } })),
      leave: close, kill: close,
    };
  });
  const { workspace } = await RealmClient.open({ ...options, start, readyTimeoutMs: 25 });
  await workspace.terminate();
  await assert.rejects(workspace.commitMounts(), /timeout waiting/);
  assert.equal(launches, 2);
  assert.equal(leaves, 2);
  await workspace.commitMounts();
  assert.equal(launches, 3);
  await workspace.terminate();
});

test('termination cancels pending recovery before and during startup', { timeout: 5000 }, async () => {
  const options = workspaceOptions(tempDirectory('realm-stop'), '');
  let launches = 0;
  let leaves = 0;
  const start = new SandboxCapacity(1).wrap(events => {
    if (++launches !== 2) events.line(ready('Opened'));
    const close = () => { leaves++; events.ended('closed'); };
    return {
      send: line => events.line(realmMessage.encode({ id: JSON.parse(line).id, body: { kind: 'Done' } })),
      leave: close, kill: close,
    };
  });
  const { workspace } = await RealmClient.open({ ...options, start });
  await workspace.terminate();
  const waiting = assert.rejects(workspace.commitMounts(), /stopped before restart/);
  await workspace.terminate();
  await waiting;
  assert.equal(launches, 1);
  const opening = assert.rejects(workspace.commitMounts(), /realm ended/);
  await tick();
  assert.equal(launches, 2);
  await workspace.terminate();
  await opening;
  assert.equal(leaves, 2);
  await workspace.commitMounts();
  assert.equal(launches, 3);
  await workspace.terminate();
});

test('hard kill ignores buffered success and host calls from the retired process', { timeout: 5000 }, async () => {
  const options = workspaceOptions(tempDirectory('realm-retired'), '');
  let calls = 0;
  let kills = 0;
  const start: StartRealm = events => {
    events.line(ready('Opened'));
    let id = 0;
    return {
      send(line) {
        id = JSON.parse(line).id;
        events.line(realmMessage.encode({ id, body: { kind: 'Started' } }));
      },
      kill() {
        kills++;
        events.line(realmMessage.encode({ id, body: { kind: 'HostCall', tool: 'read', index: 0, args: jsonPayload('{}') } }));
        const empty = octetPayload(new Uint8Array());
        events.line(realmMessage.encode({ id, body: {
          kind: 'ProcessDone', end: { kind: 'Exited', code: 0 }, stdout: empty, stderr: empty,
          value: { kind: 'NoValue' }, changes: [],
        } }));
        events.ended('killed');
      },
      leave: () => events.ended('closed'),
    };
  };
  const { workspace } = await RealmClient.open({ ...options, start, hardKillGraceMs: 1 });
  const result = await workspace.exec({
    execution: effect('main#1:exec'), layer: root, cwd: path('/'), program: { kind: 'Shell', command: 'echo test' },
    access: { readable: [], writable: [], protected: [] }, seed: { time: millis(1), random: 1 },
    limits: { wallMs: count(10), memoryBytes: count(65536), outputBytes: count(100), hostCalls: count(1) },
  }, () => { calls++; });
  assert.equal(result.end.kind, 'Killed');
  assert.equal(calls, 0);
  assert.equal(kills, 1);
  await workspace.terminate();
});

for (const mode of ['local', 'remote', 'legacy']) {
  test(`private ${mode} recovery keeps its identity through repeated depth merges`, async () => {
    const options = workspaceOptions(tempDirectory('merged-base'), '');
    const realm = { ...options.realm, maxLayerDepth: 3 };
    const connect = (pin?: string) => {
      if (mode !== 'remote') return NodeWorkspace.open({
        ...options, realm, ...(pin ? { recovery: { kind: 'Match', root: pin } as const } : {}),
      });
      const { maxFileBytes, maxLayerDepth, pageCacheBytes, chunking } = realm;
      const start = remoteStarter({
        connect(receive, end) {
          const remote = worker({ send: async line => receive(line), close: end }, '');
          queueMicrotask(() => remote.message('FWA1 '));
          return { send: async line => remote.message(line), close: remote.ended };
        },
      }, realm.database, { workingDirectory: '/workspace', maxFileBytes, maxLayerDepth, pageCacheBytes, chunking, processKillGraceMs: 2000 }, !!pin, pin);
      return RealmClient.open({ ...options, start });
    };
    const { workspace, root } = await connect();
    let top = root;
    let base = root;
    try {
      for (let n = 0; n < 6; n++) {
        const snap = await workspace.fs({ kind: 'Snapshot', layer: top, key: 'snapshot-' + n, label: 'depth' });
        assert.ok(snap.kind === 'Snapshotted');
        if (n === 3) base = snap.opened;
        top = snap.opened;
      }
      const write = await workspace.fs({ kind: 'Write', layer: top, path: path('/saved'), content: textPayload('ok'),
        mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
      assert.equal(write.kind, 'Written');
      await workspace.terminate();
      if (mode === 'legacy') {
        const db = new DatabaseSync(realm.database);
        db.exec("DELETE FROM meta WHERE key IN ('workspace_origin', 'workspace_base')");
        db.close();
      }
      assert.equal((await workspace.fs({ kind: 'Stat', layer: top, path: path('/saved') })).kind, 'Statted');
    } finally { await workspace.terminate(); }
    const reopened = await connect(root);
    try {
      assert.equal(reopened.workspace.identity, root);
      assert.equal(reopened.root, base);
      assert.equal((await reopened.workspace.fs({ kind: 'Stat', layer: reopened.root, path: path('/') })).kind, 'Statted');
      assert.equal((await reopened.workspace.fs({ kind: 'Stat', layer: top, path: path('/saved') })).kind, 'Statted');
    } finally { await reopened.workspace.terminate(); }
    await assert.rejects(connect('L-wrong'), /root changed/);
  });
}
