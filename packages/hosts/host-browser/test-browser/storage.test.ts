// Storage that runs out on the browser host (7.3, V3): when the browser will
// store no more for an origin, a write fails with that said plainly, not as
// SQLite's "disk I/O error", and the session goes on once there is room. Then
// the tab that holds the session is closed, and another tab opens it whole.
//
// A write that fails part way may or may not have taken effect, so the model is
// told the outcome is unknown (23.2); the reason is in the agent's log.
//
// A browser's quota is its own, and reaching it for real would fill the disk
// of the machine the test runs on. The test makes the browser's refusal
// instead: the realm Worker's synchronous file handles throw the
// QuotaExceededError a full origin throws, for as long as the test says.
//
// Chromium, Firefox or WebKit (FWA_BROWSER), driven by Playwright. The model is scripted.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { call, reply, say } from '@fwa/evals';
import type { Page } from 'playwright';
import { agentWorker, offline, realmWorker, send, settled, startHost, stops, toolResults } from './support.ts';
import type { TestHooks } from './web/hooks.ts';

const host = await startHost({ access: 'relay', agent: 'scripted', provider: 'anthropic', configure: () => undefined, upstream: offline });
after(() => host.close());
const page = await host.open();

const requestCount = (from: Page = page): Promise<number> => agentWorker(from).evaluate(() => (globalThis as unknown as { fwaTest: TestHooks }).fwaTest.requestCount());

/** Makes every write of the realm Worker's file handles fail as a full origin's do, or write again. */
async function full(refuse: boolean): Promise<void> {
  await realmWorker(page).evaluate((refusing) => {
    // A Worker's own type, which this file's library does not declare.
    type Handles = { write: unknown; fwaWrite?: unknown };
    const handles = (globalThis as unknown as { FileSystemSyncAccessHandle: { prototype: Handles } }).FileSystemSyncAccessHandle.prototype;
    handles.fwaWrite ??= handles.write;
    const write = handles.fwaWrite;
    handles.write = refusing
      ? () => {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
      : write;
  }, refuse);
}

test('7.3 on the browser: a write the browser refuses for want of space fails saying so, and the workspace writes again once there is room', { timeout: 180_000 }, async () => {
  const first = await requestCount();
  await send(page, JSON.stringify([reply(call('w1', 'write_file', { path: 'before.txt', content: 'kept' })), reply(say('Written.'))]));
  await settled(page, 1);
  await full(true);
  await send(page, JSON.stringify([reply(call('w2', 'write_file', { path: 'big.txt', content: 'x'.repeat(200_000) })), reply(say('Tried.'))]));
  const tried = await settled(page, 2);
  const refused = await toolResults(page, first + 3);
  assert.match(refused[0] ?? '', /^Error: outcome unknown/, 'a write that failed part way may or may not have happened');
  const reasons = tried.filter((event) => event.kind === 'error').map((event) => JSON.stringify(event['error']));
  assert.ok(
    reasons.some((reason) => reason.includes('the browser will store no more for this site: its storage quota is used up (QuotaExceededError)')),
    `the log says why, plainly: ${reasons.join('; ')}`,
  );
  await full(false);
  await send(
    page,
    JSON.stringify([reply(call('w3', 'write_file', { path: 'after.txt', content: 'room again' }), call('w4', 'read_file', { path: 'before.txt' })), reply(say('Done.'))]),
  );
  const log = await settled(page, 3);
  assert.deepEqual(stops(log), ['Completed', 'Completed', 'Completed']);
  assert.deepEqual(await toolResults(page, first + 5), ['Ok: added /workspace/after.txt', 'Ok: kept']);
});

test('7.3 on the browser: the tab that holds the session is closed, and a second tab opens it with its log and its files', { timeout: 180_000 }, async () => {
  // WebKit ends a context whose last page closes, so a blank page keeps it while the first tab goes.
  const keeper = await host.context.newPage();
  try {
    await page.close();
    // The closed tab's Workers give their database files up a moment after they end; the new tab waits for them.
    const second = await host.open();
    assert.deepEqual(stops(await settled(second, 3)), ['Completed', 'Completed', 'Completed'], 'the log is whole');
    const first = await requestCount(second);
    await send(second, JSON.stringify([reply(call('t1', 'read_file', { path: 'before.txt' }), call('t2', 'read_file', { path: 'after.txt' })), reply(say('Both here.'))]));
    assert.deepEqual(stops(await settled(second, 4)).slice(3), ['Completed']);
    assert.deepEqual(await toolResults(second, first + 1), ['Ok: kept', 'Ok: room again']);
  } finally {
    await keeper.close();
  }
});
