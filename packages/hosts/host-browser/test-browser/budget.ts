// One measurement of the budgets of 3.8 on the browser host, for
// `scripts/budgets.ts`, in a process of its own. Chromium keeps the session in
// a profile directory, so a session built by one process is opened again by
// the next, as a person's browser keeps it between visits; the origins are the
// same each time, since a browser's storage belongs to an origin. Prints one
// line of JSON.
//
//   build <profile> <app port> <sandbox port> <events>     a session whose main log has at least <events> events
//   recover <profile> <app port> <sandbox port> <events>   open that session in a new browser; how long until it is ready
//   heap <profile> <app port> <sandbox port>               the agent Worker's heap with a new session, before its first request
//
// The heap is read with the DevTools protocol, which Chromium gives Playwright:
// after `HeapProfiler.collectGarbage`, twice with a pause between as on Node,
// `Runtime.getHeapUsage` of the agent's Worker. Its `usedSize` is the V8 heap
// in use in that Worker's isolate, what Node's `heapUsed` is for a process; the
// memory of `ArrayBuffer`s and of the browser's own objects is reported apart
// and is not in it. `performance.measureUserAgentSpecificMemory` would need
// cross-origin isolation, which the host does not ask for (V3).

import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { BrowserContext, CDPSession, Page } from 'playwright';
import { budgetSessionConfig } from '@fwa/evals';
import type { ExampleBrowser } from '@fwa/evals';
import { observer } from '@fwa/runtime';
import { nodeHost, stderrTelemetry } from '@fwa/host-node';
import { ENTRIES, startBrowserHost } from '../src/node/index.ts';
import type { BuildEntries, RunningBrowserHost } from '../src/node/index.ts';
import type { BudgetHooks } from './web/budget-agent.ts';

/** The key a person would give once; with `local-key` it stays in the app origin's storage. No request is made with it. */
const SECRET = 'secret.ANTHROPIC_API_KEY=sk-ant-budget-measurement';

interface Served {
  readonly host: RunningBrowserHost;
  readonly app: string;
}

async function serve(appPort: number, sandboxPort: number, events: number): Promise<Served> {
  const app = `http://127.0.0.1:${appPort}`;
  const browser: ExampleBrowser = { kind: 'Browser', appOrigin: app, sandboxOrigin: `http://127.0.0.1:${sandboxPort}`, modelAccess: { kind: 'local-key' } };
  const entries: BuildEntries = { ...ENTRIES, agent: fileURLToPath(new URL('./web/budget-agent.ts', import.meta.url)) };
  const host = await startBrowserHost({
    configText: budgetSessionConfig(events, browser),
    session: 'budget',
    followQueue: 1000,
    app: { host: '127.0.0.1', port: appPort },
    sandbox: { host: '127.0.0.1', port: sandboxPort },
    entries,
    commit: nodeHost().commit,
    log: observer(stderrTelemetry((line) => process.stderr.write(line), false), 'server', Date.now),
  });
  return { host, app };
}

async function opened(context: BrowserContext, app: string): Promise<Page> {
  const page = await context.newPage();
  page.on('pageerror', (error) => process.stderr.write(`page: ${error.message}\n`));
  await page.goto(`${app}/#${SECRET}`);
  try {
    await page.waitForSelector('#app:not([hidden])', { timeout: 300_000 });
  } catch {
    throw new Error(`the session was not shown. The page says: ${await page.locator('#gate').innerText()}`);
  }
  return page;
}

function budgetHooks(page: Page): Promise<{ readonly evaluatedMs: number; readonly readyMs: number; readonly state: ReturnType<BudgetHooks['state']> }> {
  const worker = page.workers().find((candidate) => new URL(candidate.url()).pathname === '/agent.js');
  if (worker === undefined) throw new Error("the page has no agent's Worker");
  return worker.evaluate(() => {
    const hooks = (globalThis as unknown as { fwaBudget: BudgetHooks }).fwaBudget;
    return { evaluatedMs: hooks.evaluatedMs, readyMs: hooks.readyMs(), state: hooks.state() };
  });
}

async function build(context: BrowserContext, app: string, events: number): Promise<object> {
  const started = Date.now();
  const page = await opened(context, app);
  const worker = page.workers().find((candidate) => new URL(candidate.url()).pathname === '/agent.js');
  if (worker === undefined) throw new Error("the page has no agent's Worker");
  await worker.evaluate((count) => (globalThis as unknown as { fwaBudget: BudgetHooks }).fwaBudget.build(count), events);
  for (;;) {
    const { state } = await budgetHooks(page);
    if (state.phase === 'Stopped') {
      if (state.reason !== 'Completed') throw new Error(`the session to measure stopped: ${state.reason} after ${state.events} events`);
      if (state.events < events) throw new Error(`the session to measure has ${state.events} events, fewer than the ${events} asked for`);
      return { events: state.events, buildMs: Date.now() - started };
    }
    if (Date.now() - started > 1_200_000) throw new Error(`the session was not written within 20 minutes; it has ${state.events} events`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function recover(context: BrowserContext, app: string): Promise<object> {
  const page = await opened(context, app);
  const hooks = await budgetHooks(page);
  // From the start of the agent's Worker to the session being ready, and from its script running to the same point.
  return { sinceWorkerStartMs: hooks.readyMs, readyMs: hooks.readyMs - hooks.evaluatedMs, events: hooks.state.events, seq: hooks.state.seq, phase: hooks.state.phase };
}

/** Sends one command of the DevTools protocol to a Worker the page has attached, and waits for its answer. */
async function workerCommand(page: CDPSession, replies: Map<number, unknown>, sessionId: string, id: number, method: string): Promise<unknown> {
  await page.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params: {} }) });
  const started = Date.now();
  while (!replies.has(id)) {
    if (Date.now() - started > 30_000) throw new Error(`the Worker did not answer ${method}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return replies.get(id);
}

async function heap(context: BrowserContext, app: string): Promise<object> {
  const page = await opened(context, app);
  const cdp = await context.newCDPSession(page);
  const workers = new Map<string, string>();
  const replies = new Map<number, unknown>();
  cdp.on('Target.attachedToTarget', (event) => workers.set(event.targetInfo.url, event.sessionId));
  cdp.on('Target.receivedMessageFromTarget', (event) => {
    const message = JSON.parse(event.message) as { id?: number; result?: unknown; error?: unknown };
    if (message.id !== undefined) replies.set(message.id, message.error === undefined ? message.result : { error: message.error });
  });
  // Messages are relayed through the page's session; Playwright's own session to the Worker is not reachable from here.
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
  const started = Date.now();
  let agent: string | undefined;
  while ((agent = workers.get(`${app}/agent.js`)) === undefined) {
    if (Date.now() - started > 30_000) throw new Error(`the agent's Worker was not attached; attached: ${[...workers.keys()].join(', ')}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await workerCommand(cdp, replies, agent, 1, 'HeapProfiler.collectGarbage');
  await new Promise((resolve) => setTimeout(resolve, 50));
  await workerCommand(cdp, replies, agent, 2, 'HeapProfiler.collectGarbage');
  const usage = (await workerCommand(cdp, replies, agent, 3, 'Runtime.getHeapUsage')) as { usedSize?: number; embedderHeapUsedSize?: number; backingStorageSize?: number };
  if (typeof usage.usedSize !== 'number') throw new Error(`the Worker's heap could not be read: ${JSON.stringify(usage)}`);
  const version = (await cdp.send('Browser.getVersion')).product;
  return { usedBytes: usage.usedSize, embedderBytes: usage.embedderHeapUsedSize ?? 0, backingStoreBytes: usage.backingStorageSize ?? 0, browser: version };
}

async function main(): Promise<object> {
  const [mode, profile, appPort, sandboxPort, count] = process.argv.slice(2);
  if ((mode !== 'build' && mode !== 'recover' && mode !== 'heap') || profile === undefined || appPort === undefined || sandboxPort === undefined) {
    throw new Error('usage: budget.ts build|recover <profile> <app port> <sandbox port> <events> | heap <profile> <app port> <sandbox port>');
  }
  const events = mode === 'heap' ? 0 : Number(count);
  // The agent with the scripted model, as the Node and Deno probes open it: the vendors' SDKs are not loaded in any of the three.
  const served = await serve(Number(appPort), Number(sandboxPort), events);
  const context = await chromium.launchPersistentContext(profile, {});
  try {
    if (mode === 'build') return await build(context, served.app, events);
    if (mode === 'recover') return await recover(context, served.app);
    return await heap(context, served.app);
  } finally {
    await context.close();
    await served.host.close();
  }
}

process.stdout.write(`${JSON.stringify(await main())}\n`);
