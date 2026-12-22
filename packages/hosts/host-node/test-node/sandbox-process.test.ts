// A named sandbox's process against sessions that do what a well-behaved one
// would not (section 28): a client written against the socket, sending the
// frames and realm requests of the protocol by hand. Real processes, a real
// realm; Node only, as the socket test is.

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { truncateSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseJson } from '@fwa/codec';
import { realmMessage, realmRequest } from '@fwa/ports';
import type { RealmRequestBody } from '@fwa/ports';
import { generatePrelude } from '@fwa/codemode';
import { count, descriptor, effect, millis, path } from '../../../agent/core/test/support.ts';
import { jsonPayload, none, SecretId, textPayload } from '@fwa/core';
import { nodeHost } from '../src/index.ts';
import { TEST_OBSERVABILITY } from '../src/testing/testing.ts';
import { REALM_LINE, SANDBOX_LINE, SANDBOX_PROTOCOL, fromSandbox, makeSandbox, sandboxPaths, sandboxStatus, startSandbox, toSandbox } from '../src/sandbox/sandbox.ts';
import type { FromSandbox, ToSandbox } from '../src/sandbox/sandbox.ts';
import { createSandboxRecords, openSandboxRecords } from '../src/sandbox/sandbox-records.ts';

const SETTINGS = {
  workingDirectory: '/workspace',
  maxFileBytes: 64 * 1024 * 1024,
  maxLayerDepth: 16,
  pageCacheBytes: 8 * 1024 * 1024,
  processKillGraceMs: 2_000,
  chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
};
// Longer than any test here takes: none of them waits for the idle stop but the one that sets its own.
const IDLE_STOP_MS = 600_000;

/** One connection to the sandbox's socket, and every line it has been sent. */
class RawClient {
  readonly socket: Socket;
  readonly lines: string[] = [];
  closed = false;

  private constructor(socket: Socket) {
    this.socket = socket;
    let partial = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      const parts = (partial + chunk).split('\n');
      partial = parts.pop() ?? '';
      this.lines.push(...parts);
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.closed = true;
    });
  }

  static async open(path: string): Promise<RawClient> {
    const socket = connect(path);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new RawClient(socket);
  }

  frame(frame: ToSandbox): void {
    this.socket.write(`${SANDBOX_LINE}${toSandbox.encode(frame)}\n`);
  }

  request(id: number, body: RealmRequestBody): void {
    this.socket.write(`${REALM_LINE}${realmRequest.encode({ id, body, trace: none })}\n`);
  }

  join(session: string): void {
    this.frame({ kind: 'Join', protocol: SANDBOX_PROTOCOL, directory: `/sessions/${session}`, session, settings: SETTINGS });
  }

  frames(): FromSandbox[] {
    return this.lines.flatMap((line) => {
      if (!line.startsWith(SANDBOX_LINE)) return [];
      const parsed = parseJson(fromSandbox, line.slice(SANDBOX_LINE.length));
      return parsed.ok ? [parsed.value] : [];
    });
  }

  async call(id: number, body: RealmRequestBody) {
    this.request(id, body);
    return until(`reply ${id} to ${body.kind}`, 10_000, () => {
      for (const line of this.lines) {
        if (!line.startsWith(REALM_LINE)) continue;
        const parsed = parseJson(realmMessage, line.slice(REALM_LINE.length));
        if (parsed.ok && parsed.value.id === id) return parsed.value.body;
      }
      return undefined;
    });
  }

  /** The kinds of the realm's answers to request `id`. */
  answers(id: number): string[] {
    return this.lines.flatMap((line) => {
      if (!line.startsWith(REALM_LINE)) return [];
      const parsed = parseJson(realmMessage, line.slice(REALM_LINE.length));
      return parsed.ok && parsed.value.id === id ? [parsed.value.body.kind] : [];
    });
  }
}

async function until<T>(what: string, ms: number, probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`waited ${ms} ms for ${what}`);
    await sleep(20);
  }
}

const joinedOrRefused = (client: RawClient): string | undefined => client.frames().find((frame) => frame.kind === 'Joined' || frame.kind === 'Refused')?.kind;

/** A sandbox made in a directory of its own, removed with it at the end. */
async function withSandbox(name: string, idleStopMs: number, body: (root: string, sandbox: { readonly sandboxes: string; readonly name: string }) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'fwa-sbx-'));
  try {
    const sandbox = { sandboxes: join(root, 'sandboxes'), name };
    makeSandbox(sandbox, SETTINGS, idleStopMs, TEST_OBSERVABILITY);
    await body(root, sandbox);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('28: a session whose connection the process closes still gives up its turn at the mounts, so the next session is not stalled', async () => {
  await withSandbox('mounts', IDLE_STOP_MS, async (_root, sandbox) => {
    const child = await startSandbox(nodeHost(), sandbox, 'Attached');
    const clients: RawClient[] = [];
    try {
      const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
      const first = await RawClient.open(paths.socket);
      clients.push(first);
      first.join('one');
      await until('the first session to join', 30_000, () => joinedOrRefused(first));
      // Its first mount step makes it the holder until it commits.
      first.request(1, { kind: 'StageMounts', mounts: [] });
      await until('the first step to be done', 30_000, () => (first.answers(1).includes('Done') ? true : undefined));
      // A request that does not parse: the process closes the connection itself.
      first.socket.write(`${REALM_LINE}this is not a request\n`);
      await until('the process to close the first connection', 10_000, () => (first.closed ? true : undefined));

      const second = await RawClient.open(paths.socket);
      clients.push(second);
      second.join('two');
      assert.equal(await until('the second session to join', 30_000, () => joinedOrRefused(second)), 'Joined');
      assert.equal((await second.call(10, { kind: 'StageFiles', pieces: [] })).kind, 'Fault');
      assert.equal((await second.call(11, { kind: 'CommitMounts' })).kind, 'Fault');
      const again = await RawClient.open(paths.socket);
      clients.push(again);
      again.join('one');
      assert.equal(await until('the original member to reconnect', 30_000, () => joinedOrRefused(again)), 'Joined');
      assert.equal((await again.call(12, { kind: 'CommitMounts' })).kind, 'Fault');
      second.request(1, { kind: 'StageMounts', mounts: [] });
      await until('the second mount step', 10_000, () => (second.answers(1).includes('Done') ? true : undefined));
      assert.equal((await again.call(13, { kind: 'CommitMounts' })).kind, 'Fault');
      assert.equal((await second.call(2, { kind: 'CommitMounts' })).kind, 'Done');
      assert.equal((await second.call(3, { kind: 'CommitMounts' })).kind, 'Fault');
    } finally {
      for (const client of clients) client.socket.destroy();
      child.kill('SIGKILL');
    }
  });
});

test('28 and 28.7: two connections of one session that join while the realm starts are not both let in, and the one let in is told of the sandbox', async () => {
  await withSandbox('twice', IDLE_STOP_MS, async (_root, sandbox) => {
    const child = await startSandbox(nodeHost(), sandbox, 'Attached');
    const clients: RawClient[] = [];
    try {
      const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
      // Kill the realm, so that the next join starts a new one and the two below join while it starts.
      const killer = await RawClient.open(paths.socket);
      clients.push(killer);
      killer.join('killer');
      await until('the killer to join', 30_000, () => joinedOrRefused(killer));
      killer.frame({ kind: 'KillRealm' });
      // The process closes every joined connection when the realm ends.
      await until('the realm to end', 30_000, () => (killer.closed ? true : undefined));
      assert.equal((await sandboxStatus(paths, 2_000))?.realm, 'Stopped');

      const a = await RawClient.open(paths.socket);
      const b = await RawClient.open(paths.socket);
      clients.push(a, b);
      a.join('same');
      b.join('same');
      const kinds = await until('both to be answered', 60_000, () => {
        const one = joinedOrRefused(a);
        const two = joinedOrRefused(b);
        return one !== undefined && two !== undefined ? [one, two].sort() : undefined;
      });
      assert.deepEqual(kinds, ['Joined', 'Refused']);
      const admitted = joinedOrRefused(a) === 'Joined' ? a : b;
      const notice = await until('the join notice', 10_000, () => admitted.frames().find((frame) => frame.kind === 'Notice'));
      assert.ok(notice.kind === 'Notice' && notice.text.includes('This session works in sandbox "twice"'), JSON.stringify(notice));
    } finally {
      for (const client of clients) client.socket.destroy();
      child.kill('SIGKILL');
    }
  });
});

test('28, E4.2: a token handed out to one session\'s agents is passed to every other session in the sandbox, now and when it joins later, and outlives the process until it expires', async () => {
  await withSandbox('tokens', IDLE_STOP_MS, async (_root, sandbox) => {
    let child = await startSandbox(nodeHost(), sandbox, 'Attached');
    const clients: RawClient[] = [];
    const parsed = SecretId.parse('github-app');
    if (!parsed.ok) throw new Error('not a secret id');
    const credential = parsed.value;
    const live = { credential, value: 'ghs_live_abcdefghijklmnopqrstuvwxyz', expiresAt: Date.now() + 3_600_000, seal: 'c2VhbA==' };
    const expired = { credential, value: 'ghs_expired_abcdefghijklmnopqrstuvwxyz', expiresAt: Date.now() - 1, seal: 'c2VhbA==' };
    const handedOut = (client: RawClient): readonly string[] => client.frames().flatMap((frame) => (frame.kind === 'HandedOut' ? frame.tokens.map((token) => token.value) : []));
    try {
      const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
      const one = await RawClient.open(paths.socket);
      const two = await RawClient.open(paths.socket);
      clients.push(one, two);
      one.join('one');
      two.join('two');
      await until('both to join', 30_000, () => (joinedOrRefused(one) !== undefined && joinedOrRefused(two) !== undefined ? true : undefined));
      one.frame({ kind: 'HandedOut', tokens: [live, expired] });
      assert.deepEqual(await until('the other session to be told', 10_000, () => (handedOut(two).length > 0 ? handedOut(two) : undefined)), [live.value], 'the live one, to the other session');
      // Told again, as at each join, it is passed on no more.
      one.frame({ kind: 'HandedOut', tokens: [live] });
      const later = await RawClient.open(paths.socket);
      clients.push(later);
      later.join('later');
      assert.deepEqual(await until('a session that joins later to be told', 30_000, () => (handedOut(later).length > 0 ? handedOut(later) : undefined)), [live.value]);
      assert.deepEqual(handedOut(two), [live.value], 'passed on once');
      assert.deepEqual(handedOut(one), [], 'not sent back to the session it came from');

      // A new process for the sandbox still has it, from its records.
      for (const client of clients.splice(0)) client.socket.destroy();
      child.kill('SIGKILL');
      await until('the process to end', 10_000, () => (child.exitCode !== null || child.signalCode !== null ? true : undefined));
      child = await startSandbox(nodeHost(), sandbox, 'Attached');
      const again = await RawClient.open(paths.socket);
      clients.push(again);
      again.join('again');
      assert.deepEqual(await until('a session after the restart to be told', 30_000, () => (handedOut(again).length > 0 ? handedOut(again) : undefined)), [live.value]);
    } finally {
      for (const client of clients) client.socket.destroy();
      child.kill('SIGKILL');
    }
  });
});

test('28: a second process for a sandbox ends while the first lives, even when the first\'s socket does not answer', async () => {
  await withSandbox('racing', IDLE_STOP_MS, async (_root, sandbox) => {
    const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
    const first = await startSandbox(nodeHost(), sandbox, 'Attached');
    let second: ChildProcess | undefined;
    try {
      // What two processes started together can see: one alive, and no socket that answers yet (it is about to
      // listen). Probing the socket alone, the second would take the sandbox's place beside the first.
      rmSync(paths.socket);
      await assert.rejects(
        startSandbox(nodeHost(), sandbox, 'Attached').then((child) => {
          second = child;
        }),
        // The second ends because the first holds the lock, and the start says that the sandbox runs, not that
        // its own process ended as it started.
        /sandbox "racing" is already running: another process started it/,
      );
      assert.equal(first.exitCode, null, 'the first process still runs');
    } finally {
      first.kill('SIGKILL');
      second?.kill('SIGKILL');
    }
  });
});

test('28: a named sandbox with no session joined stops itself after its idle stop, and a joined session keeps it running', async () => {
  // Long enough for the session to join after the start returns on a loaded machine; the test waits for it three times.
  const idleStopMs = 6_000;
  await withSandbox('idle', idleStopMs, async (_root, sandbox) => {
    const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
    const child = await startSandbox(nodeHost(), sandbox, 'Attached');
    const exited = new Promise<number>((resolve) => child.once('exit', () => resolve(Date.now())));
    let client: RawClient | undefined;
    try {
      // Joined before the idle stop: the process outlives it while the session stays.
      client = await RawClient.open(paths.socket);
      client.join('one');
      assert.equal(await until('the session to join', 30_000, () => joinedOrRefused(client as RawClient)), 'Joined');
      await sleep(idleStopMs * 1.5);
      assert.equal(child.exitCode, null, 'the process runs while a session is joined');
      // Asking the status is no join: it does not keep the process running.
      assert.equal((await sandboxStatus(paths, 2_000))?.members.length, 1);

      const left = Date.now();
      client.socket.destroy();
      const ended = await Promise.race([exited, sleep(idleStopMs + 30_000).then(() => undefined)]);
      assert.ok(ended !== undefined, 'the process ended after the last session left');
      assert.ok(ended - left >= idleStopMs - 200, `the process ended ${ended - left} ms after the session left, before its idle stop`);
      assert.match(readFileSync(paths.log, 'utf8'), /no session has been joined for 6000 ms; the process ends/);
    } finally {
      client?.socket.destroy();
      child.kill('SIGKILL');
    }
  });
});

test('28, 6.2: a sandbox made before chunks were cut by content is refused by name, and is to be made again', () => {
  const root = mkdtempSync(join(tmpdir(), 'fwa-sbx-'));
  try {
    const file = join(root, 'records.db');
    createSandboxRecords(file, { id: 'old', name: 'old', settings: SETTINGS, idleStopMs: IDLE_STOP_MS, observability: TEST_OBSERVABILITY });
    const { chunking: _chunking, ...before } = SETTINGS;
    const db = new DatabaseSync(file);
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(JSON.stringify(before), 'settings');
    db.close();
    assert.throws(() => openSandboxRecords(file), /made before chunks were cut by content .*make it again with `fwa sandbox create`/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('28: cancelling a queued program removes it before dispatch and leaves its neighbour running', async () => {
  await withSandbox('queue', IDLE_STOP_MS, async (_root, sandbox) => {
    const child = await startSandbox(nodeHost(), sandbox, 'Attached');
    const clients: RawClient[] = [];
    try {
      const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
      const joinClient = async (name: string) => {
        const c = await RawClient.open(paths.socket);
        clients.push(c);
        c.join(name);
        assert.equal(await until('join', 30_000, () => joinedOrRefused(c)), 'Joined');
        return c;
      };
      const a = await joinClient('a');
      const b = await joinClient('b');
      const joined = a.frames().find(f => f.kind === 'Joined');
      assert.ok(joined?.kind === 'Joined');
      const execution = effect('main#4:exec');
      const run = (code: string): RealmRequestBody => ({
        kind: 'Exec', prelude: generatePrelude([descriptor('lookup')]),
        request: {
          layer: joined.tree, execution, program: { kind: 'JavaScript', code }, cwd: path('/'),
          access: { readable: [path('/')], writable: [], protected: [] },
          limits: { wallMs: count(30_000), memoryBytes: count(128 * 1024 * 1024), outputBytes: count(4096), hostCalls: count(2) },
          seed: { time: millis(1_700_000_000_000), random: 1 },
        },
      });
      const wait = (c: RawClient, id: number, kind: string) =>
        until(kind, 10_000, () => c.answers(id).includes(kind) ? true : undefined);
      a.request(1, run('return await tools.lookup({});'));
      await wait(a, 1, 'HostCall');
      b.request(1, run('return 42;'));
      await until('queue', 10_000, async () => (await sandboxStatus(paths, 1000))?.waiting === 1 ? true : undefined);
      b.request(2, { kind: 'Kill', execution });
      await wait(b, 2, 'Done');
      assert.equal((await sandboxStatus(paths, 2000))?.waiting, 0);
      assert.deepEqual(b.answers(1), ['ProcessDone']);
      const result = b.lines.find(line => line.startsWith(REALM_LINE) && line.includes('ProcessDone'));
      assert.ok(result && JSON.parse(result.slice(REALM_LINE.length)).body.end.kind === 'Killed');
      assert.deepEqual(a.answers(1), ['Started', 'HostCall']);
      a.request(2, { kind: 'HostReturn', execution, index: 0, order: 0, result: { kind: 'Returned', content: jsonPayload('42') } });
      await wait(a, 1, 'ProcessDone');
      b.request(3, run('return 42;'));
      await wait(b, 3, 'ProcessDone');
      assert.deepEqual(b.answers(3), ['Started', 'ProcessDone']);
    } finally {
      for (const c of clients) c.socket.destroy();
      child.kill('SIGKILL');
    }
  });
});

test('28: a second Join in the same socket write cannot replace the first membership', async () => {
  await withSandbox('join', IDLE_STOP_MS, async (_root, sandbox) => {
    const child = await startSandbox(nodeHost(), sandbox, 'Attached');
    const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
    const client = await RawClient.open(paths.socket);
    try {
      client.socket.cork();
      client.join('a');
      client.join('b');
      client.socket.uncork();
      await until('duplicate join response', 10_000, () =>
        client.closed || client.frames().filter(f => f.kind === 'Joined').length > 1 ? true : undefined);
      assert.ok(client.closed);
      assert.ok(client.frames().filter(f => f.kind === 'Joined').length <= 1);
    } finally {
      client.socket.destroy();
      child.kill('SIGKILL');
    }
  });
});

test('28: a named sandbox cannot silently replace an empty workspace after a crash', async () => {
  await withSandbox('empty', IDLE_STOP_MS, async (_root, sandbox) => {
    const child = await startSandbox(nodeHost(), sandbox, 'Attached');
    const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
    const client = await RawClient.open(paths.socket);
    try {
      client.join('first');
      assert.equal(await until('join', 30_000, () => joinedOrRefused(client)), 'Joined');
      client.frame({ kind: 'KillRealm' });
      await until('exit', 30_000, () => client.closed ? true : undefined);
      truncateSync(paths.database);
      const retry = await RawClient.open(paths.socket);
      try {
        retry.join('first');
        assert.equal(await until('refused', 30_000, () => joinedOrRefused(retry)), 'Refused');
        assert.equal(readFileSync(paths.database).length, 0);
      } finally {
        retry.socket.destroy();
      }
    } finally {
      client.socket.destroy();
      child.kill('SIGKILL');
    }
  });
});

test('28: a failed first notice rolls back membership and a later join creates both once', async () => {
  await withSandbox('membership', IDLE_STOP_MS, async (_root, sandbox) => {
    const file = sandboxPaths(sandbox.sandboxes, sandbox.name).records;
    const db = new DatabaseSync(file);
    const records = openSandboxRecords(file);
    try {
      db.exec("CREATE TRIGGER fail_join BEFORE INSERT ON notices BEGIN SELECT RAISE(ROLLBACK, 'join failed'); END");
      assert.throws(() => records.member('/one', 'one'), /join failed/);
      assert.deepEqual(records.members(), []);
      db.exec('DROP TRIGGER fail_join');
      const first = records.member('/one', 'one');
      assert.ok(first.fresh);
      assert.equal(records.member('/one', 'one').fresh, false);
      assert.equal(records.pending(first.member.id).length, 1);
    } finally {
      records.close();
      db.close();
    }
  });
});

test('28: recover a shared rewind after the workspace commits but the second notice fails', async () => {
  await withSandbox('rewinds', IDLE_STOP_MS, async (_root, sandbox) => {
    const child = await startSandbox(nodeHost(), sandbox, 'Attached');
    const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
    const db = new DatabaseSync(paths.records);
    const clients: RawClient[] = [];
    const joinClient = async (session: string) => {
      const client = await RawClient.open(paths.socket);
      clients.push(client);
      client.join(session);
      const result = await until('join ' + session, 30_000, () => joinedOrRefused(client));
      assert.equal(result, 'Joined', client.frames().find(frame => frame.kind === 'Refused')?.detail);
      return client;
    };
    const pending = () => db.prepare("SELECT COUNT(*) AS n FROM notices WHERE text LIKE '%later.txt%'").get()?.['n'];
    try {
      const a = await joinClient('author');
      const b = await joinClient('reader');
      const joined = a.frames().find(frame => frame.kind === 'Joined');
      assert.ok(joined?.kind === 'Joined');
      const layer = joined.tree;
      const snapshot = await a.call(1, { kind: 'Fs', request: { kind: 'Snapshot', layer, label: 'before', key: 'before' } });
      assert.ok(snapshot.kind === 'FsDone' && snapshot.reply.kind === 'Snapshotted');
      const to = snapshot.reply.sealed;
      const write = { kind: 'Fs', request: {
        kind: 'Write', layer, path: path('/later.txt'), content: textPayload('after'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' },
      } } as const;
      const written = await a.call(2, write);
      assert.ok(written.kind === 'FsDone' && written.reply.kind === 'Written');
      const rewind = { kind: 'Fs', request: { kind: 'Rewind', layer, to, key: 'back' } } as const;
      // The peer is inserted first. Fail the author insert after the workspace
      // has already committed. No notice may reach either socket or survive.
      db.exec("CREATE TRIGGER stop_notice BEFORE INSERT ON notices WHEN NEW.member = 's1' BEGIN SELECT RAISE(ABORT, 'notice failed'); END");
      a.request(3, rewind);
      await until('failed generation to close', 15_000, () => a.closed && b.closed ? true : undefined);
      assert.deepEqual(a.answers(3), []);
      assert.equal(b.frames().some(f => f.kind === 'Notice' && f.text.includes('later.txt')), false);
      assert.equal(pending(), 0);
      assert.equal(db.prepare('SELECT notified FROM rewinds').get()?.['notified'], 0);
      db.exec('DROP TRIGGER stop_notice');
      // Another recorded intent never reached the old realm. It must not be executed.
      db.prepare("INSERT INTO rewinds(key, member, target) VALUES ('s1-unsent', 's1', ?)").run(to);
      const reader = await joinClient('reader');
      const author = await joinClient('author');
      for (const client of [reader, author]) {
        const notice = await until('recovered notice', 10_000, () =>
          client.frames().find(f => f.kind === 'Notice' && f.text.includes('/later.txt')));
        assert.ok(notice.kind === 'Notice');
        assert.ok(notice.text.includes(to));
        client.frame({ kind: 'Ack', notice: notice.seq });
      }
      await until('acknowledgements', 10_000, () => pending() === 0 ? true : undefined);
      assert.deepEqual(db.prepare('SELECT key FROM rewinds WHERE notified = 1').all().map(row => row['key']), ['s1-back']);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rewinds').get()?.['n'], 1);
      const after = await reader.call(4, write);
      assert.ok(after.kind === 'FsDone' && after.reply.kind === 'Written');
      const late = await joinClient('late');
      const replay = await author.call(5, rewind);
      assert.ok(replay.kind === 'FsDone' && replay.reply.kind === 'Rewound');
      assert.equal(pending(), 0);
      assert.equal(late.frames().some(f => f.kind === 'Notice' && f.text.includes('later.txt')), false);
      const stat = await reader.call(6, { kind: 'Fs', request: { kind: 'Stat', layer, path: path('/later.txt') } });
      assert.ok(stat.kind === 'FsDone' && stat.reply.kind === 'Statted');
      assert.equal((await author.call(7, { kind: 'Fs', request: { ...rewind.request, to: layer } })).kind, 'Fault');
      assert.equal((await author.call(8, { kind: 'LookupSharedRewind', key: effect('s1-back') })).kind, 'Fault');

      // Even if the recorded id exists, a sealed snapshot cannot stand in for the writable tree.
      author.frame({ kind: 'KillRealm' });
      await until('second generation to close', 15_000, () => author.closed && reader.closed && late.closed ? true : undefined);
      db.prepare("UPDATE meta SET value = ? WHERE key = 'tree'").run(to);
      const wrong = await RawClient.open(paths.socket);
      clients.push(wrong);
      wrong.join('reader');
      assert.equal(await until('the sealed id to be rejected', 15_000, () => joinedOrRefused(wrong)), 'Refused');
      assert.match(wrong.frames().find(frame => frame.kind === 'Refused')?.detail ?? '', /missing or sealed/);
    } finally {
      db.close();
      for (const client of clients) client.socket.destroy();
      child.kill('SIGKILL');
    }
  });
});
