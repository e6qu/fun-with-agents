import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, ToolName, ToolSource, WorkspacePath, textPayload, utf8Decode } from '@fwa/core';
import type { ExecRequest, FsRequest, LayerId, ToolDescriptor } from '@fwa/core';
import { generatePrelude } from '@fwa/codemode';
import type { HostCallRequest } from '@fwa/runtime';
import { NodeWorkspace, confinement } from '../src/index.ts';
import { tempDirectory, workspaceOptions } from './support.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}
const path = (text: string) => must(WorkspacePath.parse(text));
const count = (n: number) => must(Count.parse(n));
const text = (bytes: Uint8Array): string => {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
};

const lookup: ToolDescriptor = {
  name: must(ToolName.parse('lookup')),
  source: must(ToolSource.parse('builtin')),
  description: 'Look something up',
  input: { kind: 'Fields', fields: [{ name: 'q', shape: { kind: 'String' }, presence: 'Required', description: '' }] },
  output: { kind: 'Unknown' },
  access: 'ReadOnly',
  polling: { kind: 'NotPolling' },
  loading: 'Upfront',
};
const prelude = generatePrelude([lookup]);

let execCounter = 0;
function exec(layer: LayerId, program: ExecRequest['program'], limits: Partial<ExecRequest['limits']> = {}): ExecRequest {
  return {
    execution: must(EffectId.parse(`main#${++execCounter}:exec`)),
    layer,
    cwd: path('/workspace'),
    program,
    limits: { wallMs: count(20_000), memoryBytes: count(128 * 1024 * 1024), outputBytes: count(64 * 1024), hostCalls: count(50), ...limits },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 42 },
  };
}

const directory = tempDirectory('realm');
const opened = await NodeWorkspace.open(workspaceOptions(directory, prelude));
const { workspace, root } = opened;
after(() => workspace.terminate());

async function fs(request: FsRequest) {
  return workspace.fs(request);
}

test('the realm starts contained, creates its database and serves file operations', async () => {
  assert.equal(opened.database, 'Created');
  assert.equal((await fs({ kind: 'MakeDirectory', layer: root, path: path('/workspace') })).kind, 'DirectoryMade');
  assert.equal((await fs({ kind: 'MakeDirectory', layer: root, path: path('/.agent') })).kind, 'DirectoryMade');
  assert.equal((await fs({ kind: 'MakeDirectory', layer: root, path: path('/.agent/site-packages') })).kind, 'DirectoryMade');
  const written = await fs({ kind: 'Write', layer: root, path: path('/workspace/hello.txt'), content: textPayload('hello realm'), mode: 'Create' });
  assert.equal(written.kind, 'Written');
  const read = await fs({ kind: 'Read', layer: root, path: path('/workspace/hello.txt'), range: { kind: 'Whole' } });
  assert.ok(read.kind === 'ReadDone');
  assert.equal(text(read.content.bytes), 'hello realm');
});

test('section 11: a process started the way the realm is cannot reach the network, other files, or start processes', () => {
  const probe = join(directory, 'probe.mjs');
  writeFileSync(
    probe,
    `const tries = {
  fetch: () => fetch('https://example.com'),
  socket: async () => { const net = await import('node:net'); await new Promise((ok, no) => { const s = net.connect(443, '93.184.216.34'); s.on('connect', ok); s.on('error', no); }); },
  dns: async () => (await import('node:dns/promises')).lookup('example.com'),
  child: async () => (await import('node:child_process')).execSync('echo hi'),
  worker: async () => new (await import('node:worker_threads')).Worker('1', { eval: true }),
  readOutside: async () => (await import('node:fs')).readFileSync('/etc/hostname'),
  writeOutside: async () => (await import('node:fs')).writeFileSync('/tmp/fwa-escape', 'x'),
  environment: async () => { if (Object.keys(process.env).length > 0) return; throw new Error('empty'); },
};
const out = {};
for (const [name, run] of Object.entries(tries)) { try { await run(); out[name] = 'ALLOWED'; } catch { out[name] = 'denied'; } }
console.log(JSON.stringify(out));`,
  );
  const options = workspaceOptions(directory, prelude);
  const result = spawnSync(process.execPath, [...confinement(options), probe], { env: {}, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    fetch: 'denied',
    socket: 'denied',
    dns: 'denied',
    child: 'denied',
    worker: 'denied',
    readOutside: 'denied',
    writeOutside: 'denied',
    environment: 'denied',
  });
});

test('the realm refuses to start when it is not contained (S6)', async () => {
  const other = tempDirectory('uncontained');
  const options = workspaceOptions(other, prelude);
  // Started without the permission model: the realm must notice and refuse.
  const result = spawnSync(process.execPath, ['--no-warnings', options.realmModule, JSON.stringify(options.realm)], { env: {}, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /"kind":"Fault","detail":"containment: the permission model is not enabled"/);
});

test('JavaScript runs in QuickJS: return value, console output, deterministic clock and randomness', async () => {
  const program = { kind: 'JavaScript' as const, code: 'console.log("hi"); const x: number = 20; return { sum: x + 22, now: Date.now(), r: Math.random() };' };
  const first = await workspace.exec(exec(root, program), () => undefined);
  const second = await workspace.exec(exec(root, program), () => undefined);
  assert.deepEqual(first.end, { kind: 'Exited', code: 0 });
  assert.equal(text(first.stdout), 'hi\n');
  assert.ok(first.value.kind === 'Some' && second.value.kind === 'Some');
  assert.equal(JSON.parse(first.value.value).sum, 42);
  assert.equal(first.value.value, second.value.value, 'the same seed gives the same clock and random values');
});

test('a tool call from code leaves the sandbox as a host call and its result returns to the code', async () => {
  const calls: HostCallRequest[] = [];
  const request = exec(root, { kind: 'JavaScript', code: 'const [a, b] = await Promise.all([tools.lookup({q:"one"}), tools.lookup({q:"two"})]); const found = await tools.search("look"); return { a, b, found: found.length };' });
  const result = await workspace.exec(request, (call) => {
    calls.push(call);
    workspace.hostReturn(request.execution, call.index, { kind: 'Returned', content: textPayload(JSON.stringify({ answer: text(call.args.bytes) })) });
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.deepEqual(calls.map((call) => [call.index, call.tool, text(call.args.bytes)]), [
    [0, 'lookup', '{"q":"one"}'],
    [1, 'lookup', '{"q":"two"}'],
  ]);
  assert.ok(result.value.kind === 'Some');
  assert.deepEqual(JSON.parse(result.value.value), { a: { answer: '{"q":"one"}' }, b: { answer: '{"q":"two"}' }, found: 1 });
});

test('a denied call returns a typed result the code can handle; a failed one throws', async () => {
  const request = exec(root, { kind: 'JavaScript', code: 'const d = await tools.lookup({q:"x"}); let thrown = ""; try { await tools.lookup({q:"y"}); } catch (e) { thrown = e.message; } return { d, thrown };' });
  const result = await workspace.exec(request, (call) => {
    workspace.hostReturn(
      request.execution,
      call.index,
      call.index === 0 ? { kind: 'Denied', denial: { kind: 'ToolNotInManifest', tool: 'lookup' } } : { kind: 'Failed', content: textPayload('it broke') },
    );
  });
  assert.ok(result.value.kind === 'Some');
  const value = JSON.parse(result.value.value);
  assert.equal(value.d.kind, 'Denied');
  assert.match(value.d.reason, /not in this host's manifest/);
  assert.equal(value.thrown, 'it broke');
});

test('S7: each limit ends the process with a reported end', async () => {
  const loop = await workspace.exec(exec(root, { kind: 'JavaScript', code: 'for (;;) {}' }, { wallMs: count(300) }), () => undefined);
  assert.deepEqual(loop.end, { kind: 'LimitExceeded', limit: 'Time' });
  const bomb = await workspace.exec(exec(root, { kind: 'JavaScript', code: 'const a = []; for (;;) a.push(new Array(1e5).fill(1));' }, { memoryBytes: count(16 * 1024 * 1024) }), () => undefined);
  assert.deepEqual(bomb.end, { kind: 'LimitExceeded', limit: 'Memory' });
  const noisy = await workspace.exec(exec(root, { kind: 'JavaScript', code: 'for (;;) console.log("x".repeat(1000));' }, { outputBytes: count(4096) }), () => undefined);
  assert.deepEqual(noisy.end, { kind: 'LimitExceeded', limit: 'Output' });
  assert.equal(noisy.stdout.length, 4096);
  const waiting = await workspace.exec(exec(root, { kind: 'JavaScript', code: 'await tools.lookup({q:"never answered"});' }, { wallMs: count(300) }), () => undefined);
  assert.deepEqual(waiting.end, { kind: 'LimitExceeded', limit: 'Time' });
});

test('Python runs in Pyodide against the same database, and reports what it changed', async () => {
  const result = await workspace.exec(
    exec(root, { kind: 'Python', code: 'import os\nprint(open("hello.txt").read())\nopen("out.txt", "w").write("from python")\nprint(sorted(os.listdir(".")))' }),
    () => undefined,
  );
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), "hello realm\n['hello.txt', 'out.txt']\n");
  assert.deepEqual(result.changes.map((change) => [change.kind, change.path]), [['Added', '/workspace/out.txt']]);
  const read = await fs({ kind: 'Read', layer: root, path: path('/workspace/out.txt'), range: { kind: 'Whole' } });
  assert.ok(read.kind === 'ReadDone');
  assert.equal(text(read.content.bytes), 'from python');
});

test('7.1 and S4: a program that will not stop gets the realm killed; committed files survive and the next request works', async () => {
  // A Python sleep is not interruptible cooperatively; only the hard limit ends it.
  // The time limit is long enough for the interpreter to start and enter the sleep on a busy machine.
  const stuck = await workspace.exec(exec(root, { kind: 'Python', code: 'import time\ntime.sleep(60)' }, { wallMs: count(8_000) }), () => undefined);
  assert.equal(stuck.end.kind, 'Killed');
  const read = await fs({ kind: 'Read', layer: root, path: path('/workspace/out.txt'), range: { kind: 'Whole' } });
  assert.ok(read.kind === 'ReadDone', 'a fresh realm reopened the same database');
  assert.equal(text(read.content.bytes), 'from python');
});
