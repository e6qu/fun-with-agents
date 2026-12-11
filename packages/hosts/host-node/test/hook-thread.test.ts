// Program hooks on a thread of their own (H3): the same answers as where the
// session runs, while the process goes on; a thread that does not answer, or
// does not become ready, past a hook's deadline is ended and replaced; one that
// fails answers each hook that it could not run.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ActorId, HookName, RoleName, ToolName, textPayload } from '@fwa/core';
import type { HookEvent } from '@fwa/core';
import { compileQuickJs } from '@fwa/wasm-tools';
import { HOOK_MEMORY_BYTES, QUICKJS_STACK_BYTES, hooksOnThisThread } from '../src/session/assemble-session.ts';
import { HookThread } from '../src/session/hook-thread.ts';
import { repoRoot } from '../src/session/self-sources.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}

const name = (text: string) => must(HookName.parse(text));
const data = { quickjsPath: join(repoRoot, 'packages/sandbox/wasm-tools/dist/quickjs.wasm'), memoryBytes: HOOK_MEMORY_BYTES, stackBytes: QUICKJS_STACK_BYTES };
const event = (command: string): HookEvent => ({
  point: 'BeforeToolCall',
  agent: must(ActorId.parse('main')),
  role: must(RoleName.parse('lead')),
  invocation: { kind: 'Exec', tool: must(ToolName.parse('shell')), program: { kind: 'Shell', command } },
});

function thread(t: { after: (fn: () => Promise<void>) => void }, script: URL = new URL('../src/session/hook-thread-worker.ts', import.meta.url)): HookThread {
  const made = new HookThread({ script, data });
  t.after(() => made.close());
  return made;
}

test('H3: a hook on the hook thread answers as the same hook run where the session runs, a rewrite with its arguments', async (t) => {
  const sources = [
    { name: name('no-rm'), source: 'return /rm -rf/.test(event.invocation.program.command) ? { kind: "Deny", reason: "destructive command" } : { kind: "Allow" };' },
    { name: name('throws'), source: 'throw new TypeError("boom");' },
    { name: name('garbage'), source: 'return { verdict: "yes" };' },
    { name: name('quote'), source: 'return { kind: "Rewrite", reason: "quoted", arguments: { command: "ls -l" } };' },
    { name: name('slow'), source: 'for (;;) {}' },
  ];
  const threaded = thread(t).runner(sources, 1000);
  const here = hooksOnThisThread(await compileQuickJs(readFileSync(data.quickjsPath)))(sources);
  const asked: readonly [string, string, number][] = [
    ['no-rm', 'rm -rf /', 1000],
    ['no-rm', 'ls', 1000],
    ['throws', 'ls', 1000],
    ['garbage', 'ls', 1000],
    ['quote', 'ls', 1000],
    ['slow', 'ls', 100],
    ['missing', 'ls', 1000],
  ];
  for (const [hook, command, deadlineMs] of asked) {
    assert.deepEqual(await threaded.run(name(hook), event(command), deadlineMs), await here.run(name(hook), event(command), deadlineMs), hook);
  }
  const rewrite = await threaded.run(name('quote'), event('ls'), 1000);
  assert.equal(rewrite.kind, 'Rewrite');
  if (rewrite.kind === 'Rewrite') assert.deepEqual(JSON.parse(new TextDecoder().decode(rewrite.arguments.bytes)), { command: 'ls -l' });
});

test('H3: while a hook runs to its deadline the process goes on, and two configurations\' hooks run one after another', async (t) => {
  const shared = thread(t);
  const slow = shared.runner([{ name: name('slow'), source: 'for (;;) {}' }], 1000);
  const quick = shared.runner([{ name: name('quick'), source: 'return { kind: "Allow" };' }], 1000);
  // The thread has QuickJS before the hooks are timed.
  assert.deepEqual(await quick.run(name('quick'), event('ls'), 1000), { kind: 'Verdict', verdict: { kind: 'Allow' } });

  const started = Date.now();
  const timed = slow.run(name('slow'), event('ls'), 1500).then((answer) => ({ answer, at: Date.now() - started }));
  const after = quick.run(name('quick'), event('ls'), 1000).then((answer) => ({ answer, at: Date.now() - started }));
  const tick = await new Promise<number>((done) => setTimeout(() => done(Date.now() - started), 50));
  assert.ok(tick < 1000, `a timer of 50 ms fired after ${tick} ms, while the hook ran`);
  const [slowAnswer, quickAnswer] = await Promise.all([timed, after]);
  assert.deepEqual(slowAnswer.answer, { kind: 'TimedOut' });
  assert.ok(slowAnswer.at >= 1500, `the slow hook answered after ${slowAnswer.at} ms, before its deadline`);
  assert.deepEqual(quickAnswer.answer, { kind: 'Verdict', verdict: { kind: 'Allow' } });
  assert.ok(quickAnswer.at >= slowAnswer.at, 'the second hook waited for the first');
});

test('H3: a thread with no answer past a hook\'s deadline and grace is ended, the hook times out, and the next hook has a new thread', async (t) => {
  const hooks = thread(t, new URL('./hook-thread-stand-ins/stuck.ts', import.meta.url)).runner([{ name: name('stuck'), source: '' }, { name: name('fine'), source: '' }], 200);
  const started = Date.now();
  assert.deepEqual(await hooks.run(name('stuck'), event('ls'), 300), { kind: 'TimedOut' });
  const took = Date.now() - started;
  // A timer may fire a millisecond early by the wall clock, so the lower bound allows a little.
  assert.ok(took >= 490 && took < 5000, `the stuck hook was answered after ${took} ms`);
  assert.deepEqual(await hooks.run(name('fine'), event('ls'), 300), { kind: 'Verdict', verdict: { kind: 'Allow' } });
});

test('H3: a thread that never says it is ready by a hook\'s deadline and grace is ended, the hook times out, and the next hook has a new thread', async (t) => {
  // [threads started, ticks of the first]: the stand-in's first thread never says it is ready, and ticks until it is ended.
  const starts = new Int32Array(new SharedArrayBuffer(8));
  const withStarts = { ...data, starts };
  const made = new HookThread({ script: new URL('./hook-thread-stand-ins/never-ready.ts', import.meta.url), data: withStarts });
  t.after(() => made.close());
  const hooks = made.runner([{ name: name('fine'), source: '' }], 200);
  const started = Date.now();
  // Without the check the hook would wait for ever: it is given up on well after the deadline and grace.
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const answer = await Promise.race([hooks.run(name('fine'), event('ls'), 300), new Promise<string>((done) => (giveUp = setTimeout(() => done('no answer within 10 s'), 10_000)))]);
  clearTimeout(giveUp);
  const took = Date.now() - started;
  assert.deepEqual(answer, { kind: 'TimedOut' });
  assert.ok(took >= 490 && took < 5000, `the hook was answered after ${took} ms`);
  // The thread that never became ready was ended: it ticks no more.
  const ticks = Atomics.load(starts, 1);
  assert.ok(ticks > 0, 'the first thread ticked while it waited');
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(Atomics.load(starts, 1), ticks, 'the thread that never became ready still runs');
  assert.deepEqual(await hooks.run(name('fine'), event('ls'), 300), { kind: 'Verdict', verdict: { kind: 'Allow' } });
  assert.equal(Atomics.load(starts, 0), 2, 'the next hook ran on a second thread');
});

test('H3: a thread that fails answers each hook waiting for it that it could not run, and closing answers those still waiting', async (t) => {
  const broken = thread(t, new URL('./hook-thread-stand-ins/broken.ts', import.meta.url)).runner([{ name: name('any'), source: '' }], 1000);
  const answers = await Promise.all([broken.run(name('any'), event('ls'), 1000), broken.run(name('any'), event('ls'), 1000)]);
  for (const answer of answers) {
    assert.equal(answer.kind, 'Threw');
    if (answer.kind === 'Threw') assert.match(answer.message, /^the hook thread failed: .*no QuickJS here/);
  }

  const closing = thread(t);
  const waiting = closing.runner([{ name: name('slow'), source: 'for (;;) {}' }], 1000).run(name('slow'), event('ls'), 5000);
  await closing.close();
  assert.deepEqual(await waiting, { kind: 'Threw', message: 'the hook thread was closed' });
});
