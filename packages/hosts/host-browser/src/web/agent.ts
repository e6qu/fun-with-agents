// The agent in the browser (7.3): a Worker on the app origin. It runs the same
// `Session` as every host, assembled the same way (`assembleSession`); this
// file opens what differs here. The event log and the project memory are
// SQLite in this origin's private file system. The workspace realm is a Worker
// on the sandbox origin, reached through a frame the page makes. Outbound
// requests go through the egress proxy, which is the relay or runs here,
// whichever the configuration says (24.4); there is no default.
//
// Starting is also how a session comes back (K2): after a reload, or after
// this Worker ended, the same code opens the same databases.

import { Millis, none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { createCredentialMint, keepNowhere, createEgressProxy, fetchTransport, relayEgressProxy, signalRedactor } from '@fwa/egress';
import type { EgressProxy, RecoveredEgress, Transport } from '@fwa/egress';
import { HOOK_MEMORY_BYTES, QUICKJS_STACK_BYTES, RUN_TIME_PROFILE, SITE_PACKAGES, assembleSession, parseSessionConfig } from '@fwa/host-node/assemble';
import { ClientService, NoticeFanout, RealmClient, consoleTelemetry, observed, observer, sqlStore } from '@fwa/runtime';
import type { Config, Observer, OpenedRealm, Redact, Session, StartRealm, TraceBook } from '@fwa/runtime';
import type { ModelProvider, Telemetry, Timers, Workspace } from '@fwa/ports';
import { wasiToolPins } from '@fwa/wasm-tools';
import { PATHS, bootInfo, fromAgent, fromFrame, selfBundle, toAgent, wasiToolPath } from '../messages/messages.ts';
import type { FromAgent, REALM_INIT_BINARIES, RealmInit, ToAgent } from '../messages/messages.ts';
import { hookWorker } from './agent-hooks.ts';
import { serveClient } from './client-serve.ts';
import { RELAY_TOKEN_NAME, appOriginSecrets, readSecret, writeSecret } from './secrets.ts';
import { closeSqlitePools, factStore, openSqlitePool, storeConnection } from './sqlite.ts';
import { isDomError, messageChannel, workerScope } from './worker-api.ts';
import type { Port, PortMessage } from './worker-api.ts';

const self = workerScope();

export interface AgentOptions {
  /** The model providers: the vendors' SDKs, or a scripted model in a test or the demo. */
  readonly providers: readonly ModelProvider[];
  /** Where the app origin serves this Worker's boot file, relative to its script: `PATHS.boot`, or one of the demo's. */
  readonly boot: string;
  /**
   * The configuration as this Worker runs it, from the one the boot file holds:
   * that one, or with what a person gave the page (the demo's workspace ID).
   */
  readonly configure: (config: Config) => Config;
  /**
   * The directory of the app origin's private files the agent's databases are in: one per session. None is
   * `fwa-agent`, the shipped page's one session and the demo's first.
   */
  readonly logDirectory?: string;
  /** Told the session and its workspace once it is open. The shipped entry does nothing with them; a test reads the event log, or runs the workspace's conformance suite, through them. */
  readonly opened: (session: Session, workspace: Workspace) => void;
}

type BrowserConfig = Extract<Config['browser'], { readonly kind: 'Browser' }>;

/** The clock and wakeups of the agent's Worker: timers while the page is open (7.3). */
export const browserTimers: Timers = {
  now: () => {
    const value = Date.now();
    if (Millis.is(value)) return value;
    throw new Error('the system clock returned a time before 1970');
  },
  after: (delayMs, fire) => {
    const handle = setTimeout(fire, delayMs);
    return () => clearTimeout(handle);
  },
};

/**
 * How many signals the agent's Worker keeps in memory, for `self_traces` and
 * `self_metrics` to read: a browser has no files to write them to.
 */
export const SIGNALS_KEPT = 10_000;

/**
 * Signals in a browser (31): each one is written to the Worker's console as a
 * line of JSON, with the fields the files of the other hosts have, and the
 * last ones are kept in memory. Nothing is sent anywhere: there is nowhere to
 * send them that is not the network.
 */
export function browserTelemetry(): Telemetry {
  return consoleTelemetry(console, SIGNALS_KEPT);
}

function post(message: FromAgent, transfer: readonly unknown[] = []): void {
  self.postMessage(fromAgent.encode(message), transfer);
}

/** Reads one of the files the app origin serves to this Worker. This is the host loading itself, as a process reads its files: not a request of the agent's. */
async function own(path: string): Promise<Response> {
  const response = await fetch(path, { cache: 'no-cache', credentials: 'omit' });
  if (!response.ok) throw new Error(`${path} could not be read from the app origin: ${response.status}`);
  return response;
}

async function ownJson<T>(path: string, codec: Codec<T>): Promise<T> {
  const parsed = parseJson(codec, await (await own(path)).text());
  if (!parsed.ok) throw new Error(`${path} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}`);
  return parsed.value;
}

async function ownBytes(path: string): Promise<ArrayBuffer> {
  return (await own(path)).arrayBuffer();
}

/** Messages from the page that something here is waiting for. */
class Inbox {
  private readonly waiting: ((message: ToAgent, ports: readonly Port[]) => boolean)[] = [];

  deliver(message: ToAgent, ports: readonly Port[]): boolean {
    const index = this.waiting.findIndex((take) => take(message, ports));
    if (index < 0) return false;
    this.waiting.splice(index, 1);
    return true;
  }

  next<T>(pick: (message: ToAgent, ports: readonly Port[]) => T | undefined): Promise<T> {
    return new Promise((resolve) => {
      this.waiting.push((message, ports) => {
        const picked = pick(message, ports);
        if (picked === undefined) return false;
        resolve(picked);
        return true;
      });
    });
  }
}

/** The secrets a person gave to be kept in this Worker's memory only (`Memory`): never written, and gone with the Worker. */
const held = new Map<string, string>();

async function secret(name: string): Promise<string | undefined> {
  return held.get(name) ?? readSecret(name);
}

/** The names of the secrets this origin must hold, each asked of a person once and kept where the person said. */
async function ensureSecrets(names: readonly string[], inbox: Inbox): Promise<void> {
  for (;;) {
    const missing: string[] = [];
    for (const name of names) if ((await secret(name)) === undefined) missing.push(name);
    if (missing.length === 0) return;
    post({ kind: 'NeedSecrets', names: missing });
    const given = await inbox.next((message) => (message.kind === 'Secrets' ? message : undefined));
    for (const entry of given.values) {
      if (!names.includes(entry.name) || entry.value === '') continue;
      if (given.keep === 'Memory') held.set(entry.name, entry.value);
      else await writeSecret(entry.name, entry.value);
    }
  }
}

/**
 * The network as a page has it, under the egress proxy when the proxy runs
 * here (`local-key`). A browser does not show a redirect's target to a page,
 * so a redirect cannot be followed and checked hop by hop: it comes back as a
 * response with status 0, and the request fails saying so (`OPAQUE_REDIRECT`).
 */
function browserTransport(): Transport {
  const inner = fetchTransport((input, init) => fetch(input, { ...init, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' }));
  return (request) => {
    // Anthropic's API answers a cross-origin request from a browser only when the request says it knows it is one.
    const direct = new URL(request.url).hostname === 'api.anthropic.com' ? [{ name: 'anthropic-dangerous-direct-browser-access', value: 'true' }] : [];
    return inner({ ...request, headers: [...request.headers, ...direct] });
  };
}

async function egressFor(config: Config, browser: BrowserConfig): Promise<(recovered: RecoveredEgress, traces: TraceBook) => EgressProxy> {
  if (browser.modelAccess.kind === 'relay') {
    const relay = browser.modelAccess.origin;
    const relayToken = await secret(RELAY_TOKEN_NAME);
    // It was asked for and kept before this is called: a token that is gone again is a fault, not an empty token.
    if (relayToken === undefined) throw new Error('the relay token was given, and the app origin no longer holds it');
    return (recovered, traces) =>
      relayEgressProxy({
        relay,
        token: () => relayToken,
        fetch: (input, init) => fetch(input, init),
        parameters: config.egress,
        initialUsage: recovered.usage,
        // The relay hands tokens out and looks for them; one started again learns those it handed out before from each call (E4.2).
        handedOut: recovered.handedOut,
        now: Date.now,
        // The relay continues the trace of the span each request is made in (OB2).
        traceparent: (request) => traces.traceparentOf(request.caller),
      });
  }
  // One mint for the page: every session it opens uses the tokens it holds (24.3).
  const transport = browserTransport();
  const mint = createCredentialMint({ transport, now: Date.now, keep: keepNowhere });
  return (recovered) =>
    createEgressProxy({ parameters: config.egress, secrets: appOriginSecrets(config.secrets.names, secret), transport, mint, initialUsage: recovered.usage, handedOut: recovered.handedOut });
}

/**
 * The redaction every signal passes (OB5): the values of the secrets this
 * origin holds, the keys themselves (`local-key`) or the relay's token.
 */
async function browserRedactor(config: Config, browser: BrowserConfig): Promise<Redact> {
  const keys = await signalRedactor(
    config.secrets.names.map((name) => name.id),
    appOriginSecrets(config.secrets.names, secret),
  );
  if (browser.modelAccess.kind !== 'relay') return keys;
  const relayToken = await secret(RELAY_TOKEN_NAME);
  if (relayToken === undefined) throw new Error('the relay token was given, and the app origin no longer holds it');
  return (text) => keys(text).split(relayToken).join('[REDACTED:relay-token]');
}

/** The binaries a realm cannot fetch itself. They are handed over, so each realm needs its own. */
type RealmFiles = Pick<RealmInit, (typeof REALM_INIT_BINARIES)[number] | 'wasiTools'>;

/** Bytes outside this Worker's heap, handed over whole: the realm decodes the compiler and its library when first asked to. */
async function fetchRealmFiles(): Promise<RealmFiles> {
  const [sqliteWasm, quickjsWasm, pyodideWasm, pyodideStdlib, pyodideLock, typescript, typescriptLibrary, wasiTools] = await Promise.all([
    ownBytes(PATHS.sqliteWasm),
    ownBytes(PATHS.quickjsWasm),
    ownBytes(PATHS.pyodideWasm),
    ownBytes(PATHS.pyodideStdlib),
    ownBytes(PATHS.pyodideLock),
    ownBytes(PATHS.typescript),
    ownBytes(PATHS.typescriptLibrary),
    Promise.all(wasiToolPins.map(async (tool) => ({ name: tool.name, wasm: await ownBytes(wasiToolPath(tool.name)) }))),
  ]);
  return { sqliteWasm, quickjsWasm, pyodideWasm, pyodideStdlib, pyodideLock, typescript, typescriptLibrary, wasiTools };
}

/**
 * The first realm's files, fetched when the agent starts (3.8). Fetched when
 * the realm was asked for, they were taken in only once the making of the
 * session, which holds this Worker's thread for a few hundred milliseconds,
 * let go of it, and the realm started that much later. Later realms fetch
 * their own.
 */
class EarlyRealmFiles {
  private first: Option<Promise<RealmFiles>>;

  constructor() {
    const fetched = fetchRealmFiles();
    // A failure is reported to the realm that takes these; a start that fails before then has its own cause.
    void fetched.catch(() => undefined);
    this.first = some(fetched);
  }

  take(): Promise<RealmFiles> {
    const first = this.first;
    this.first = none;
    return first.kind === 'Some' ? first.value : fetchRealmFiles();
  }
}

/** Starts realms through the sandbox frame, handing each the binaries it cannot fetch itself. */
function realmStarter(control: Port, config: Config, log: Observer, early: EarlyRealmFiles, step: (text: string) => void): StartRealm {
  let generation = 0;
  const ended = new Map<number, (detail: string) => void>();
  control.onmessage = (event: PortMessage) => {
    // The frame is on the sandbox origin: what it says is parsed as untrusted input.
    const parsed = typeof event.data === 'string' ? parseJson(fromFrame, event.data) : undefined;
    if (parsed === undefined || !parsed.ok) {
      log.warn('the sandbox frame sent a message that does not parse');
      return;
    }
    // Each realm's `end` takes itself out of `ended`.
    ended.get(parsed.value.generation)?.(parsed.value.detail);
  };
  return (events) => {
    generation += 1;
    const mine = generation;
    const channel = messageChannel();
    let over = false;
    const end = (detail: string): void => {
      if (over) return;
      over = true;
      ended.delete(mine);
      channel.port1.close();
      events.ended(detail);
    };
    ended.set(mine, end);
    channel.port1.onmessage = (event: PortMessage) => {
      if (typeof event.data === 'string') events.line(event.data);
      else log.warn('the realm sent a message that is not text');
    };
    // Taken before the first await, so that a second realm never gets the files handed to the first.
    const files = early.take();
    let dispatched = false;
    const start = async (): Promise<void> => {
      step("reading the workspace realm's files");
      const { sqliteWasm, quickjsWasm, pyodideWasm, pyodideStdlib, pyodideLock, typescript, typescriptLibrary, wasiTools } = await files;
      if (over) return;
      const init: RealmInit = {
        pageCacheBytes: config.filesystem.pageCacheBytes,
        maxFileBytes: config.filesystem.maxFileBytes,
        maxLayerDepth: config.filesystem.maxLayerDepth,
        chunkMinBytes: config.filesystem.chunking.minBytes,
        chunkAverageBytes: config.filesystem.chunking.averageBytes,
        chunkMaxBytes: config.filesystem.chunking.maxBytes,
        stackBytes: QUICKJS_STACK_BYTES,
        sitePackages: SITE_PACKAGES,
        workspaceMount: config.workingDirectory,
        sqliteWasm,
        quickjsWasm,
        pyodideWasm,
        pyodideStdlib,
        pyodideLock,
        typescript,
        typescriptLibrary,
        wasiTools,
      };
      step('waiting for the workspace realm to say it is ready');
      dispatched = true;
      control.postMessage({ kind: 'Start', generation: mine, init }, [
        channel.port2,
        sqliteWasm,
        quickjsWasm,
        pyodideWasm,
        pyodideStdlib,
        pyodideLock,
        typescript,
        typescriptLibrary,
        ...wasiTools.map((tool) => tool.wasm),
      ]);
    };
    start().catch((cause: unknown) => end(cause instanceof Error ? cause.message : 'the realm could not be started'));
    // The frame ends the Worker and says so; `ended` follows from its report.
    const kill = (): void => {
      if (over) return;
      if (dispatched) control.postMessage({ kind: 'Kill', generation: mine });
      else {
        // The frame cannot acknowledge a generation it has never seen.
        channel.port2.close();
        end('stopped while loading workspace files');
      }
    };
    return {
      send: (line) => channel.port1.postMessage(line),
      kill,
      // The realm is this session's own sandbox: leaving it is ending it.
      leave: kill,
    };
  };
}

/** The file beside the log's pool that names the session the log is of. The pool reads only its own subdirectory. */
const SESSION_NAME_FILE = 'session-name';

/**
 * Claims the directory of the agent's databases for `session` (7.3): the
 * first open writes the name beside the log, and every later one checks it.
 * A server restarted under another session name would otherwise go on with
 * the log this browser holds as if it were that session's.
 */
async function claimDirectory(directory: string, session: string): Promise<void> {
  const root = await (await workerScope().navigator.storage.getDirectory()).getDirectoryHandle(directory, { create: true });
  let held = '';
  try {
    held = await (await (await root.getFileHandle(SESSION_NAME_FILE, { create: false })).getFile()).text();
  } catch (cause) {
    if (!isDomError(cause, 'NotFoundError')) throw cause;
  }
  if (held === session) return;
  if (held !== '') {
    throw new Error(
      `this browser holds the session "${held}" for ${workerScope().location.origin}, and the server now serves "${session}". Serve "${held}" again to continue it, or clear this site's data in the browser to start "${session}".`,
    );
  }
  // A log kept before the name was written is this session's: there was only ever one.
  const access = await (await root.getFileHandle(SESSION_NAME_FILE, { create: true })).createSyncAccessHandle();
  try {
    access.truncate(0);
    access.write(new TextEncoder().encode(session), { at: 0 });
    access.flush();
  } finally {
    access.close();
  }
}

async function run(options: AgentOptions, inbox: Inbox): Promise<(message: ToAgent) => void> {
  // Each step of opening is told to the page, which names the last one if opening takes too long (`host-page.ts`).
  let opening = true;
  const step = (text: string): void => {
    if (opening) post({ kind: 'Opening', step: text });
  };
  step('reading the configuration');
  const early = new EarlyRealmFiles();
  const boot = await ownJson(options.boot, bootInfo);
  const config = options.configure(parseSessionConfig(boot.config));
  const browser = config.browser;
  if (browser.kind !== 'Browser') throw new Error('this configuration is not for the browser host (browser.kind is "NoBrowser")');
  // Section 11: the agent's origin is the one the configuration names, and the sandbox is another. This holds in development too.
  if (self.location.origin !== browser.appOrigin) throw new Error(`this page is served from ${self.location.origin}, and the configuration says the app origin is ${browser.appOrigin}`);
  if (browser.sandboxOrigin === self.location.origin) throw new Error('the sandbox origin is this origin: the workspace realm must run on an origin of its own');

  const needed = browser.modelAccess.kind === 'relay' ? [RELAY_TOKEN_NAME] : config.secrets.names.map((name) => name.variable);
  step('reading the keys this origin keeps');
  await ensureSecrets(needed, inbox);
  const egress = await egressFor(config, browser);
  const telemetry = observed(browserTelemetry(), config.observability, await browserRedactor(config, browser));
  const log = observer(telemetry, 'host', browserTimers.now).with([['fwa.session', boot.session]]);

  step("opening the session's databases in this origin's private files");
  const directory = options.logDirectory ?? 'fwa-agent';
  const pool = await openSqlitePool({ wasm: await ownBytes(PATHS.sqliteWasm), name: directory, files: 6, log: log.as('store') });
  // After the pool: a second tab has been refused the files by then, and says that instead.
  await claimDirectory(directory, boot.session);
  const store = sqlStore(storeConnection(pool.open('session.sqlite')), 'session.sqlite');
  // D31: the fact graph lives on the agent side, in its own database, never in the sandbox.
  const facts = factStore(pool.open('facts.sqlite'));

  step("reading the agent's own build");
  const self_ = await ownJson(PATHS.self, selfBundle);
  const quickjsWasm = new Uint8Array(await ownBytes(PATHS.quickjsWasm));

  post({ kind: 'OpenSandbox', origin: browser.sandboxOrigin });
  const control = await inbox.next((message, ports) => {
    if (message.kind === 'SandboxFailed') return { failed: message.detail };
    if (message.kind === 'SandboxOpened') return { port: ports[0] };
    return undefined;
  });
  if ('failed' in control) throw new Error(`the sandbox frame could not be opened: ${control.failed}`);
  const port = control.port;
  if (port === undefined) throw new Error('the page said the sandbox frame is open and sent no port to it');
  const start = realmStarter(port, config, log.as('realm'), early, step);
  // Started with the session's runner, when the configuration has a program hook; it compiles QuickJS itself.
  const hooks = hookWorker({ script: PATHS.hookWorker, quickjsWasm, memoryBytes: HOOK_MEMORY_BYTES, stackBytes: QUICKJS_STACK_BYTES });
  step('assembling the session');

  const fanout = new NoticeFanout();
  const opened = await assembleSession({
    session: boot.session,
    config,
    self: { identity: self_.identity, packages: self_.packages, sources: self_.sources, design: self_.design },
    store,
    facts,
    egress,
    profile: RUN_TIME_PROFILE,
    // On a Worker of their own: while a hook runs, this Worker goes on (H3).
    programHooks: some((sources) => hooks.runner(sources, config.processKillGraceMs)),
    pyodideLock: async () => (await own(PATHS.pyodideLock)).text(),
    openWorkspace: async (prelude, realmLog): Promise<OpenedRealm> => {
      const realm = await RealmClient.open({ start, prelude, hardKillGraceMs: config.processKillGraceMs, log: realmLog });
      step('assembling the session: the workspace realm is ready');
      return realm;
    },
    timers: browserTimers,
    providers: options.providers,
    telemetry,
    // A fault is logged as an error, on the Worker's console (31).
    notify: (notice) => fanout.publish(notice),
    // Nothing in a page can ask for an evaluation, so a configuration in the `propose` mode does not open here.
    evaluation: none,
  });

  opening = false;
  const service = new ClientService(opened.session, fanout, { followQueueLimit: boot.followQueue, sandbox: { kind: 'Own' }, signals: { kind: 'Memory', keep: SIGNALS_KEPT, reason: "the browser host has no files to write them to: each signal goes to the agent Worker's console, which the browser's developer tools show" } });
  const call = serveClient(service, (id, reply) => post({ kind: 'Reply', id, reply }), log.as('server'));
  options.opened(opened.session, opened.workspace);
  return (message) => {
    if (message.kind === 'Call') call(message.id, message.call);
  };
}

/** Starts the agent in this Worker. Whatever stops it from starting is told to the page, once. */
export function startAgent(options: AgentOptions): void {
  const inbox = new Inbox();
  let serve: ((message: ToAgent) => void) | undefined;
  // Calls that come before the session is open. After this Worker was started again, the page's views
  // follow again on a timer of their own (A4), which can be before it is open: they are answered once it is.
  let early: ToAgent[] | undefined = [];
  self.addEventListener('message', (event) => {
    const parsed = typeof event.data === 'string' ? parseJson(toAgent, event.data) : undefined;
    if (parsed === undefined || !parsed.ok) {
      post({ kind: 'Diagnostic', text: 'the page sent a message that does not parse' });
      return;
    }
    // The next agent can take the storage handles once this one answers.
    if (parsed.value.kind === 'Close') {
      void closeSqlitePools().then(
        () => post({ kind: 'Closed' }),
        () => post({ kind: 'Diagnostic', text: 'could not release the session databases before shutdown' }),
      );
      return;
    }
    if (inbox.deliver(parsed.value, event.ports)) return;
    if (serve !== undefined) serve(parsed.value);
    else if (early !== undefined && parsed.value.kind === 'Call') early.push(parsed.value);
  });
  run(options, inbox).then(
    (serving) => {
      serve = serving;
      const held = early ?? [];
      early = undefined;
      for (const message of held) serving(message);
      post({ kind: 'Ready' });
    },
    (cause: unknown) => {
      // The page shows why in place of the views, and starts nothing again: what they asked is not answered.
      early = undefined;
      post({ kind: 'Refused', detail: cause instanceof Error ? cause.message : String(cause) });
    },
  );
}
