// The hard kill of a WASI tool on the browser host (7.1): a loop in a tool's
// WebAssembly never calls out to the host, so only terminating the realm's
// Worker stops it. Committed files survive, and a new realm runs the tool
// again on them. (M1 tests the same with a Python program.)
//
// Chromium, Firefox or WebKit (FWA_BROWSER), driven by Playwright. The model is scripted.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { call, reply, say } from '@fwa/evals';
import { engineName } from './engine.ts';
import { agentWorker, offline, send, settled, startHost, stops, toolResults } from './support.ts';
import type { TestHooks } from './web/hooks.ts';

const host = await startHost({
  access: 'relay',
  decisions: { kind: 'Off' },
  agent: 'scripted',
  provider: 'anthropic',
  configure: (config) => {
    // Short, so that the tool that will not stop is killed while the test waits.
    config['processLimits'].wallMs = 5_000;
    config['processKillGraceMs'] = 1_000;
  },
  upstream: offline,
});
after(() => host.close());
const page = await host.open();

const requestCount = (): Promise<number> => agentWorker(page).evaluate(() => (globalThis as unknown as { fwaTest: TestHooks }).fwaTest.requestCount());

let realmsStarted = page.workers().filter((worker) => new URL(worker.url(), host.sandbox).pathname === '/realm.js').length;
page.on('worker', (worker) => {
  if (new URL(worker.url(), host.sandbox).pathname === '/realm.js') realmsStarted += 1;
});

// In CI, WebKit had not given up the workspace's files 6 seconds after the Worker running the loop was terminated,
// and the next realm could not open them ("The object is in an invalid state"). See STATUS.
const webkitSkip = engineName === 'webkit' ? 'WebKit does not give up the files of a Worker ended in a WebAssembly loop in time for the next realm (see STATUS)' : false;

test("7.1 on the browser: a WASI tool that will not stop gets the realm's Worker terminated; committed files survive and the tool runs again", { timeout: 180_000, skip: webkitSkip }, async () => {
  const first = await requestCount();
  const before = realmsStarted;
  await send(
    page,
    JSON.stringify([
      reply(call('k1', 'write_file', { path: 'kept.txt', content: 'written before the kill' }), call('k2', 'run_command', { command: 'awk', args: ['BEGIN { while (1) {} }'] })),
      reply(call('k3', 'read_file', { path: 'kept.txt' }), call('k4', 'run_command', { command: 'awk', args: ['BEGIN { print "awk again" }'] })),
      reply(say('The realm came back.')),
    ]),
  );
  const log = await settled(page, 1);
  assert.deepEqual(stops(log), ['Completed']);
  const told = await toolResults(page, first + 1);
  assert.equal(told[0], 'Ok: added /workspace/kept.txt');
  assert.match(told[1] ?? '', /^Error: .*killed/s, 'the model is told the tool was killed');
  const again = await toolResults(page, first + 2);
  assert.equal(again[2], 'Ok: written before the kill', 'no file data was lost');
  assert.equal(again[3], 'Ok: stdout:\nawk again\n', 'a new realm runs the tool again');
  assert.equal(realmsStarted, before + 1, 'the realm was ended by terminating its Worker, and one new Worker reopened the database');
});
