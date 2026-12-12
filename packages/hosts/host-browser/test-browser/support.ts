// What the browser tests share: the host served on two origins of this
// machine, the relay when the test uses one, and a browser driven by
// Playwright (Chromium, or the engine FWA_BROWSER names). Everything is real except the model and the network beyond the
// relay, which the test supplies.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openContext } from './engine.ts';
import type { Browser, BrowserContext, Frame, Page, Worker } from 'playwright';
import { DEFAULT_EXAMPLE, exampleConfig, sectionsOf } from '@fwa/evals';
import type { ExampleDecisions } from '@fwa/evals';
import { RELAY_SECTIONS, observer } from '@fwa/runtime';
import { nodeHost, stderrTelemetry } from '@fwa/host-node';
import type { RunningServer } from '@fwa/host-node';
import { startRelay } from '@fwa/host-node/relay';
import { ENTRIES, startBrowserHost } from '../src/node/index.ts';
import type { BuildEntries, RunningBrowserHost } from '../src/node/index.ts';
import type { TestHooks } from './web/hooks.ts';

/** The model key of these tests. With a relay it is in the relay's environment and nowhere else. */
export const KEY = 'sk-ant-test-4f9c2e7a1b8d';
/** The decision services' key: in the relay's environment, as `FWA_DECISIONS_KEY`, and nowhere else. */
export const DECISIONS_KEY = 'sk-decisions-test-8e21c4b7';
/** What the browser presents to the relay. It opens the relay and no upstream service. */
export const RELAY_TOKEN = 'relay-test-token-0123456789abcdef0123456789';

/** An event of the log, as the wire codec writes it. */
export interface LoggedEvent {
  readonly kind: string;
  readonly [field: string]: unknown;
}

/** The example configuration, parsed, for a test to change one setting of. */
export interface EditableConfig {
  [setting: string]: any;
}

export interface HostOptions {
  readonly access: 'relay' | 'local-key';
  /** The session's decision services and hooks (27). The relay holds the services' key, `DECISIONS_KEY`. */
  readonly decisions: ExampleDecisions;
  /**
   * `scripted`: the model is a script, which is the text of the first user message. `sdk`: the vendors' SDKs, as shipped.
   * `conformance`: the agent's and the realm's Workers each carry the conformance suites of the ports that run there.
   * `hook-worker`: the scripted agent, with hook Workers of its own for a test to drive, and a hook Worker that can stand in as stuck.
   */
  readonly agent: 'scripted' | 'sdk' | 'conformance' | 'hook-worker';
  readonly provider: 'anthropic' | 'openai';
  readonly configure: (config: EditableConfig) => void;
  /** The network under the relay. A test without a relay passes `offline`. */
  readonly upstream: typeof fetch;
}

export interface Host {
  readonly app: string;
  readonly sandbox: string;
  /** The relay's origin; empty when the test has none. */
  readonly relay: string;
  readonly configText: string;
  readonly context: BrowserContext;
  /** What the pages and Workers wrote to their consoles, and every uncaught error. */
  readonly console: string[];
  /** Opens the app in a new page and waits until the session is shown. */
  readonly open: () => Promise<Page>;
  /** Ends the server and serves the same origins again under another session name, as `fwa-browser serve --session` restarted would. The browser keeps what it stored. */
  readonly serveAs: (session: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

export const offline: typeof fetch = () => Promise.reject(new Error('this test must not reach the network'));

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

/** The example configuration for the browser host at these origins. */
export function browserConfig(options: Pick<HostOptions, 'access' | 'decisions' | 'provider' | 'configure'>, origins: { readonly app: string; readonly sandbox: string; readonly relay: string }): string {
  const config = JSON.parse(
    exampleConfig({
      ...DEFAULT_EXAMPLE,
      provider: options.provider,
      model: options.provider === 'anthropic' ? 'claude-opus-5-5' : 'gpt-5.2',
      decisions: options.decisions,
      browser: { kind: 'Browser', appOrigin: origins.app, sandboxOrigin: origins.sandbox, modelAccess: options.access === 'relay' ? { kind: 'relay', origin: origins.relay } : { kind: 'local-key' } },
    }),
  ) as EditableConfig;
  options.configure(config);
  return JSON.stringify(config);
}

function entriesFor(agent: HostOptions['agent']): BuildEntries {
  const entry = (file: string): string => fileURLToPath(new URL(file, import.meta.url));
  if (agent === 'conformance') return { ...ENTRIES, agent: entry('./web/conformance-agent.ts'), realm: entry('./web/conformance-realm.ts') };
  if (agent === 'hook-worker') return { ...ENTRIES, agent: entry('./web/hook-worker-agent.ts'), hooks: entry('./web/stand-in-hook-worker.ts') };
  return { ...ENTRIES, agent: entry(agent === 'scripted' ? './web/scripted-agent.ts' : './web/sdk-agent.ts') };
}

export async function startHost(options: HostOptions): Promise<Host> {
  const [appPort, sandboxPort, relayPort] = [await freePort(), await freePort(), await freePort()];
  const app = `http://127.0.0.1:${appPort}`;
  const sandbox = `http://127.0.0.1:${sandboxPort}`;
  const relay = options.access === 'relay' ? `http://127.0.0.1:${relayPort}` : '';
  const configText = browserConfig(options, { app, sandbox, relay });
  const log = observer(stderrTelemetry((line) => process.stderr.write(line), false), 'server', Date.now);

  const closing: (() => Promise<void>)[] = [];
  const close = async (): Promise<void> => {
    for (const end of closing.reverse()) await end().catch(() => undefined);
  };
  try {
    const serve = (session: string): Promise<RunningBrowserHost> =>
      startBrowserHost({
        configText,
        session,
        followQueue: 1000,
        app: { host: '127.0.0.1', port: appPort },
        sandbox: { host: '127.0.0.1', port: sandboxPort },
        entries: entriesFor(options.agent),
        commit: nodeHost().commit,
        log,
      });
    let served: RunningBrowserHost = await serve('test');
    closing.push(() => served.close());
    if (options.access === 'relay') {
      // The relay's signal files, removed when the host is.
      const relaySignals = mkdtempSync(join(tmpdir(), 'fwa-relay-signals-'));
      closing.push(() => Promise.resolve(rmSync(relaySignals, { recursive: true, force: true })));
      const relaying: RunningServer = await startRelay({
        // The relay's own file: the egress, browser and server settings of the configuration the host is served with (29.2).
        configText: sectionsOf(configText, RELAY_SECTIONS),
        environment: { ANTHROPIC_API_KEY: KEY, OPENAI_API_KEY: KEY, FWA_DECISIONS_KEY: DECISIONS_KEY },
        fetch: options.upstream,
        host: '127.0.0.1',
        port: relayPort,
        token: RELAY_TOKEN,
        maxRequestBytes: 4_000_000,
        maxConcurrent: 8,
        base: relaySignals,
        also: stderrTelemetry((line) => process.stderr.write(line), false),
        now: Date.now,
        version: 'test',
      });
      closing.push(() => relaying.close());
    }
    const { context, close: closeBrowser } = await openContext();
    closing.push(closeBrowser);
    const console: string[] = [];
    const variable = options.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
    // What a person would type once. The page takes it out of the address at once and keeps it in the app origin's storage.
    const secret = options.access === 'relay' ? `secret.relay-token=${RELAY_TOKEN}` : `secret.${variable}=${KEY}`;
    return {
      app,
      sandbox,
      relay,
      configText,
      context,
      console,
      open: async () => {
        const page = await context.newPage();
        page.on('console', (message) => console.push(`${message.type()}: ${message.text()}`));
        page.on('pageerror', (error) => console.push(`uncaught: ${error.message}`));
        consoleOf.set(page, console);
        await page.goto(`${app}/#${secret}`);
        await shown(page, console);
        return page;
      },
      serveAs: async (session) => {
        await served.close();
        served = await serve(session);
      },
      close,
    };
  } catch (cause) {
    await close();
    throw cause;
  }
}

/** Waits until the page shows the session. Says what the page showed instead when it does not. */
export async function shown(page: Page, console: readonly string[] = []): Promise<void> {
  try {
    await page.waitForSelector('#app:not([hidden])', { timeout: 120_000 });
  } catch {
    // What was running says how far opening got: the realm's Worker is started only once the agent asks the frame for it.
    // `console` holds the frames' and the Workers' lines too: Playwright gives a page every one of them.
    const frames = page.frames().map((frame) => frame.url());
    const workers = page.workers().map((running) => running.url());
    throw new Error(`the session was not shown. The page says: ${await page.locator('#gate').innerText()}\nFrames: ${frames.join(' ')}\nWorkers: ${workers.join(' ')}\n${console.join('\n')}`);
  }
}

function worker(page: Page, script: string): Worker {
  // Firefox gives a Worker's address as the page wrote it, relative to the page.
  const found = page.workers().find((candidate) => new URL(candidate.url(), page.url()).pathname === script);
  if (found === undefined) throw new Error(`the page has no Worker running ${script}`);
  return found;
}

/** The agent's Worker of the page as it is now: a reload or a restart makes a new one. */
export const agentWorker = (page: Page): Worker => worker(page, '/agent.js');
export const realmWorker = (page: Page): Worker => worker(page, '/realm.js');

/** The main agent's event log. Empty while the agent's Worker is starting or being replaced. */
export async function events(page: Page): Promise<LoggedEvent[]> {
  try {
    const encoded = await agentWorker(page).evaluate(() => {
      const hooks = (globalThis as unknown as { fwaTest?: TestHooks }).fwaTest;
      return hooks === undefined ? [] : hooks.events();
    });
    return encoded.map((text) => JSON.parse(text) as LoggedEvent);
  } catch {
    return [];
  }
}

/** What each page opened by a host wrote to its consoles, to say more when a wait fails. */
const consoleOf = new WeakMap<Page, readonly string[]>();

/** Waits until the log satisfies `done`, and returns it. Fails loudly, with the kinds of the events there are. */
export async function logWhen(page: Page, what: string, done: (log: readonly LoggedEvent[]) => boolean, timeoutMs = 120_000): Promise<LoggedEvent[]> {
  const started = Date.now();
  for (;;) {
    // A Worker that does not answer is asked again: the wait still ends, and says so.
    const log = await Promise.race([events(page), new Promise<LoggedEvent[]>((resolve) => setTimeout(() => resolve([]), 5000))]);
    if (done(log)) return log;
    if (Date.now() - started > timeoutMs) {
      const lines = consoleOf.get(page)?.slice(-40).join('\n') ?? '';
      throw new Error(`${what} did not happen within ${timeoutMs} ms; the log holds: ${log.map((event) => event.kind).join(' ')}\nThe consoles' last lines:\n${lines}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Waits until the main agent has stopped `turns` times, and returns its log. */
export function settled(page: Page, turns: number, timeoutMs = 120_000): Promise<LoggedEvent[]> {
  return logWhen(page, `stop number ${turns}`, (log) => log.filter((event) => event.kind === 'stopped').length >= turns, timeoutMs);
}

/** The tool results the scripted model was shown in its request number `index` since the agent's Worker started. */
export function toolResults(page: Page, index: number): Promise<string[]> {
  return agentWorker(page).evaluate((request) => (globalThis as unknown as { fwaTest: TestHooks }).fwaTest.toolResults(request), index);
}

/** Sends a message the way a person does: through the composer of the web client. */
export async function send(page: Page, text: string): Promise<void> {
  await page.fill('#input', text);
  await page.click('#composer button[type=submit]');
}

/** What one origin keeps in the browser. */
export interface Stored {
  /** Every file of the origin's private file system, by path. */
  readonly files: string[];
  /** Everything kept any other way: local storage, IndexedDB, caches, cookies. */
  readonly other: string[];
  /** The files and other entries whose content holds the text looked for. */
  readonly holding: string[];
}

/**
 * Reads everything `origin` keeps in this browser, and says where `needle` is.
 * It is read from a page of that origin which runs nothing of the host, so the
 * pages that hold the databases open must be closed first: an open database is
 * locked, and reading waits for the lock to go.
 */
/**
 * What `origin` keeps. With `within`, it is read in a frame of a page of that
 * origin, as the realm's frame is in the app's page: WebKit keeps an embedded
 * origin's storage apart for each site that embeds it, so a page of the
 * sandbox origin opened on its own would see none of what the realm kept.
 */
export async function stored(context: BrowserContext, origin: string, needle: string, within?: string): Promise<Stored> {
  const page = await context.newPage();
  try {
    // A path neither origin serves: the answer is a 404, and a document of the origin all the same.
    let target: Page | Frame = page;
    if (within === undefined) await page.goto(`${origin}/fwa-test-nothing-here`);
    else {
      await page.goto(`${within}/fwa-test-nothing-here`);
      const element = await page.evaluateHandle(`new Promise((resolve) => {
        const frame = document.createElement('iframe');
        frame.onload = () => resolve(frame);
        frame.src = ${JSON.stringify(`${origin}/fwa-test-nothing-here`)};
        document.body.append(frame);
      })`);
      const frame = await element.asElement()?.contentFrame();
      if (frame === null || frame === undefined) throw new Error(`no frame of ${origin} opened within ${within}`);
      target = frame;
    }
    const read = `(async () => {
      const needle = ${JSON.stringify(needle)};
      const files = [];
      const holding = [];
      const walk = async (directory, prefix) => {
        for await (const [name, handle] of directory.entries()) {
          const path = prefix + '/' + name;
          if (handle.kind === 'directory') await walk(handle, path);
          else {
            const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
            files.push(path);
            if (new TextDecoder('latin1').decode(bytes).includes(needle)) holding.push(path);
          }
        }
      };
      await walk(await navigator.storage.getDirectory(), '');
      const other = [];
      for (let i = 0; i < localStorage.length; i++) other.push('localStorage ' + localStorage.key(i) + '=' + localStorage.getItem(localStorage.key(i)));
      for (let i = 0; i < sessionStorage.length; i++) other.push('sessionStorage ' + sessionStorage.key(i) + '=' + sessionStorage.getItem(sessionStorage.key(i)));
      for (const database of await indexedDB.databases()) {
        other.push('indexedDB ' + database.name);
        // What each store holds is read too, as bytes where it is bytes: a database is searched like a file.
        const db = await new Promise((resolve, reject) => { const opening = indexedDB.open(database.name); opening.onsuccess = () => resolve(opening.result); opening.onerror = () => reject(opening.error); });
        for (const name of db.objectStoreNames) {
          const values = await new Promise((resolve, reject) => { const reading = db.transaction(name).objectStore(name).getAll(); reading.onsuccess = () => resolve(reading.result); reading.onerror = () => reject(reading.error); });
          const text = JSON.stringify(values, (key, value) => (value instanceof ArrayBuffer ? new TextDecoder('latin1').decode(new Uint8Array(value)) : value));
          if (text.includes(needle)) holding.push('indexedDB ' + database.name + '/' + name);
        }
        db.close();
      }
      for (const name of await caches.keys()) other.push('cache ' + name);
      if (document.cookie !== '') other.push('cookie ' + document.cookie);
      for (const entry of other) if (entry.includes(needle)) holding.push(entry);
      return { files: files.sort(), other, holding };
    })()`;
    const started = Date.now();
    for (;;) {
      try {
        return await target.evaluate<Stored>(read);
      } catch (cause) {
        if (Date.now() - started > 20_000) throw cause;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  } finally {
    await page.close();
  }
}

/**
 * A script for a page, a frame or a Worker that notes every message it posts
 * or is sent, as text, in `fwaMessages`. In a page it must run before the
 * page's own scripts (`addInitScript`). In a Worker it notes from when it is
 * evaluated, and there only what the Worker posts: its ports have their
 * handlers already.
 */
export const NOTE_MESSAGES = `(() => {
  if (globalThis.fwaMessages !== undefined) return;
  const seen = [];
  Object.defineProperty(globalThis, 'fwaMessages', { value: seen });
  const text = (data) => {
    if (typeof data === 'string') return data;
    try { return JSON.stringify(data, (key, value) => (value instanceof ArrayBuffer ? '[' + value.byteLength + ' bytes]' : value)); } catch { return '[not text]'; }
  };
  const note = (way, data) => seen.push(way + ' ' + text(data));
  const wrap = (owner, way) => {
    const post = owner.postMessage;
    owner.postMessage = function (data, ...rest) { note(way, data); return post.call(this, data, ...rest); };
  };
  wrap(MessagePort.prototype, 'to a port:');
  const received = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', { ...received, set(handler) { received.set.call(this, typeof handler !== 'function' ? handler : (event) => { note('from a port:', event.data); return handler(event); }); } });
  globalThis.addEventListener('message', (event) => note('to this context:', event.data));
  if (typeof Worker === 'function') {
    wrap(Worker.prototype, 'to a Worker:');
    const Plain = Worker;
    globalThis.Worker = class extends Plain {
      constructor(...parameters) {
        super(...parameters);
        this.addEventListener('message', (event) => note('from a Worker:', event.data));
      }
    };
  }
  if (typeof WorkerGlobalScope === 'function') wrap(globalThis, 'from this Worker:');
})()`;

/** The reasons the main agent stopped, in order. */
export function stops(log: readonly LoggedEvent[]): string[] {
  return log.filter((event) => event.kind === 'stopped').map((event) => (event['reason'] as { kind: string }).kind);
}
