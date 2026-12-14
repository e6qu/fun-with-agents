// The realm, on whichever of the two runtimes runs this file. What is particular
// to a runtime, its containment, is tested in `test-node/containment.test.ts`
// and `test-deno/containment.test.ts`, each run by its own runtime only.

import assert from 'node:assert/strict';
import { truncateSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, ToolName, ToolSource, WorkspacePath, jsonPayload, textPayload, utf8Decode } from '@fwa/core';
import type { ExecRequest, FsRequest, LayerId, ToolDescriptor } from '@fwa/core';
import { generatePrelude } from '@fwa/codemode';
import type { HostCallRequest } from '@fwa/ports';
import { NodeWorkspace } from '../src/index.ts';
import { realmLockFiles } from '../src/realm/realm-lock.ts';
import { processLockHeld } from '../src/sandbox/process-lock.ts';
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
const EVERYTHING: ExecRequest['access'] = { readable: [path('/')], writable: [path('/workspace'), path('/.agent')], protected: [] };
function exec(layer: LayerId, program: ExecRequest['program'], limits: Partial<ExecRequest['limits']> = {}, access: ExecRequest['access'] = EVERYTHING): ExecRequest {
  return {
    execution: must(EffectId.parse(`main#${++execCounter}:exec`)),
    layer,
    cwd: path('/workspace'),
    program,
    access,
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
  const written = await fs({ kind: 'Write', layer: root, path: path('/workspace/hello.txt'), content: textPayload('hello realm'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
  assert.equal(written.kind, 'Written');
  const read = await fs({ kind: 'Read', layer: root, path: path('/workspace/hello.txt'), range: { kind: 'Whole' } });
  assert.ok(read.kind === 'ReadDone');
  assert.equal(text(read.content.bytes), 'hello realm');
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
    workspace.hostReturn(request.execution, call.index, call.index, { kind: 'Returned', content: jsonPayload(JSON.stringify({ answer: text(call.args.bytes) })) });
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.deepEqual(calls.map((call) => [call.index, call.tool, text(call.args.bytes)]), [
    [0, 'lookup', '{"q":"one"}'],
    [1, 'lookup', '{"q":"two"}'],
  ]);
  assert.ok(result.value.kind === 'Some');
  assert.deepEqual(JSON.parse(result.value.value), { a: { answer: '{"q":"one"}' }, b: { answer: '{"q":"two"}' }, found: 1 });
});

test('K4: a program waiting its turn behind another is reported started only when it starts to run', async () => {
  const order: string[] = [];
  const first = exec(root, { kind: 'JavaScript', code: 'return await tools.lookup({q:"held"});' });
  let answerFirst = (): void => {};
  const asked = new Promise<void>((resolve) => {
    answerFirst = resolve;
  });
  const running = workspace.exec(
    first,
    () => {
      order.push('first asks');
      // Held: the first program waits for its tool call, and the second waits its turn behind it.
      void asked.then(() => workspace.hostReturn(first.execution, 0, 0, { kind: 'Returned', content: jsonPayload('"done"') }));
    },
    { trace: { kind: 'None' }, started: () => order.push('first started') },
  );
  const second = workspace.exec(exec(root, { kind: 'JavaScript', code: 'return 2;' }), () => undefined, { trace: { kind: 'None' }, started: () => order.push('second started') });
  while (!order.includes('first asks')) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(order, ['first started', 'first asks'], 'the second has not started while the first runs');
  answerFirst();
  assert.deepEqual((await running).end, { kind: 'Exited', code: 0 });
  assert.deepEqual((await second).end, { kind: 'Exited', code: 0 });
  assert.deepEqual(order, ['first started', 'first asks', 'second started']);
});

test('a denied call returns a typed result the code can handle; a failed one throws', async () => {
  const request = exec(root, { kind: 'JavaScript', code: 'const d = await tools.lookup({q:"x"}); let thrown = ""; try { await tools.lookup({q:"y"}); } catch (e) { thrown = e.message; } return { d, thrown };' });
  const result = await workspace.exec(request, (call) => {
    workspace.hostReturn(
      request.execution,
      call.index,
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

test('T6: results reach a program in the order the agent recorded them, whatever order they arrive in', async () => {
  // Which call a program makes next can depend on which result it was given first. The order is
  // the agent's, so a replay after a crash makes the same calls in the same order.
  const code =
    'await Promise.all([tools.lookup({q:"slow"}).then(() => tools.lookup({q:"after-slow"})), tools.lookup({q:"fast"}).then(() => tools.lookup({q:"after-fast"}))]); return 1;';
  const run = async (arrival: readonly number[]) => {
    const request = exec(root, { kind: 'JavaScript', code });
    const made: string[] = [];
    const answer = (index: number, order: number) => workspace.hostReturn(request.execution, index, order, { kind: 'Returned', content: jsonPayload('"r"') });
    const result = await workspace.exec(request, (call) => {
      made.push(text(call.args.bytes));
      // The agent recorded the fast call's result first: call 1 is result 0, call 0 is result 1.
      if (call.index === 1) for (const index of arrival) answer(index, index === 1 ? 0 : 1);
      if (call.index >= 2) answer(call.index, call.index);
    });
    assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
    return made.slice(2);
  };
  const inOrder = await run([1, 0]);
  const reversed = await run([0, 1]);
  assert.deepEqual(inOrder, ['{"q":"after-fast"}', '{"q":"after-slow"}']);
  assert.deepEqual(reversed, inOrder, 'the arrival order does not matter');
});

test('S7: output cut off at the limit is reported even when the program then ends normally', async () => {
  const result = await workspace.exec(exec(root, { kind: 'JavaScript', code: 'console.log("x".repeat(5000)); return 1;' }, { outputBytes: count(1000) }), () => undefined);
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Output' });
  assert.equal(result.stdout.length, 1000);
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

test('a Python program asked to start outside the directory it sees as /workspace is not run (7.2)', async () => {
  for (const cwd of ['/', '/workspacex', '/.agent']) {
    const request = { ...exec(root, { kind: 'Python', code: 'open("/workspace/started", "w").write("ran")' }), cwd: path(cwd) };
    const result = await workspace.exec(request, () => undefined);
    assert.deepEqual(result.end, { kind: 'Killed', detail: `the working directory ${cwd} is outside /workspace, which a Python program sees as /workspace` });
    assert.deepEqual(result.changes, []);
  }
  assert.equal((await fs({ kind: 'Stat', layer: root, path: path('/workspace/started') })).kind, 'FsFailed');
});

test('L1: a Python program sees and writes only the paths its agent may', async () => {
  for (const directory of ['/workspace/pub', '/workspace/pub/out', '/workspace/private']) {
    assert.equal((await fs({ kind: 'MakeDirectory', layer: root, path: path(directory) })).kind, 'DirectoryMade');
  }
  assert.equal((await fs({ kind: 'Write', layer: root, path: path('/workspace/pub/readme'), content: textPayload('public'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  assert.equal((await fs({ kind: 'Write', layer: root, path: path('/workspace/private/key'), content: textPayload('secret'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  const code = [
    'import os',
    'def attempt(run):',
    '    try:',
    '        return run()',
    '    except OSError as error:',
    '        return type(error).__name__',
    'print(open("/workspace/pub/readme").read())',
    'print(attempt(lambda: open("/workspace/private/key").read()))',
    'print(attempt(lambda: open("/workspace/hello.txt").read()))',
    'print(sorted(os.listdir("/workspace")))',
    'print(attempt(lambda: open("/workspace/pub/readme", "w").write("x")))',
    'print(attempt(lambda: open("/workspace/private/new", "w").write("x")))',
    'print(attempt(lambda: os.remove("/workspace/pub/readme")))',
    'print(open("/workspace/pub/out/result", "w").write("made"))',
  ].join('\n');
  const access = { readable: [path('/workspace/pub')], writable: [path('/workspace/pub/out')], protected: [] };
  const result = await workspace.exec(exec(root, { kind: 'Python', code }, {}, access), () => undefined);
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  const lines = text(result.stdout).trim().split('\n');
  assert.equal(lines[0], 'public');
  assert.equal(lines[1], 'FileNotFoundError', 'a path outside what it may read does not exist for it');
  assert.equal(lines[2], 'FileNotFoundError');
  assert.equal(lines[3], "['pub']", 'a directory on the way lists only what leads somewhere readable');
  assert.notEqual(lines[4], '1', 'a readable path outside its write scope cannot be written');
  assert.match(lines[4] ?? '', /Error$/);
  assert.match(lines[5] ?? '', /Error$/);
  assert.match(lines[6] ?? '', /Error$/);
  assert.equal(lines[7], '4');
  assert.deepEqual(result.changes.map((change) => [change.kind, change.path]), [['Added', '/workspace/pub/out/result']]);
  const untouched = await fs({ kind: 'Read', layer: root, path: path('/workspace/pub/readme'), range: { kind: 'Whole' } });
  assert.ok(untouched.kind === 'ReadDone');
  assert.equal(text(untouched.content.bytes), 'public');
});

test('7.1 and S4: a program that will not stop gets the realm killed; committed files survive and the next request works', async () => {
  // Nothing in the realm can interrupt a WASI tool: only the hard limit ends it.
  const stuck = await workspace.exec(exec(root, { kind: 'Shell', command: "awk 'BEGIN { while (1) {} }'" }, { wallMs: count(8_000) }), () => undefined);
  assert.equal(stuck.end.kind, 'Killed');
  const read = await fs({ kind: 'Read', layer: root, path: path('/workspace/out.txt'), range: { kind: 'Whole' } });
  assert.ok(read.kind === 'ReadDone', 'a fresh realm reopened the same database');
  assert.equal(text(read.content.bytes), 'from python');
});

test('S7: a program that waits its turn has its whole time once it starts', async () => {
  const other = tempDirectory('realm-queue');
  const queued = await NodeWorkspace.open(workspaceOptions(other, prelude, { hardKillGraceMs: 100 }));
  try {
    // The first program uses three seconds. The second waits behind it for longer than its own limit and grace.
    const first = queued.workspace.exec(exec(queued.root, { kind: 'JavaScript', code: 'for (;;) {}' }, { wallMs: count(3_000) }), () => undefined);
    const second = queued.workspace.exec(exec(queued.root, { kind: 'JavaScript', code: 'let n = 0; for (let i = 0; i < 2e6; i++) n += i; return n;' }, { wallMs: count(1_500) }), () => undefined);
    assert.deepEqual((await first).end, { kind: 'LimitExceeded', limit: 'Time' });
    assert.deepEqual((await second).end, { kind: 'Exited', code: 0 }, 'it was not ended for the time it spent waiting');
  } finally {
    await queued.workspace.terminate();
  }
});

// Count each launch, even a process that ends before the replies arrive.
// The workspace lock tells us independently whether a realm is still alive.
async function countedWorkspace(name: string) {
  const options = workspaceOptions(tempDirectory(name), prelude);
  const lock = realmLockFiles(options.realm.database).lock;
  let starts = 0;
  const opened = await NodeWorkspace.open({
    ...options,
    host: {
      ...options.host,
      confinement: (realm) => {
        starts++;
        return options.host.confinement(realm);
      },
    },
  });
  return { ...opened, starts: () => starts, alive: () => processLockHeld(lock) };
}

test('requests made together after the realm ended are served by one new realm', async () => {
  const restarted = await countedWorkspace('realm-restart');
  try {
    assert.equal(restarted.starts(), 1);
    assert.ok(restarted.alive());
    await restarted.workspace.terminate();
    assert.ok(!restarted.alive());
    const stat = () => restarted.workspace.fs({ kind: 'Stat', layer: restarted.root, path: path('/') });
    const replies = await Promise.all([stat(), stat(), stat()]);
    assert.deepEqual(replies.map((reply) => reply.kind), ['Statted', 'Statted', 'Statted']);
    assert.equal(restarted.starts(), 2, 'one restart for all waiting requests');
    assert.ok(restarted.alive());
  } finally {
    await restarted.workspace.terminate();
  }
});

test('K1: telling an ended realm to kill a program, or a result for one, starts no new realm', async () => {
  const ended = await countedWorkspace('realm-ended');
  try {
    await ended.workspace.terminate();
    assert.ok(!ended.alive());
    const execution = must(EffectId.parse(`main#${++execCounter}:exec`));
    ended.workspace.kill(execution, 'EndRealm');
    ended.workspace.hostReturn(execution, 0, 0, { kind: 'Returned', content: jsonPayload('"r"') });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(ended.starts(), 1, 'a realm that has ended runs no program to tell');
    assert.ok(!ended.alive());
  } finally {
    await ended.workspace.terminate();
  }
});

test('the realm opens a workspace database larger than one read can hold, without reading it whole (the filesystem is never held in memory)', async () => {
  const other = tempDirectory('realm-large');
  const first = await NodeWorkspace.open(workspaceOptions(other, prelude));
  try {
    assert.equal((await first.workspace.fs({ kind: 'MakeDirectory', layer: first.root, path: path('/workspace') })).kind, 'DirectoryMade');
    const written = await first.workspace.fs({ kind: 'Write', layer: first.root, path: path('/workspace/kept.txt'), content: textPayload('kept'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
    assert.equal(written.kind, 'Written');
  } finally {
    await first.workspace.terminate();
  }
  // Past 2 GiB, where reading the file whole throws. Sparse, so it costs no disk; SQLite takes its size from the header.
  truncateSync(join(other, 'workspace.sqlite'), 2 ** 31 + 4096);
  const reopened = await NodeWorkspace.open(workspaceOptions(other, prelude));
  try {
    assert.equal(reopened.database, 'Opened');
    const read = await reopened.workspace.fs({ kind: 'Read', layer: reopened.root, path: path('/workspace/kept.txt'), range: { kind: 'Whole' } });
    assert.ok(read.kind === 'ReadDone');
    assert.equal(text(read.content.bytes), 'kept');
  } finally {
    await reopened.workspace.terminate();
  }
});
