// M1 on the browser host (design 14, 7.3): the agent in a Worker on the app
// origin edits files in a workspace that is a Worker on the sandbox origin,
// answers from /self, and comes back from the ways a browser ends things: the
// realm's Worker terminated, the page reloaded, the agent's Worker failing.
//
// Chromium, Firefox or WebKit (FWA_BROWSER), driven by Playwright. The model is scripted and the network beyond
// the relay is a function of this file; everything else is the host as it is
// served.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { call, reply, say } from '@fwa/evals';
import { engineName } from './engine.ts';
import { agentWorker, logWhen, realmWorker, send, settled, shown, startHost, stops, toolResults } from './support.ts';
import type { TestHooks } from './web/hooks.ts';

/** The network beyond the relay: one host, which answers `/slow` only when the test lets it. */
const asked: string[] = [];
const held: (() => void)[] = [];
const upstream: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  asked.push(new URL(request.url).pathname);
  if (new URL(request.url).pathname.startsWith('/slow')) await new Promise<void>((resolve) => held.push(resolve));
  return new Response('fetched', { status: 200, headers: { 'content-type': 'text/plain' } });
};

const host = await startHost({
  access: 'relay',
  decisions: { kind: 'Off' },
  agent: 'scripted',
  provider: 'anthropic',
  configure: (config) => {
    // Short, so that the program that will not stop is killed while the test waits.
    config['processLimits'].wallMs = 5_000;
    config['processKillGraceMs'] = 1_000;
    config['egress'].rules.push({ id: 'slow', roles: ['lead'], host: 'slow.example.org', methods: ['GET'], pathPrefix: '/' });
  },
  upstream,
});
after(async () => {
  for (const release of held) release();
  await host.close();
});
const page = await host.open();

/** How many requests the model has had from the agent's Worker that runs now. */
const requestCount = (): Promise<number> => agentWorker(page).evaluate(() => (globalThis as unknown as { fwaTest: TestHooks }).fwaTest.requestCount());
/** How many times the page has started a Worker for the realm. */
let realmsStarted = page.workers().filter((worker) => new URL(worker.url(), host.sandbox).pathname === '/realm.js').length;
page.on('worker', (worker) => {
  if (new URL(worker.url(), host.sandbox).pathname === '/realm.js') realmsStarted += 1;
});

test('M1 on the browser: the agent edits files in its sandbox, and the web client shows the session over messages (7.3, 21.4)', { timeout: 180_000 }, async () => {
  // The build and the host are in the tooltip of the connection, at the left of the status bar.
  assert.match((await page.locator('#status-connection [role="tooltip"]').textContent()) ?? '', /^v\S+ · [0-9a-z]+ · browser$/);
  assert.equal(new URL(page.url()).hash.includes('secret'), false, 'what was given in the address is taken out of it');
  const first = await requestCount();
  await send(
    page,
    JSON.stringify([
      reply(say('Creating the file.'), call('c1', 'write_file', { path: 'notes.txt', content: 'hello' })),
      reply(call('c2', 'edit_file', { path: 'notes.txt', old_text: 'hello', new_text: 'hello world' }), call('c3', 'read_file', { path: '/workspace/notes.txt' })),
      reply(say('Done with the notes.')),
    ]),
  );
  const log = await settled(page, 1);
  assert.deepEqual(stops(log), ['Completed']);
  assert.deepEqual(await toolResults(page, first + 2), ['Ok: added /workspace/notes.txt', 'Ok: modified /workspace/notes.txt (1 replacement)', 'Ok: hello world']);
  // The views are the web client's own, fed by the client protocol over messages instead of HTTP.
  await page.locator('#items .msg-agent', { hasText: 'Done with the notes.' }).waitFor({ timeout: 30_000 });
  // The agent tree is drawn on its own frame after the conversation: wait for its state rather than read it once.
  await page.locator('#view-agents [role="treeitem"][aria-selected="true"] > .fwa-tree-row', { hasText: ', Completed' }).waitFor({ timeout: 30_000 });
});

test('M1 on the browser: the agent answers questions about its own build from /self (section 16)', { timeout: 180_000 }, async () => {
  const first = await requestCount();
  await send(
    page,
    JSON.stringify([
      reply(call('s1', 'self_describe', {}), call('s2', 'read_file', { path: '/self/manifest.json' }), call('s3', 'glob', { base: '/self/src', pattern: 'agent/core/src/agent/agent*.ts' }), call('s4', 'read_file', { path: '/self/src/hosts/host-browser/src/web/agent.ts', limit: 2 })),
      reply(say('I am fun-with-agents, in a browser.')),
    ]),
  );
  assert.deepEqual(stops(await settled(page, 2)), ['Completed', 'Completed']);
  const results = await toolResults(page, first + 1);
  const summary = JSON.parse((results[0] ?? '').slice('Ok: '.length)) as { identity: { name: string; host: string }; executors: { name: string }[]; tools: string[]; full: string };
  assert.equal(summary.identity.name, 'fun-with-agents');
  assert.equal(summary.identity.host, 'browser');
  // P7: the manifest lists what this host can run, and the realm's Worker runs the WASI tools too (D5).
  assert.deepEqual(summary.executors.map((executor) => executor.name), ['quickjs', 'pyodide', 'awk', 'diff', 'sqlite3']);
  assert.ok(summary.tools.includes('read_file'));
  assert.equal(summary.full, '/self/manifest.json');
  assert.match(results[1] ?? '', /"name": "fun-with-agents"/);
  assert.equal(results[2], 'Ok: /self/src/agent/core/src/agent/agent-apply.ts\n/self/src/agent/core/src/agent/agent.ts');
  assert.match(results[3] ?? '', /The agent in the browser \(7\.3\): a Worker on the app origin/, 'its own source, this host included, is in the workspace');
});

test("M1 on the browser, 7.1: a Python sleep past its limit ends at the limit where the engine has JSPI, and otherwise gets the realm's Worker terminated; committed files survive and the session goes on", { timeout: 180_000 }, async () => {
  // With JSPI, Python's sleep is the green threads' (7.2), which the limit interrupts. Without it, Pyodide's own sleep spins in WebAssembly, and only ending the Worker stops it.
  const jspi = await realmWorker(page).evaluate<boolean>("typeof WebAssembly.Suspending === 'function'");
  const first = await requestCount();
  const before = realmsStarted;
  await send(
    page,
    JSON.stringify([
      reply(call('k1', 'write_file', { path: 'kept.txt', content: 'written before the kill' }), call('k2', 'run_python', { code: 'import time\ntime.sleep(120)' })),
      reply(call('k3', 'read_file', { path: 'kept.txt' }), call('k4', 'run_python', { code: 'print(open("/workspace/kept.txt").read())' })),
      reply(say('The realm came back.')),
    ]),
  );
  const log = await settled(page, 3);
  assert.deepEqual(stops(log), ['Completed', 'Completed', 'Completed']);
  const told = await toolResults(page, first + 1);
  assert.equal(told[0], 'Ok: added /workspace/kept.txt');
  assert.match(told[1] ?? '', jspi ? /exceeded its time limit/ : /^Error: .*killed/s);
  const after = await toolResults(page, first + 2);
  assert.equal(after[2], 'Ok: written before the kill', 'no file data was lost');
  assert.equal(after[3], 'Ok: stdout:\nwritten before the kill\n');
  assert.equal(realmsStarted, jspi ? before : before + 1, jspi ? 'the realm stayed' : 'the realm was ended by terminating its Worker, and one new Worker reopened the database');
});

test('M1 on the browser, K2: the page is reloaded in the middle of a tool call, and the session resumes from its log', { timeout: 240_000 }, async () => {
  await send(
    page,
    JSON.stringify([
      reply(say('Working.'), call('r1', 'write_file', { path: 'before-reload.txt', content: 'one' }), call('r2', 'web_fetch', { url: 'https://slow.example.org/slow/reload' })),
      reply(call('r3', 'read_file', { path: 'before-reload.txt' })),
      reply(say('Recovered after the reload.')),
    ]),
  );
  // The second tool call is committed, and its request has left through the relay and has no answer yet.
  await logWhen(page, 'the call that will be interrupted', (log) => log.some((event) => event.kind === 'tool_call' && JSON.stringify(event).includes('"r2"')) && asked.includes('/slow/reload'));
  await page.reload();
  await shown(page, host.console);

  const log = await settled(page, 4);
  assert.deepEqual(stops(log), ['Completed', 'Completed', 'Completed', 'Completed']);
  const kinds = log.map((event) => event.kind);
  const interrupted = log.findIndex((event) => event.kind === 'tool_call' && JSON.stringify(event).includes('"r2"'));
  // WebKit fails the page's open requests as it reloads, and the old Worker records that before it goes: the call's
  // outcome is then known, a failure. Elsewhere the Worker is gone first, and the new one cannot know.
  const failedOnReload = engineName === 'webkit' && log.slice(interrupted).some((event) => event.kind === 'tool_result' && JSON.stringify(event).includes('"r2"') && JSON.stringify(event).includes('"Failed"'));
  assert.ok(interrupted >= 0 && (failedOnReload || kinds.slice(interrupted).includes('tool_outcome_unknown')), `the interrupted call is on record as outcome unknown; after it the log holds: ${interrupted < 0 ? 'no such call' : log.slice(interrupted).map((event) => JSON.stringify(event).slice(0, 300)).join('\n')}`);
  assert.deepEqual(asked.filter((path) => path === '/slow/reload'), ['/slow/reload'], 'the request whose outcome is unknown is not sent again');
  // The Worker that runs now began with the recovered session: its first request tells the model what happened.
  const told = await toolResults(page, 0);
  assert.equal(told[0], 'Ok: added /workspace/before-reload.txt');
  assert.match(told[1] ?? '', failedOnReload ? /request failed/ : /outcome unknown/);
  await page.locator('#items .msg-agent', { hasText: 'Recovered after the reload.' }).waitFor({ timeout: 30_000 });
  // What was written before the reload is read by the Worker that runs now. Not from r3: in WebKit the old Worker
  // can go on, past the failed call, to ask the model again and read the file itself before it is gone.
  const first = await requestCount();
  await send(page, JSON.stringify([reply(call('r4', 'read_file', { path: 'before-reload.txt' })), reply(say('Read after the reload.'))]));
  await page.locator('#items .msg-agent', { hasText: 'Read after the reload.' }).waitFor({ timeout: 30_000 });
  assert.deepEqual(stops(await settled(page, 5)).slice(4), ['Completed']);
  assert.equal((await toolResults(page, first + 1)).at(-1), 'Ok: one', 'what was written before the reload is there after it');
});

test("M1 on the browser, K1, A4: the agent's Worker fails in the middle of a tool call; the page starts it again, the session resumes, and the views asked before it was open are answered", { timeout: 240_000 }, async () => {
  // The new Worker is slower to open than the views are to follow again, as when the file system makes it wait:
  // what they ask of it before it is open must be answered once it is, not dropped.
  const boot = `${host.app}/host/boot.json`;
  let delayed = 0;
  await host.context.route(boot, async (route) => {
    delayed += 1;
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    await route.continue();
  });
  await send(
    page,
    JSON.stringify([
      reply(call('w1', 'write_file', { path: 'before-failure.txt', content: 'two' }), call('w2', 'web_fetch', { url: 'https://slow.example.org/slow/failure' })),
      reply(call('w3', 'read_file', { path: 'before-failure.txt' })),
      reply(say('Recovered after the failure.')),
    ]),
  );
  await logWhen(page, 'the call that will be interrupted', (log) => log.some((event) => event.kind === 'tool_call' && JSON.stringify(event).includes('"w2"')) && asked.includes('/slow/failure'));
  const failed = agentWorker(page);
  const gone = new Promise<void>((resolve) => failed.once('close', () => resolve()));
  // An uncaught error in the Worker: nothing the agent's own code handles.
  await failed.evaluate(() => {
    setTimeout(() => {
      throw new Error('the test made the agent fail');
    }, 0);
  });
  await gone;

  const log = await settled(page, 6);
  assert.deepEqual(stops(log).slice(5), ['Completed']);
  assert.match((await toolResults(page, 0))[1] ?? '', /outcome unknown/);
  assert.equal((await toolResults(page, 1))[2], 'Ok: two');
  // The page that was open all along shows the rest of the conversation: its views followed again by themselves (A4).
  // (The user's message holds the same text, in the script: only the agent's answer shows that they did.)
  await page.locator('#items .msg-agent', { hasText: 'Recovered after the failure.' }).waitFor({ timeout: 30_000 });
  assert.ok(host.console.some((line) => line.includes('started again')), 'the page says that it started the agent again');
  assert.equal(delayed, 1, 'the new Worker was the one made to wait');
  await host.context.unroute(boot);
});

test('7.3 on the browser: a second tab does not get the session, says why, and takes nothing from the first', { timeout: 240_000 }, async () => {
  const second = await host.context.newPage();
  try {
    await second.goto(`${host.app}/`);
    // The first tab's Worker holds the database files. The second waits a bounded time for them, and then refuses.
    await second.locator('#gate', { hasText: 'Another tab may have the session open' }).waitFor({ timeout: 60_000 });
    assert.equal(await second.locator('#app').isHidden(), true);
  } finally {
    await second.close();
  }
  // A failed open must leave the files alone: the first tab's session is whole, and goes on.
  const first = await requestCount();
  await send(page, JSON.stringify([reply(call('z1', 'read_file', { path: 'before-failure.txt' }), call('z2', 'read_file', { path: 'notes.txt' })), reply(say('Still here.'))]));
  const log = await settled(page, 7);
  assert.deepEqual(stops(log).slice(6), ['Completed']);
  assert.deepEqual(await toolResults(page, first + 1), ['Ok: two', 'Ok: hello world']);
  // And after a reload, which opens the files anew, everything written since the start is there.
  await page.reload();
  await shown(page, host.console);
  assert.equal(stops(await settled(page, 7)).length, 7);
});

// Last, since it leaves the page with no agent.
test("K1 on the browser: an agent's Worker that fails each time soon after the session opens is started again three times, and then the page stops and says why (third review, B7)", { timeout: 240_000 }, async () => {
  // Each agent's Worker from now on fails as soon as it has said the session is open.
  const script = `${host.app}/agent.js`;
  await host.context.route(script, async (route) => {
    const served = await route.fetch();
    const failing = `{ const post = globalThis.postMessage.bind(globalThis); globalThis.postMessage = (data, transfer) => { post(data, transfer); if (typeof data === 'string' && data.includes('"kind":"Ready"')) setTimeout(() => { throw new Error('the test made the agent fail after Ready'); }, 0); }; }\n`;
    await route.fulfill({ response: served, body: failing + (await served.text()) });
  });
  let started = 0;
  const counting = (worker: { url: () => string }): void => {
    if (new URL(worker.url(), page.url()).pathname === '/agent.js') started += 1;
  };
  page.on('worker', counting);
  try {
    await agentWorker(page).evaluate(() => {
      setTimeout(() => {
        throw new Error('the test made the agent fail');
      }, 0);
    });
    await page.locator('#gate', { hasText: /Agent keeps failing: .*the test made the agent fail after Ready/ }).waitFor({ timeout: 200_000 });
    // Three starts after the first failure, each of which opened the session and failed; none after the fourth failure.
    assert.equal(started, 3);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal(started, 3, 'nothing is started after the page has stopped');
    assert.equal(await page.locator('#app').isHidden(), true);
  } finally {
    page.off('worker', counting);
    await host.context.unroute(script);
  }
});
