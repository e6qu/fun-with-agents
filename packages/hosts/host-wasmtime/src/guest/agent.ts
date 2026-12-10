// The agent as a WebAssembly component (design P5, 7.3, wasmtime). It runs
// the same `Session` as every host, assembled the same way
// (`assembleSession`); this file opens what differs here. The event log and
// the project memory are databases the host keeps (the `sql` import). The
// workspace realm is another component, which the host starts and reaches
// for the agent (the `realm` import). Outbound requests leave through
// wasi:http, which only the egress proxy is given: the `fetch` the engine
// provides is taken once, here, and replaced by one that refuses.
//
// The engine has no WebAssembly of its own, so the agent has no QuickJS for
// program hooks: a configuration with one does not open here.

import { kill as killRealm, send as sendToRealm, start as startRealm } from 'fwa:host/realm@0.1.0';
import type { Delivery } from 'fwa:host/realm@0.1.0';
import { get as getSecret } from 'fwa:host/secrets@0.1.0';
import { Millis, err, none, ok } from '@fwa/core';
import type { Option } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { createCredentialMint, createEgressProxy, fetchTransport, signalRedactor } from '@fwa/egress';
import type { Secrets } from '@fwa/egress';
import { QUICKJS_STACK_BYTES, SITE_PACKAGES, assembleSession, parseSessionConfig } from '@fwa/host-node/assemble';
import type { AssembledSession } from '@fwa/host-node/assemble';
import { MAIN_AGENT, RealmClient, consoleTelemetry, observed, sqlStore } from '@fwa/runtime';
import type { Config, OpenedRealm, RealmLinkEvents, StartRealm } from '@fwa/runtime';
import type { ModelProvider, Timers } from '@fwa/ports';
import { selfBundle } from '@fwa/host-browser/messages';
import { FACTS_DATABASE, SESSION_DATABASE, realmOptions } from './realm-options.ts';
import { factStore, openDatabase, storeConnection } from './sql.ts';

/** The engine's own `fetch`, over wasi:http. Only the egress proxy's transport holds it. */
const outbound: typeof fetch = globalThis.fetch.bind(globalThis);
Object.defineProperty(globalThis, 'fetch', {
  configurable: false,
  writable: false,
  value: (): Promise<Response> => Promise.reject(new TypeError('only the egress proxy may make requests in this component')),
});

const timers: Timers = {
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
 * How many signals the component keeps in memory, for `self_traces` and
 * `self_metrics` to read. Every signal is also written to the console, which
 * the host gives the component as its standard streams: the component has no
 * files to write them to.
 */
const SIGNALS_KEPT = 10_000;

/** Secrets by variable name, from the host, read at each use and never copied (24.3). */
function hostSecrets(config: Config): Secrets {
  return {
    read: (id) => {
      const entry = config.secrets.names.find((name) => name.id === id);
      const value = entry === undefined ? undefined : getSecret(entry.variable);
      return Promise.resolve(value === undefined || value === '' ? err({ kind: 'SecretMissing', id }) : ok(value));
    },
  };
}

/** Hands what the realm said to the client, after the call that carried it has returned, as a channel would. */
function deliver(delivery: Delivery, events: RealmLinkEvents): void {
  for (const message of delivery.messages) queueMicrotask(() => events.line(message));
  const ended = delivery.ended;
  if (ended !== undefined) queueMicrotask(() => events.ended(ended));
}

function realmStarter(config: Config): StartRealm {
  return (events) => {
    let over = false;
    const watched: RealmLinkEvents = {
      line: (line) => {
        if (!over) events.line(line);
      },
      ended: (detail) => {
        if (over) return;
        over = true;
        events.ended(detail);
      },
    };
    deliver(
      startRealm(
        realmOptions.encode({
          pageCacheBytes: config.filesystem.pageCacheBytes,
          maxFileBytes: config.filesystem.maxFileBytes,
          maxLayerDepth: config.filesystem.maxLayerDepth,
          chunking: config.filesystem.chunking,
          stackBytes: QUICKJS_STACK_BYTES,
          sitePackages: SITE_PACKAGES,
          workspaceMount: config.workingDirectory,
        }),
      ),
      watched,
    );
    const kill = (): void => {
      killRealm();
      queueMicrotask(() => watched.ended('the realm was killed'));
    };
    return {
      send: (line) => {
        if (!over) deliver(sendToRealm(line), watched);
      },
      kill,
      // The realm is this session's own sandbox: leaving it is ending it.
      leave: kill,
    };
  };
}

export interface Opening {
  readonly session: string;
  readonly config: string;
  readonly selfBundle: string;
  readonly pyodideLock: string;
}

/**
 * Runs an export whose result's error is text. The bindings take a thrown
 * string as that error; anything else thrown would end the component.
 */
async function asResult<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    throw cause instanceof Error ? cause.message : String(cause);
  }
}

/** The component's `session` export, running the given model providers. */
export function sessionExport(providers: readonly ModelProvider[]): {
  open: (opening: Opening) => Promise<void>;
  send: (text: string) => Promise<string>;
  events: (start: number) => string[];
} {
  let opened: Option<AssembledSession> = none;
  /** Told when the main agent records that it stopped. */
  let turnEnded: () => void = () => undefined;
  const session = (): AssembledSession => {
    if (opened.kind === 'None') throw new Error('the session is not open');
    return opened.value;
  };
  const open = async (opening: Opening): Promise<void> => {
    if (opened.kind === 'Some') throw new Error('the session is already open');
    const config = parseSessionConfig(opening.config);
    if (config.browser.kind !== 'NoBrowser') throw new Error('this configuration is for the browser host (browser.kind is "Browser"); on this host it must be "NoBrowser"');
    const self = parseJson(selfBundle, opening.selfBundle);
    if (!self.ok) throw new Error(`the self bundle does not parse at ${self.error.path}: expected ${self.error.expected}`);
    const store = sqlStore(storeConnection(openDatabase(SESSION_DATABASE)), SESSION_DATABASE);
    // D31: the fact graph lives on the agent side, in its own database, never in the sandbox.
    const facts = factStore(openDatabase(FACTS_DATABASE));
    // The component reads the secrets: every signal passes the redaction of their values (OB5).
    const redact = await signalRedactor(
      config.secrets.names.map((name) => name.id),
      hostSecrets(config),
    );
    const telemetry = observed(consoleTelemetry(console, SIGNALS_KEPT), config.observability, redact);
    const transport = fetchTransport(outbound);
    const mint = createCredentialMint({ transport, now: timers.now });
    const assembled = await assembleSession({
      session: opening.session,
      config,
      self: self.value,
      store,
      facts,
      egress: (recovered) => createEgressProxy({ parameters: config.egress, secrets: hostSecrets(config), transport, mint, initialUsage: recovered.usage, handedOut: recovered.handedOut }),
      // No executors run here (7.3): no WASI tools, no compiled Python package can load, and no type check.
      profile: {
        wasiTools: 'NotOnThisHost',
        compiledPython: { kind: 'Bundled', wheels: [] },
        typecheck: { kind: 'NotOnThisHost', reason: 'the sandbox of the wasmtime host runs no JavaScript engine, and the TypeScript compiler is JavaScript' },
      },
      programHooks: none,
      pyodideLock: async () => opening.pyodideLock,
      openWorkspace: (prelude, realmLog): Promise<OpenedRealm> => RealmClient.open({ start: realmStarter(config), prelude, hardKillGraceMs: config.processKillGraceMs, log: realmLog }),
      timers,
      providers,
      telemetry,
      // A fault is logged as an error, on the console (31).
      notify: (notice) => {
        if (notice.kind === 'Event' && notice.actor === MAIN_AGENT && notice.event.kind === 'stopped') turnEnded();
      },
      // Nothing here can ask for an evaluation, so a configuration in the `propose` mode does not open.
      evaluation: none,
    });
    opened = { kind: 'Some', value: assembled };
  };

  const send = async (text: string): Promise<string> => {
    const running = session();
    // The component's event loop runs only while an export is called: this call lasts until the turn ends.
    const ended = new Promise<void>((resolve) => {
      turnEnded = resolve;
    });
    running.session.send(text, 'Next');
    await ended;
    const phase = running.session.stateOf(MAIN_AGENT).phase;
    return phase.kind === 'Stopped' ? phase.reason.kind : phase.kind;
  };

  return {
    open: (opening) => asResult(() => open(opening)),
    send: (text) => asResult(() => send(text)),
    events(start) {
      const running = session();
      return running.session.read(MAIN_AGENT, start, Number.MAX_SAFE_INTEGER).map((event) => wire.agentEvent.encode(event));
    },
  };
}
