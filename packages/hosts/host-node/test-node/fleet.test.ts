import assert from 'node:assert/strict';
import { once } from 'node:events';
import { renameSync, truncateSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { RealmClient } from '@fwa/runtime';
import { workspaceOptions, repoRoot } from '../test/support.ts';
import { textPayload } from '@fwa/core';
import { path } from '../../../agent/core/test/support.ts';
import { DEFAULT_EXAMPLE, exampleConfig, scriptedProvider } from '../../../evals/evals/src/index.ts';
import { mainState, open, tempDirectory } from '../../../evals/evals/test/support.ts';
import { scalePlan } from '../../../../scripts/scale-sandboxes.ts';
import { remoteStarter, sshArgs, stdioTransport, transport } from '../src/sandbox/fleet/client.ts';
import { workerServer } from '../src/sandbox/fleet/server.ts';
import { Replica, block, hash, commit } from '../src/sandbox/fleet/replica.ts';

const token = 'w'.repeat(48);
const config = exampleConfig(DEFAULT_EXAMPLE);
const provider = scriptedProvider('anthropic', []).provider;
const target = path('/workspace/lease.txt');

async function serve(capacity = 1) {
  const instance = workerServer(token, capacity);
  instance.server.listen(0, '127.0.0.1');
  await once(instance.server, 'listening');
  const bound = instance.server.address();
  assert.ok(bound && typeof bound !== 'string');
  const url = `ws://127.0.0.1:${bound.port}/realm`;
  return { ...instance, port: bound.port, environment: { FWA_SANDBOX_URL: url, FWA_SANDBOX_TOKEN: token } };
}

test('remote session releases idle compute and resumes on another worker with committed files', async t => {
  const a = await serve();
  t.after(a.shutdown);
  const sessions = tempDirectory('worker');
  let connections = 0;
  a.server.on('upgrade', () => connections++);
  const started = await open(sessions, config, provider, undefined, { ...a.environment, FWA_SANDBOX_IDLE_MS: '250' });
  t.after(() => started.workspace.terminate());
  const layer = mainState(started).layer;
  const content = textPayload('data'.repeat(50_000));
  assert.equal((await started.workspace.fs({ kind: 'Write', layer, path: target, content, mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  const read = { kind: 'Read', layer, path: target, range: { kind: 'Whole' } } as const;
  const before = connections;
  await sleep(600);
  const replies = await Promise.all([started.workspace.fs(read), started.workspace.fs(read)]);
  assert.equal(connections, before + 1);
  for (const reply of replies) {
    assert.equal(reply.kind, 'ReadDone');
    assert.deepEqual(reply.content.bytes, content.bytes);
  }
  await started.workspace.terminate();
  await assert.rejects(open(sessions, config, provider), /placement changed/);
  const b = await serve();
  t.after(b.shutdown);
  const resumed = await open(sessions, config, provider, undefined, b.environment);
  t.after(() => resumed.workspace.terminate());
  const reply = await resumed.workspace.fs(read);
  assert.equal(reply.kind, 'ReadDone');
  assert.deepEqual(reply.content.bytes, content.bytes);
});

test('workers refuse invalid credentials and excess connections, then admit an isolated session', async t => {
  const service = await serve();
  t.after(service.shutdown);
  const create = (key = token) => open(tempDirectory('isolated'), config, provider, undefined, { ...service.environment, FWA_SANDBOX_TOKEN: key });
  await assert.rejects(create('x'.repeat(48)), /authentication refused/);
  const first = await create();
  t.after(() => first.workspace.terminate());
  const layer = mainState(first).layer;
  await first.workspace.fs({ kind: 'Write', layer, path: target, content: textPayload('private'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
  await assert.rejects(create(), /unavailable/);
  await first.workspace.terminate();
  const second = await create();
  t.after(() => second.workspace.terminate());
  const reply = await second.workspace.fs({ kind: 'Stat', layer: mainState(second).layer, path: target });
  assert.equal(reply.kind, 'FsFailed');
  assert.equal(reply.error.kind, 'NotFound');
});

async function probe(port: number, endpoint: string, expected: number) {
  const response = await fetch(`http://127.0.0.1:${port}/${endpoint}`);
  assert.equal(response.status, expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  await response.text();
}

test('readiness follows accepted sessions and a rejected upgrade leaves the slot free', { timeout: 30_000 }, async t => {
  const service = await serve();
  t.after(service.shutdown);
  const socket = connect(service.port, '127.0.0.1');
  t.after(() => { socket.destroy(); });
  socket.write('GET /realm HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  const [refusal] = await once(socket, 'data');
  assert.match(String(refusal), /^HTTP\/1.1 426/);
  await probe(service.port, 'ready', 200);
  // terminate() finishes locally before the peer observes the WebSocket close.
  const disconnected = new Promise<void>(resolve => {
    service.server.once('upgrade', (_request, link) => link.once('close', resolve));
  });
  const opened = await open(tempDirectory('full'), config, provider, undefined, service.environment);
  t.after(() => opened.workspace.terminate());
  await probe(service.port, 'ready', 503);
  await probe(service.port, 'health', 200);
  await opened.workspace.terminate();
  await disconnected;
  await probe(service.port, 'ready', 200);
});

test('a draining worker refuses new sessions and finishes a committed write before exiting', { timeout: 30_000 }, async t => {
  const service = await serve(2);
  t.after(service.shutdown);
  const sessions = tempDirectory('drain');
  const opened = await open(sessions, config, provider, undefined, service.environment);
  t.after(() => opened.workspace.terminate());
  const layer = mainState(opened).layer;
  const content = textPayload('during drain'.repeat(30_000));
  const writing = opened.workspace.fs({ kind: 'Write', layer, path: target, content, mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
  const closed = once(service.server, 'close');
  service.drain(60_000);
  await probe(service.port, 'ready', 503);
  await probe(service.port, 'health', 200);
  await assert.rejects(open(tempDirectory('refused'), config, provider, undefined, service.environment), /unavailable/);
  assert.equal((await writing).kind, 'Written');
  await opened.workspace.terminate();
  await closed;
  const replacement = await serve();
  t.after(replacement.shutdown);
  const resumed = await open(sessions, config, provider, undefined, replacement.environment);
  t.after(() => resumed.workspace.terminate());
  const reply = await resumed.workspace.fs({ kind: 'Read', layer, path: target, range: { kind: 'Whole' } });
  assert.equal(reply.kind, 'ReadDone');
  assert.deepEqual(reply.content.bytes, content.bytes);
});

test('the drain deadline closes a stalled session and a partial HTTP request', { timeout: 5000 }, async t => {
  const service = await serve();
  t.after(service.shutdown);
  const socket = new WebSocket(service.environment.FWA_SANDBOX_URL);
  await once(socket, 'open');
  const slow = connect(service.port, '127.0.0.1');
  t.after(() => { slow.destroy(); });
  await once(slow, 'connect');
  slow.write('GET /health HTTP/1.1\r\n');
  const finished = Promise.all([once(service.server, 'close'), once(socket, 'close'), once(slow, 'close')]);
  service.drain(100);
  service.drain(60_000);
  await finished;
});

test('an interrupted or corrupt workspace delta cannot change the last committed version', () => {
  const file = join(tempDirectory('delta'), 'workspace.sqlite');
  const original = Buffer.from('previous');
  const replica = new Replica(file, false);
  replica.receive(block(0, original));
  replica.receive(commit(original.length, [hash(original)]));
  replica.acceptReady('Created', 'L1');
  const saved = [...replica.restore()];
  replica.receive(block(0, Buffer.from('changed!')));
  assert.throws(() => [...replica.restore()], /incomplete/);
  assert.throws(() => replica.receive(saved[1]!), /integrity/);
  replica.close();
  const recovered = new Replica(file, true);
  assert.deepEqual([...recovered.restore()], saved);
  recovered.close();
});

test('sandbox addresses reject plaintext, embedded credentials and SSH options', () => {
  for (const address of ['ws://remote.test/realm', 'wss://host/realm?token=x', 'wss://user@host/realm', 'ssh://-v', 'ssh://host extra', 'ssh://host/path']) {
    assert.throws(() => transport(address, token));
  }
  assert.throws(() => transport('wss://example.test/realm', ''), /TOKEN/);
  assert.deepEqual(sshArgs('vm-1').slice(-3), ['--', 'vm-1', 'fwa-sandbox-worker']);
});

test('one host bounds private local realms and frees a slot without losing the conversation', async t => {
  const environment = { FWA_SANDBOX_IDLE_MS: '250', FWA_SANDBOX_LIMIT: '1' };
  const create = () => open(tempDirectory('local-pool'), config, provider, undefined, environment);
  const a = await create();
  t.after(() => a.workspace.terminate());
  await assert.rejects(create(), /capacity exhausted/);
  await sleep(600);
  const b = await create();
  await b.workspace.terminate();
  assert.equal((await a.workspace.fs({ kind: 'MakeDirectory', layer: mainState(a).layer, path: path('/workspace/awake') })).kind, 'DirectoryMade');
});

test('scaling policies target a bounded service or VM group in all three clouds', () => {
  const base = { name: 'workers', region: 'us-west-2', min: 1, max: 8 };
  for (const [kind, fields, flag] of [
    ['ecs', { cluster: 'test' }, '--max-capacity'],
    ['ec2', {}, '--max-size'],
    ['run', { project: 'demo' }, '--max'],
    ['gce', { project: 'demo' }, '--max-num-replicas'],
    ['aca', { subscription: 'sub', group: 'test' }, '--max-replicas'],
    ['vmss', { subscription: 'sub', group: 'test' }, '--body'],
  ] as const) {
    const plan = scalePlan({ ...base, kind, ...fields });
    const args = plan[0]!;
    assert.ok(args.includes(flag));
    const value = args[args.indexOf(flag) + 1]!;
    assert.equal(kind === 'vmss' ? JSON.parse(value).properties.profiles[0].capacity.maximum : value, '8');
    assert.throws(() => scalePlan({ ...base, kind, ...fields, min: 9 }));
    assert.throws(() => scalePlan({ ...base, kind, ...fields, name: '--help' }));
    assert.throws(() => scalePlan({ ...base, kind, ...fields, unknown: 'x' }));
  }
});

test('the SSH worker entry point serves a real confined realm over stdio', async () => {
  const temp = tempDirectory('worker-stdio');
  const options = workspaceOptions(temp, '');
  const { maxFileBytes, maxLayerDepth, pageCacheBytes, chunking, workspaceMount } = options.realm;
  const settings = { workingDirectory: workspaceMount, pageCacheBytes, maxFileBytes, maxLayerDepth, processKillGraceMs: 2000, chunking };
  const entry = join(repoRoot, 'scripts/sandbox-worker.ts');
  const connection = stdioTransport(process.execPath, [entry, '--stdio'], { TMPDIR: temp });
  const start = remoteStarter(connection, options.realm.database, settings, false);
  const first = await RealmClient.open({ ...options, start });
  try {
    assert.equal((await first.workspace.fs({ kind: 'MakeDirectory', layer: first.root, path: path('/workspace') })).kind, 'DirectoryMade');
  } finally {
    await first.workspace.terminate();
  }
  const next = await RealmClient.open({ ...options, start });
  try {
    assert.equal(next.database, 'Opened');
    assert.equal(next.root, first.root);
    assert.equal((await next.workspace.fs({ kind: 'MakeDirectory', layer: next.root, path: path('/workspace/sub') })).kind, 'DirectoryMade');
  } finally {
    await next.workspace.terminate();
  }
});

test('recovery refuses an empty local database and never uploads a local session to a remote host', async () => {
  const directory = tempDirectory('private-placement');
  const opened = await open(directory, config, provider);
  await opened.workspace.terminate();
  await assert.rejects(open(directory, config, provider, undefined, { FWA_SANDBOX_URL: 'ssh://unused' }), /placement changed/);
  truncateSync(join(directory, 'workspace', 'workspace.sqlite'));
  await assert.rejects(open(directory, config, provider), /missing or empty/);
});

for (const placement of ['local', 'remote']) {
  test(`${placement} recovery rejects a different complete database before using it`, async t => {
    const service = placement === 'remote' ? await serve() : undefined;
    if (service) t.after(service.shutdown);
    let connections = 0;
    service?.server.on('upgrade', () => connections++);
    const environment = service?.environment ?? {};
    const a = tempDirectory('original');
    const b = tempDirectory('unrelated');
    const create = (directory: string) => open(directory, config, provider, undefined, environment);
    const first = await create(a);
    await first.workspace.terminate();
    const other = await create(b);
    await other.workspace.terminate();
    const before = connections;
    const original = join(a, 'workspace');
    const saved = join(a, 'saved');
    renameSync(original, saved);
    renameSync(join(b, 'workspace'), original);
    await assert.rejects(first.workspace.fs({ kind: 'Stat', layer: mainState(first).layer, path: target }), /root changed/);
    await assert.rejects(create(a), /root changed/);
    assert.equal(connections, before, 'a mismatched replica must never be uploaded');
    renameSync(original, join(b, 'workspace'));
    renameSync(saved, original);
    const restored = await create(a);
    await restored.workspace.terminate();
  });
}
