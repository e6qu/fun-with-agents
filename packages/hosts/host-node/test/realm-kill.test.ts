// A kill the realm does not act on (design 7.1, 32.5): the shell and the WASI
// tools run synchronously, so a Kill message waits behind them. For a user's
// Ctrl+C (`EndRealm`) the realm client then ends the realm once the grace
// period has passed, as at the hard limit. The realm that comes after holds
// the agent to the same paths and protections as before: ending a realm early
// opens nothing. The agent's kills (`Ask`) leave such a program to its hard
// limit. Python is not of those on Node: the realm reads its input
// from the interpreter's interrupt check, so a kill stops a running program.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, WorkspacePath, textPayload, utf8Decode } from '@fwa/core';
import type { ExecRequest, LayerId } from '@fwa/core';
import { generatePrelude } from '@fwa/codemode';
import { NodeWorkspace } from '../src/index.ts';
import { host, tempDirectory, workspaceOptions } from './support.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error('invalid test value');
  return result.value;
}

const path = (text: string) => must(WorkspacePath.parse(text));
const text = (bytes: Uint8Array): string => {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
};

/** A command the shell cannot hear a kill in: a regular expression that backtracks for far longer than any limit here. */
const UNSTOPPABLE = "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' | grep -E '^(a+)+b$'";

const GRACE_MS = 300;
/**
 * Only the Node realm reads its input while a program runs synchronously, and so hears a kill then. Deno's
 * standard input cannot be read without waiting: there a kill is read once the program ends (7.1).
 */
const HEARS_WHILE_RUNNING = host.name === 'node';
const DENO_HEARS_NOTHING = HEARS_WHILE_RUNNING ? false : 'the Deno realm reads no kill while a program runs';
const EVERYTHING: ExecRequest['access'] = { readable: [path('/')], writable: [path('/workspace'), path('/.agent')], protected: [] };
let executions = 0;

function exec(layer: LayerId, command: string, wallMs: number, access: ExecRequest['access'] = EVERYTHING): ExecRequest {
  return {
    execution: must(EffectId.parse(`main#${++executions}:exec`)),
    layer,
    cwd: path('/workspace'),
    program: { kind: 'Shell', command },
    access,
    limits: { wallMs: must(Count.parse(wallMs)), memoryBytes: must(Count.parse(128 * 1024 * 1024)), outputBytes: must(Count.parse(64 * 1024)), hostCalls: must(Count.parse(0)) },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 42 },
  };
}

const opened = await NodeWorkspace.open(workspaceOptions(tempDirectory('realm-kill'), generatePrelude([]), { hardKillGraceMs: GRACE_MS }));
const { workspace, root } = opened;
after(() => workspace.terminate());
// A new workspace is empty: the directory the commands run in is made first.
assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path('/workspace') })).kind, 'DirectoryMade');

test('7.1, 32.5: a user\'s stop the shell cannot hear ends the realm after the grace period, long before the time limit; the next program runs', async () => {
  const request = exec(root, UNSTOPPABLE, 120_000);
  const started = Date.now();
  const running = workspace.exec(request, () => undefined);
  // Long enough for the realm to start and the command to begin backtracking.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  workspace.kill(request.execution, 'EndRealm');
  const result = await running;
  const took = Date.now() - started;
  assert.equal(result.end.kind, 'Killed', JSON.stringify(result.end));
  assert.ok(took < 30_000, `the kill took ${took} ms, which is the time limit's order, not the grace period's`);
  const next = await workspace.exec(exec(root, 'echo again', 10_000), () => undefined);
  assert.deepEqual(next.end, { kind: 'Exited', code: 0 });
  assert.equal(text(next.stdout), 'again\n');
});

test('7.1, L1, 32.5: after a realm was ended by a user\'s stop, an agent\'s program is held to its own paths and protected files as before', async () => {
  for (const directory of ['/workspace/pub', '/workspace/pub/out', '/workspace/private']) {
    assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path(directory) })).kind, 'DirectoryMade');
  }
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path('/workspace/private/key'), content: textPayload('secret'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path('/workspace/pub/out/locked'), content: textPayload('kept'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');

  // A stuck program stopped as a terminal's is: the realm ends after the grace period.
  const stuck = exec(root, UNSTOPPABLE, 120_000);
  const running = workspace.exec(stuck, () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  workspace.kill(stuck.execution, 'EndRealm');
  assert.equal((await running).end.kind, 'Killed');

  const access: ExecRequest['access'] = { readable: [path('/workspace/pub')], writable: [path('/workspace/pub/out')], protected: [{ kind: 'Project', root: path('/workspace'), readOnly: ['pub/out/locked'] }] };
  const attempts = [
    ['cat /workspace/private/key', 'a path it may not read'],
    ['echo x > /workspace/private/new', 'a path it may not write'],
    ['echo x > /workspace/pub/out/locked', 'a protected file'],
    ['rm /workspace/pub/out/locked', 'a protected file'],
  ] as const;
  for (const [command, what] of attempts) {
    const result = await workspace.exec(exec(root, command, 10_000, access), () => undefined);
    assert.notDeepEqual(result.end, { kind: 'Exited', code: 0 }, `${what} is refused: ${command}`);
  }
  const allowed = await workspace.exec(exec(root, 'echo made > /workspace/pub/out/result', 10_000, access), () => undefined);
  assert.deepEqual(allowed.end, { kind: 'Exited', code: 0 }, text(allowed.stderr));
  const key = await workspace.fs({ kind: 'Read', layer: root, path: path('/workspace/private/key'), range: { kind: 'Whole' } });
  assert.ok(key.kind === 'ReadDone' && text(key.content.bytes) === 'secret');
  const locked = await workspace.fs({ kind: 'Read', layer: root, path: path('/workspace/pub/out/locked'), range: { kind: 'Whole' } });
  assert.ok(locked.kind === 'ReadDone' && text(locked.content.bytes) === 'kept', 'the protected file is as it was');
  const missing = await workspace.fs({ kind: 'Stat', layer: root, path: path('/workspace/private/new') });
  assert.notEqual(missing.kind, 'Statted', 'nothing was written where the program may not write');
});

test('7.1, 32.5: an agent\'s kill of a program the shell cannot hear leaves it to its hard limit, and ends no realm early', async () => {
  const wallMs = 2_500;
  const request = exec(root, UNSTOPPABLE, wallMs);
  const started = Date.now();
  const running = workspace.exec(request, () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 500));
  workspace.kill(request.execution, 'Ask');
  const result = await running;
  const took = Date.now() - started;
  assert.equal(result.end.kind, 'Killed', JSON.stringify(result.end));
  assert.ok(took >= wallMs, `the program ended after ${took} ms, before its time limit of ${wallMs} ms`);
  assert.deepEqual((await workspace.exec(exec(root, 'echo again', 10_000), () => undefined)).end, { kind: 'Exited', code: 0 });
});

test('32.5: a stop of a program that has ended, or was never asked for, ends no realm', async () => {
  const done = exec(root, 'echo done', 10_000);
  assert.deepEqual((await workspace.exec(done, () => undefined)).end, { kind: 'Exited', code: 0 });
  workspace.kill(done.execution, 'EndRealm');
  workspace.kill(must(EffectId.parse('main#999999:exec')), 'EndRealm');
  // A program that runs across the grace period after those kills is not ended by them.
  const started = Date.now();
  const slow = await workspace.exec(exec(root, 'seq 1 3000000 | wc -l', 60_000), () => undefined);
  const took = Date.now() - started;
  assert.deepEqual(slow.end, { kind: 'Exited', code: 0 }, text(slow.stderr));
  assert.equal(text(slow.stdout).trim(), '3000000');
  assert.ok(took > GRACE_MS * 2, `the program ran for ${took} ms, past the grace period`);
});

test('7.1: a kill that comes after its program ended is not kept: the same execution asked for again runs', async () => {
  const request = exec(root, 'echo first', 10_000);
  assert.deepEqual((await workspace.exec(request, () => undefined)).end, { kind: 'Exited', code: 0 });
  workspace.kill(request.execution, 'Ask');
  // A replay asks for the same execution again: a kill of the run before it is not this run's.
  const again = await workspace.exec({ ...request, program: { kind: 'Shell', command: 'echo again' } }, () => undefined);
  assert.deepEqual(again.end, { kind: 'Exited', code: 0 }, JSON.stringify(again.end));
  assert.equal(text(again.stdout), 'again\n');
});

test('7.1: a kill of a Python program as its interpreter starts ends it, and is not kept for a later run of the same execution', async () => {
  const python = (code: string): ExecRequest => ({ ...exec(root, '', 20_000), program: { kind: 'Python', code } });
  // A Python program is shown the site-packages directory, which must exist.
  for (const directory of ['/.agent', '/.agent/site-packages']) {
    assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path(directory) })).kind, 'DirectoryMade');
  }
  const request = python('print("first")');
  const running = workspace.exec(request, () => undefined);
  // The interpreter takes far longer than this to start: the kill is read once it has, and the program does not run
  // (on Node; on Deno it is read once the program has ended).
  await new Promise((resolve) => setTimeout(resolve, 300));
  workspace.kill(request.execution, 'Ask');
  const first = await running;
  if (HEARS_WHILE_RUNNING) {
    assert.deepEqual(first.end, { kind: 'Killed', detail: 'the run was stopped' }, text(first.stderr));
    assert.equal(text(first.stdout), '');
  } else {
    assert.deepEqual(first.end, { kind: 'Exited', code: 0 }, text(first.stderr));
  }
  const again = await workspace.exec({ ...request, program: { kind: 'Python', code: 'print("again")' } }, () => undefined);
  assert.deepEqual(again.end, { kind: 'Exited', code: 0 }, JSON.stringify(again.end));
  assert.equal(text(again.stdout), 'again\n');
});

// Python runs synchronously on the realm's thread, so the realm reads the requests sent meanwhile from
// inside the interpreter's interrupt check, and acts on a kill among them (7.1). These run in a realm of
// their own with a hard kill far off, so that a run which ends promptly was stopped by the realm itself.
const pythonOpened = await NodeWorkspace.open(workspaceOptions(tempDirectory('realm-kill-python'), generatePrelude([]), { hardKillGraceMs: 120_000 }));
const pythonRealm = pythonOpened.workspace;
after(() => pythonRealm.terminate());
for (const directory of ['/workspace', '/.agent', '/.agent/site-packages']) {
  assert.equal((await pythonRealm.fs({ kind: 'MakeDirectory', layer: pythonOpened.root, path: path(directory) })).kind, 'DirectoryMade');
}
const pythonIn = (code: string, wallMs: number): ExecRequest => ({ ...exec(pythonOpened.root, '', wallMs), program: { kind: 'Python', code } });
const BUSY_LOOP = 'print("started", flush=True)\nwhile True: pass';

/** How long the interpreter takes to start and end an empty program here, so that a later program is surely running. */
async function pythonStartMs(): Promise<number> {
  const started = Date.now();
  const idle = await pythonRealm.exec(pythonIn('pass', 60_000), () => undefined);
  assert.deepEqual(idle.end, { kind: 'Exited', code: 0 }, text(idle.stderr));
  return Date.now() - started;
}

test('7.1: an agent\'s kill stops a running Python busy loop promptly, reported as killed; the same realm runs the next program', { timeout: 90_000, skip: DENO_HEARS_NOTHING }, async () => {
  const startMs = await pythonStartMs();
  const request = pythonIn(BUSY_LOOP, 120_000);
  const running = pythonRealm.exec(request, () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 2 * startMs + 1_000));
  const killedAt = Date.now();
  pythonRealm.kill(request.execution, 'Ask');
  const result = await running;
  const took = Date.now() - killedAt;
  assert.deepEqual(result.end, { kind: 'Killed', detail: 'the run was stopped' }, text(result.stderr));
  assert.equal(text(result.stdout), 'started\n', 'the program was running when the kill came');
  assert.ok(took < 5_000, `the kill took ${took} ms`);
  const next = await pythonRealm.exec(pythonIn('print("again")', 60_000), () => undefined);
  assert.deepEqual(next.end, { kind: 'Exited', code: 0 }, text(next.stderr));
  assert.equal(text(next.stdout), 'again\n');
});

test('7.1: what is sent while a Python program runs is handled after it, in order: a program asked for and then killed meanwhile does not run', { timeout: 90_000, skip: DENO_HEARS_NOTHING }, async () => {
  const startMs = await pythonStartMs();
  const busy = pythonIn(BUSY_LOOP, 120_000);
  const running = pythonRealm.exec(busy, () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 2 * startMs + 1_000));
  // Sent while the loop runs: a program, a file written, the kill of that program, then the kill of the loop.
  const queued = pythonIn('open("/workspace/queued", "w").write("ran")', 60_000);
  const next = pythonRealm.exec(queued, () => undefined);
  const written = pythonRealm.fs({ kind: 'Write', layer: pythonOpened.root, path: path('/workspace/meanwhile'), content: textPayload('written'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
  // The client sends a request once it has found its realm, a few turns later than a kill: these come after.
  await new Promise((resolve) => setTimeout(resolve, 50));
  pythonRealm.kill(queued.execution, 'Ask');
  pythonRealm.kill(busy.execution, 'Ask');
  assert.deepEqual((await running).end, { kind: 'Killed', detail: 'the run was stopped' });
  assert.equal((await written).kind, 'Written');
  const after = await next;
  assert.deepEqual(after.end, { kind: 'Killed', detail: 'the run was stopped' }, text(after.stderr));
  const stat = await pythonRealm.fs({ kind: 'Stat', layer: pythonOpened.root, path: path('/workspace/queued') });
  assert.notEqual(stat.kind, 'Statted', 'the program killed before its turn did not run');
});

test('7.1: a Python busy loop ends at its own time limit, in the realm, long before the hard kill; the same realm runs the next program', { timeout: 90_000 }, async () => {
  const wallMs = 3 * (await pythonStartMs()) + 3_000;
  const started = Date.now();
  const result = await pythonRealm.exec(pythonIn(BUSY_LOOP, wallMs), () => undefined);
  const took = Date.now() - started;
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Time' }, text(result.stderr));
  assert.equal(text(result.stdout), 'started\n');
  assert.ok(took < wallMs + 5_000, `the program ended ${took - wallMs} ms after its limit`);
  const next = await pythonRealm.exec(pythonIn('print("again")', 60_000), () => undefined);
  assert.deepEqual(next.end, { kind: 'Exited', code: 0 }, text(next.stderr));
});

test('7.1: an agent\'s kill stops a running JavaScript busy loop promptly, reported as killed', { timeout: 60_000, skip: DENO_HEARS_NOTHING }, async () => {
  const request: ExecRequest = { ...exec(pythonOpened.root, '', 120_000), program: { kind: 'JavaScript', code: 'for (;;) {}' } };
  const running = pythonRealm.exec(request, () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const killedAt = Date.now();
  pythonRealm.kill(request.execution, 'Ask');
  const result = await running;
  assert.deepEqual(result.end, { kind: 'Killed', detail: 'the run was stopped' }, text(result.stderr));
  assert.ok(Date.now() - killedAt < 5_000, `the kill took ${Date.now() - killedAt} ms`);
});

for (const mode of ['Ask', 'EndRealm'] as const) {
  test(`7.1: ${mode} before dispatch prevents writes even when a realm has to wake`, async () => {
    const local = await NodeWorkspace.open(workspaceOptions(tempDirectory('cancel-wake'), ''));
    const ws = local.workspace;
    try {
      await ws.fs({ kind: 'MakeDirectory', layer: local.root, path: path('/workspace') });
      for (const wake of [false, true]) {
        if (wake) await ws.terminate();
        const file = path('/workspace/' + (wake ? 'cold' : 'warm'));
        const request = exec(local.root, 'echo late > ' + file, 10_000);
        let starts = 0;
        const running = ws.exec(request, () => assert.fail(), { trace: { kind: 'None' }, started: () => { starts++; } });
        ws.kill(request.execution, mode);
        const result = await running;
        assert.equal(result.end.kind, 'Killed');
        assert.equal(starts, 0);
        const check = () => ws.fs({ kind: 'Stat', layer: local.root, path: file });
        assert.notEqual((await check()).kind, 'Statted');
        // Replay with the same execution ID must still work.
        assert.deepEqual((await ws.exec(request, () => assert.fail())).end, { kind: 'Exited', code: 0 });
        assert.equal((await check()).kind, 'Statted');
      }
    } finally {
      await ws.terminate();
    }
  });
}
