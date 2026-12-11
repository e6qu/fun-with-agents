// Program hooks on a Worker of their own in the browser (H3): the same answers
// as run in place on the agent's Worker, while the agent's Worker goes on; a
// Worker with no answer, or not ready, past a hook's deadline is ended and
// replaced; one that fails answers each hook waiting for it with the reason. The same cases as
// the Node host's hook thread (`host-node/test/hook-thread.test.ts`), through
// the same queue, and a session's own hook that runs to its deadline while
// the test asks the agent's Worker for its log.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { agentWorker, events, offline, send, startHost } from './support.ts';
import type { LoggedEvent } from './support.ts';
import type { HookPlace, HookWorkerTests, TimedAnswer } from './web/hook-worker-agent.ts';

/** The session's own hook: it loops until `deadlines.runHook`, on every message. */
const SESSION_HOOK_DEADLINE_MS = 4000;

const host = await startHost({
  access: 'local-key',
  decisions: { kind: 'Off' },
  agent: 'hook-worker',
  provider: 'anthropic',
  configure: (config) => {
    config['hooks'] = [{ kind: 'Program', name: 'slow-prompt', points: ['UserPromptSubmit'], filter: { tools: { kind: 'Any' }, roles: { kind: 'Any' }, hosts: { kind: 'Any' } }, source: 'for (;;) {}' }];
    config['deadlines']['runHook'] = SESSION_HOOK_DEADLINE_MS;
  },
  upstream: offline,
});
after(() => host.close());
const page: Page = await host.open();

type Asked = readonly (readonly [string, string, number])[];

function run(place: HookPlace, asked: Asked): Promise<TimedAnswer[]> {
  return agentWorker(page).evaluate(([where, hooks]) => (globalThis as unknown as { fwaHookWorker: HookWorkerTests }).fwaHookWorker.run(where, hooks), [place, asked] as const);
}

function together(place: HookPlace, asked: Asked, timerMs: number): Promise<{ readonly answers: TimedAnswer[]; readonly timerAt: number }> {
  return agentWorker(page).evaluate(([where, hooks, ms]) => (globalThis as unknown as { fwaHookWorker: HookWorkerTests }).fwaHookWorker.together(where, hooks, ms), [place, asked, timerMs] as const);
}

const ALLOW = { kind: 'Verdict', verdict: { kind: 'Allow' } };

test('H3 on the browser: a hook on the hook Worker answers as the same hook run in place on the agent\'s Worker, a rewrite with its arguments', { timeout: 120_000 }, async () => {
  const asked: Asked = [
    ['no-rm', 'rm -rf /', 1000],
    ['no-rm', 'ls', 1000],
    ['throws', 'ls', 1000],
    ['garbage', 'ls', 1000],
    ['quote', 'ls', 1000],
    ['slow', 'ls', 100],
    ['missing', 'ls', 1000],
  ];
  const onWorker = await run('worker', asked);
  const inPlace = await run('here', asked);
  asked.forEach(([hook], index) => assert.deepEqual(onWorker[index]?.answer, inPlace[index]?.answer, hook));
  assert.deepEqual(onWorker[0]?.answer, { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'destructive command' } });
  assert.deepEqual(onWorker[4]?.answer, { kind: 'Rewrite', reason: 'quoted', arguments: '{"command":"ls -l"}' });
  assert.deepEqual(onWorker[5]?.answer, { kind: 'TimedOut' });
});

test('H3 on the browser: while a hook runs to its deadline on the hook Worker, a timer of the agent\'s Worker fires on time, and the next hook waits for the first', { timeout: 120_000 }, async () => {
  // The Worker has compiled QuickJS before the hooks are timed.
  assert.deepEqual((await run('worker', [['quick', 'ls', 1000]]))[0]?.answer, ALLOW);

  const { answers, timerAt } = await together(
    'worker',
    [
      ['slow', 'ls', 1500],
      ['quick', 'ls', 1000],
    ],
    50,
  );
  assert.ok(timerAt < 1000, `a timer of 50 ms fired after ${timerAt} ms, while the hook ran`);
  const [slow, quick] = answers;
  assert.deepEqual(slow?.answer, { kind: 'TimedOut' });
  assert.ok((slow?.at ?? 0) >= 1500, `the slow hook answered after ${slow?.at} ms, before its deadline`);
  assert.deepEqual(quick?.answer, ALLOW);
  assert.ok((quick?.at ?? 0) >= (slow?.at ?? Infinity), 'the second hook waited for the first');

  // In place, as on Cloudflare, the same timer waits for the hook: what the Worker changes.
  const inPlace = await together('here', [['slow', 'ls', 1500]], 50);
  assert.deepEqual(inPlace.answers[0]?.answer, { kind: 'TimedOut' });
  assert.ok(inPlace.timerAt >= 1500, `in place, the timer fired after ${inPlace.timerAt} ms, during the hook`);
});

test('H3 on the browser: a hook Worker with no answer past a hook\'s deadline and grace is ended, the hook times out, and the next hook has a new Worker', { timeout: 120_000 }, async () => {
  // The stand-in loops in its own code on "stuck", where no deadline inside it reaches; the grace is 200 ms.
  const [stuck, fine] = await run('stuck', [
    ['stuck', 'ls', 300],
    ['fine', 'ls', 300],
  ]);
  assert.deepEqual(stuck?.answer, { kind: 'TimedOut' });
  assert.ok((stuck?.at ?? 0) >= 490 && (stuck?.at ?? Infinity) < 5000, `the stuck hook was answered after ${stuck?.at} ms`);
  // The stuck Worker still loops unless it was ended: only a new one answers.
  assert.deepEqual(fine?.answer, ALLOW);
});

test('H3 on the browser: a hook Worker that never says it is ready by a hook\'s deadline and grace is ended, the hook times out, and the next hook has a new Worker', { timeout: 120_000 }, async () => {
  // The stand-in's first Worker never says it is ready, as one whose compile of QuickJS never settled would not; the grace is 200 ms.
  // Without the check the hook would wait for ever: it is given up on well after the deadline and grace.
  const first = await Promise.race([run('never-ready', [['fine', 'ls', 300]]), new Promise<'no answer'>((done) => setTimeout(() => done('no answer'), 10_000).unref())]);
  assert.notEqual(first, 'no answer', 'the hook waiting for a Worker that never became ready had no answer within 10 s');
  const [timedOut] = first === 'no answer' ? [] : first;
  assert.deepEqual(timedOut?.answer, { kind: 'TimedOut' });
  assert.ok((timedOut?.at ?? 0) >= 490 && (timedOut?.at ?? Infinity) < 5000, `the hook was answered after ${timedOut?.at} ms`);
  // The Worker that never became ready ticked while the hook waited, and was ended: it ticks no more.
  const ticks = await agentWorker(page).evaluate(() => (globalThis as unknown as { fwaHookWorker: HookWorkerTests }).fwaHookWorker.neverReadyTicks(300));
  assert.ok(ticks.before > 0, 'the Worker that never became ready did not tick while the hook waited');
  assert.equal(ticks.during, 0, 'the Worker that never became ready still runs');
  // Only a new Worker answers.
  assert.deepEqual((await run('never-ready', [['fine', 'ls', 300]]))[0]?.answer, ALLOW);
});

test('H3 on the browser: a hook Worker that fails answers each hook waiting for it with the reason, and the agent\'s Worker goes on', { timeout: 120_000 }, async () => {
  // The shipped hook Worker, handed bytes that are not WebAssembly: it fails as it compiles them.
  const { answers } = await together(
    'broken',
    [
      ['quick', 'ls', 1000],
      ['quick', 'ls', 1000],
    ],
    0,
  );
  assert.equal(answers.length, 2);
  for (const { answer } of answers) {
    const threw = answer as { kind: string; message?: string };
    assert.equal(threw.kind, 'Threw');
    assert.match(threw.message ?? '', /^the hook Worker failed: .*CompileError/);
  }
  // Its error was handled by the agent's Worker, not reported to the page as the agent failing.
  assert.deepEqual((await run('worker', [['quick', 'ls', 1000]]))[0]?.answer, ALLOW);
  assert.deepEqual(
    host.console.filter((line) => line.startsWith('uncaught:')),
    [],
  );
});

test('H3 on the browser: while the session\'s program hook runs to `deadlines.runHook`, the agent\'s Worker answers what it is asked', { timeout: 180_000 }, async () => {
  const slowVerdict = (log: readonly LoggedEvent[]): LoggedEvent | undefined => log.find((event) => event.kind === 'hook_verdict' && JSON.stringify(event['hook']).includes('slow-prompt'));
  await send(page, 'hello');
  const started = Date.now();
  let longest = 0;
  let asked = 0;
  let verdict: LoggedEvent | undefined;
  while (verdict === undefined) {
    if (Date.now() - started > 60_000) throw new Error('the session\'s hook gave no verdict within 60 s');
    const before = Date.now();
    // The log, read in a task of the agent's Worker: it is answered only when that Worker is free.
    verdict = slowVerdict(await events(page));
    longest = Math.max(longest, Date.now() - before);
    asked += 1;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const took = Date.now() - started;
  assert.ok(took >= SESSION_HOOK_DEADLINE_MS - 500, `the hook's verdict came after ${took} ms, before the hook's deadline`);
  assert.ok(longest < 1500, `the agent's Worker took ${longest} ms to answer one of ${asked} reads of its log while the hook ran`);
  assert.deepEqual(verdict['answer'], { kind: 'TimedOut' });
});
