// What the parts of the browser host say to each other (7.3). There are five
// places code runs: the page, the agent's Worker and the hook Worker the agent
// starts on the app origin, and the frame and the realm's Worker on the
// sandbox origin.
//
//   page  <->  agent     the client protocol (21.4), and the few things only a
//                        page can do: make the sandbox frame, ask a person for
//                        a key. Text, parsed with the codecs here.
//   agent  ->  frame     start a realm, end it. Trusted by the frame as the
//                        command line is trusted by a realm process: it comes
//                        from the one page that may embed it.
//   frame  ->  agent     a realm ended. Text, parsed as untrusted input.
//   agent <->  realm     the realm protocol of every host, one encoded message
//                        per posted string. What the realm sends is untrusted
//                        input and is parsed by the realm client.
//   realm <->  page      only where the page keeps an opaque realm's workspace
//                        (the demo): the database to keep, and whether it was.
//   agent <->  hooks     QuickJS to start with (`HookWorkerStart`), then the
//                        hook thread's messages of every host with threads
//                        (`@fwa/host-node/hook-queue`), posted as they are: the
//                        Worker is the agent's own, of its origin, and runs
//                        nothing but hooks in QuickJS with no capabilities.
//
// Nothing here uses a browser type, so the server that builds the pages can
// read the same definitions.

import { deferred, fields, integer, list, oneOf, string, tagged } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Identity } from '@fwa/core';
import type { SourceFile } from '@fwa/self';

// --- what the app origin serves to its own Worker ---------------------------------------------------

/**
 * Where the app origin serves what the agent's Worker reads when it starts,
 * relative to the page: each is read from where the reader's own script came
 * from, so the host works under a base path, as a static site does.
 */
export const PATHS = {
  boot: 'host/boot.json',
  self: 'host/self.json',
  sqliteWasm: 'host/sqlite3.wasm',
  quickjsWasm: 'host/quickjs.wasm',
  pyodideWasm: 'host/pyodide.asm.wasm',
  pyodideStdlib: 'host/python_stdlib.zip',
  pyodideLock: 'host/pyodide-lock.json',
  typescript: 'host/typescript.js',
  typescriptLibrary: 'host/typescript-lib.json',
  agentWorker: 'agent.js',
  installers: 'installers.js',
  page: 'page.js',
  frame: 'frame.html',
  frameScript: 'frame.js',
  realmWorker: 'realm.js',
  hookWorker: 'hooks.js',
} as const;

/**
 * What the realm's Worker posts to the frame once its script has run and it
 * listens for its start. The frame sends the start only then: a message posted
 * to a module Worker before its script has run is not reliably delivered
 * (WebKit), and a realm that never hears its start never answers.
 */
export const REALM_LISTENING = 'fwa-realm-listening';

/** One of the compiler's library files (`lib.es2023.d.ts` and the rest), which the type checker reads (30.3). */
export interface TypescriptLibraryFile {
  readonly name: string;
  readonly text: string;
}

/** What `PATHS.typescriptLibrary` serves: every library file, in one. Built when the realm first checks types (3.8). */
export const typescriptLibrary: Codec<readonly TypescriptLibraryFile[]> = deferred(() => list(fields<TypescriptLibraryFile>({ name: string, text: string })));

/** The directory of the app origin's private files that holds the secrets (24.4). The agent keeps them there; the page can forget them. */
export const SECRETS_DIRECTORY = 'fwa-secrets';

/**
 * Where the app origin serves a WASI tool that `run_command` runs (D5). Apart
 * from `sqliteWasm` above, which is the database engine both Workers store
 * with: the tool named `sqlite3` is the command an agent runs on a file.
 */
export function wasiToolPath(name: string): string {
  return `host/tools/${name}.wasm`;
}

/**
 * The SQLite build both Workers run: the official `@sqlite.org/sqlite-wasm`
 * package at this version, and the hash of its `sqlite3.wasm`. The server
 * checks the file it serves against it, and each Worker checks the bytes it is
 * given.
 */
export const SQLITE_WASM = { version: '3.54.1-build1', sha256: 'b8a92a19f441a90ff2339fe988fbe317c4adf3ed844096f12aee04aa72d58257' } as const;

/** What the server that serves the app origin was started with. Every field is required. */
export interface BootInfo {
  readonly session: string;
  /** The configuration, as the JSON text of the file. The Worker parses it (19.2). */
  readonly config: string;
  /** How many frames may wait for the page before it is made to reattach (A4). */
  readonly followQueue: number;
}

export const bootInfo: Codec<BootInfo> = fields<BootInfo>({ session: string, config: string, followQueue: integer });

/** What the build is made of (section 16), read from the repository by the server. */
export interface SelfBundle {
  readonly identity: Identity;
  readonly packages: readonly { readonly name: string; readonly version: string }[];
  readonly sources: readonly SourceFile[];
  readonly design: string;
}

export const selfBundle: Codec<SelfBundle> = fields<SelfBundle>({
  identity: fields<Identity>({ name: string, version: string, commit: string, host: string }),
  packages: list(fields<{ readonly name: string; readonly version: string }>({ name: string, version: string })),
  sources: list(fields<SourceFile>({ path: string, text: string })),
  design: string,
});

// --- page -> agent -----------------------------------------------------------------------------------

/** One request of the client protocol. The bodies are the protocol's own encodings. */
export type ClientCall =
  | { readonly kind: 'Session' }
  | { readonly kind: 'Graph' }
  | { readonly kind: 'Page'; readonly conversation: string; readonly from: number; readonly limit: number }
  /** `body` is a `client.sendRequest`. */
  | { readonly kind: 'Send'; readonly body: string }
  | { readonly kind: 'Stop' }
  /** Follows a conversation. Frames are sent while the page has given credit for them. */
  | { readonly kind: 'Follow'; readonly conversation: string; readonly from: number; readonly credit: number }
  /** The page has handled this many more frames of follow `follow`. */
  | { readonly kind: 'Credit'; readonly follow: number; readonly frames: number }
  | { readonly kind: 'Unfollow'; readonly follow: number }
  /** One directory of an agent's workspace; the answer is a `client.workspaceListing`. */
  | { readonly kind: 'Files'; readonly conversation: string; readonly path: string }
  /** A piece of one file; the answer is a `client.filePiece`. */
  | { readonly kind: 'File'; readonly conversation: string; readonly path: string; readonly offset: number; readonly length: number }
  /** The prompt templates the user may run; the answer is a `client.commandList`. */
  | { readonly kind: 'Commands' }
  /** `body` is a `client.commandRequest`; the answer is a `client.commandSent`. */
  | { readonly kind: 'Command'; readonly body: string }
  /**
   * Any other call of the client protocol that is answered once (32.3):
   * `body` is a `client.channelCall` other than `Hello`, `Follow` and
   * `Unfollow`, and the answer is a `client.channelAnswer`, as over a channel.
   */
  | { readonly kind: 'Ask'; readonly body: string };

export const clientCall: Codec<ClientCall> = tagged<ClientCall, 'kind'>('kind', {
  Session: {},
  Graph: {},
  Page: { conversation: string, from: integer, limit: integer },
  Send: { body: string },
  Stop: {},
  Follow: { conversation: string, from: integer, credit: integer },
  Credit: { follow: integer, frames: integer },
  Unfollow: { follow: integer },
  Files: { conversation: string, path: string },
  File: { conversation: string, path: string, offset: integer, length: integer },
  Commands: {},
  Command: { body: string },
  Ask: { body: string },
});

/** Where the agent keeps the secrets a person gives it. */
export type SecretKeeping = 'Device' | 'Memory';

export type ToAgent =
  | { readonly kind: 'Call'; readonly id: number; readonly call: ClientCall }
  /**
   * Values for the secrets the agent asked for, by the name each is stored
   * under. `Device`: kept in the app origin's storage, and read from there
   * after a reload. `Memory`: held by this Worker alone, and gone with it.
   */
  | { readonly kind: 'Secrets'; readonly values: readonly { readonly name: string; readonly value: string }[]; readonly keep: SecretKeeping }
  /** The sandbox frame is up; the message carries the port to it. */
  | { readonly kind: 'SandboxOpened' }
  | { readonly kind: 'SandboxFailed'; readonly detail: string }
  /**
   * The page is about to end this Worker. It opens no database file from
   * now on. It answers `Closed` once any opening has settled and SQLite
   * has relinquished the exclusive handles on this origin.
   */
  | { readonly kind: 'Close' };

export const toAgent: Codec<ToAgent> = tagged<ToAgent, 'kind'>('kind', {
  Call: { id: integer, call: clientCall },
  Secrets: { values: list(fields<{ readonly name: string; readonly value: string }>({ name: string, value: string })), keep: oneOf(['Device', 'Memory']) },
  SandboxOpened: {},
  SandboxFailed: { detail: string },
  Close: {},
});

// --- agent -> page -----------------------------------------------------------------------------------

export type ClientReply =
  /** `body` is the protocol's encoding of the answer; empty where there is none. */
  | { readonly kind: 'Ok'; readonly body: string }
  /** `error` is a `client.clientError`. */
  | { readonly kind: 'Refused'; readonly error: string }
  /** One frame of a followed conversation: a `client.frame`. */
  | { readonly kind: 'Frame'; readonly frame: string }
  /** The follow is over. `error` is a `client.clientError`, or empty when the page ended it. */
  | { readonly kind: 'FollowEnded'; readonly error: string };

export const clientReply: Codec<ClientReply> = tagged<ClientReply, 'kind'>('kind', {
  Ok: { body: string },
  Refused: { error: string },
  Frame: { frame: string },
  FollowEnded: { error: string },
});

export type FromAgent =
  /** The agent will not start, and why. Nothing is tried again. */
  | { readonly kind: 'Refused'; readonly detail: string }
  /** These secrets are not in the app origin's storage; a person has to give them once. */
  | { readonly kind: 'NeedSecrets'; readonly names: readonly string[] }
  /** Make the frame from this origin and send back the port to it. */
  | { readonly kind: 'OpenSandbox'; readonly origin: string }
  /**
   * The step of opening the session the agent has started, in words. The page
   * names the last one when the agent takes too long over it.
   */
  | { readonly kind: 'Opening'; readonly step: string }
  /** The session is open: the client protocol is served from here on. */
  | { readonly kind: 'Ready' }
  | { readonly kind: 'Reply'; readonly id: number; readonly reply: ClientReply }
  /** Something a person looking for a fault would want to see. */
  | { readonly kind: 'Diagnostic'; readonly text: string }
  /** The answer to `Close`: the Worker can be ended. */
  | { readonly kind: 'Closed' };

export const fromAgent: Codec<FromAgent> = tagged<FromAgent, 'kind'>('kind', {
  Refused: { detail: string },
  NeedSecrets: { names: list(string) },
  OpenSandbox: { origin: string },
  Opening: { step: string },
  Ready: {},
  Reply: { id: integer, reply: clientReply },
  Diagnostic: { text: string },
  Closed: {},
});

// --- frame -> agent ----------------------------------------------------------------------------------

/** What the frame tells the agent. It comes from the sandbox origin: untrusted. */
export type FromFrame = { readonly kind: 'Ended'; readonly generation: number; readonly detail: string };

export const fromFrame: Codec<FromFrame> = tagged<FromFrame, 'kind'>('kind', { Ended: { generation: integer, detail: string } });

// --- agent -> frame -> realm -------------------------------------------------------------------------

/**
 * What a realm is started with. It is posted, not encoded: it carries the
 * binaries, which the realm cannot fetch (section 11).
 */
export interface RealmInit {
  readonly pageCacheBytes: number;
  readonly maxFileBytes: number;
  readonly maxLayerDepth: number;
  /** How the workspace cuts content into chunks (6.2): `filesystem.chunking`, one number each. */
  readonly chunkMinBytes: number;
  readonly chunkAverageBytes: number;
  readonly chunkMaxBytes: number;
  readonly stackBytes: number;
  readonly sitePackages: string;
  readonly workspaceMount: string;
  readonly sqliteWasm: ArrayBuffer;
  readonly quickjsWasm: ArrayBuffer;
  readonly pyodideWasm: ArrayBuffer;
  readonly pyodideStdlib: ArrayBuffer;
  readonly pyodideLock: ArrayBuffer;
  /** The TypeScript compiler's source, for the TypeScript indexer (22.7). */
  readonly typescript: ArrayBuffer;
  /** The compiler's library files, for `typecheck` (30.3), as `typescriptLibrary` encodes them. Decoded at the first check. */
  readonly typescriptLibrary: ArrayBuffer;
  /** The WASI tools, by command name. The realm checks each against its pin and does not start with one that differs (S8). */
  readonly wasiTools: readonly RealmInitTool[];
}

export interface RealmInitTool {
  readonly name: string;
  readonly wasm: ArrayBuffer;
}

/** The tools of a posted start message, or nothing when they are not a list of names and buffers. */
export function readRealmInitTools(value: unknown): readonly RealmInitTool[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tools: RealmInitTool[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const name: unknown = Reflect.get(entry, 'name');
    const wasm: unknown = Reflect.get(entry, 'wasm');
    if (typeof name !== 'string' || !(wasm instanceof ArrayBuffer)) return undefined;
    tools.push({ name, wasm });
  }
  return tools;
}

// --- agent -> hook Worker ---------------------------------------------------------------------------

/**
 * What the hook Worker is started with (H3): QuickJS, which it compiles once,
 * and the limits of each hook's instance. Posted, not encoded: it carries the
 * binary, which the Worker does not fetch.
 */
export interface HookWorkerStart {
  readonly quickjsWasm: ArrayBuffer;
  readonly memoryBytes: number;
  readonly stackBytes: number;
}

/** Reads a posted value as a `HookWorkerStart`, or says what is wrong with it. */
export function readHookWorkerStart(value: unknown): HookWorkerStart | string {
  if (typeof value !== 'object' || value === null) return 'the start message is not an object';
  const quickjsWasm: unknown = Reflect.get(value, 'quickjsWasm');
  const memoryBytes: unknown = Reflect.get(value, 'memoryBytes');
  const stackBytes: unknown = Reflect.get(value, 'stackBytes');
  if (!(quickjsWasm instanceof ArrayBuffer)) return 'quickjsWasm is not a buffer';
  if (typeof memoryBytes !== 'number' || !Number.isSafeInteger(memoryBytes)) return 'memoryBytes is not a whole number';
  if (typeof stackBytes !== 'number' || !Number.isSafeInteger(stackBytes)) return 'stackBytes is not a whole number';
  return { quickjsWasm, memoryBytes, stackBytes };
}

// --- realm <-> page, through the frame, where the page keeps an opaque realm's workspace ----------------

/**
 * The realm's database, as a file's bytes, committed and to be kept before
 * the realm's next answer leaves it. From the sandbox: untrusted, and read
 * with `readWorkspaceSave`.
 */
export interface WorkspaceSave {
  readonly kind: 'Save';
  readonly sequence: number;
  readonly database: ArrayBuffer;
}

/** The page's answer: kept, or not kept, and then the realm keeps its workspace in memory alone and sends no more. */
export interface WorkspaceSaved {
  readonly kind: 'Saved';
  readonly sequence: number;
  readonly kept: 'Stored' | 'NotStored';
}

export function readWorkspaceSave(value: unknown): WorkspaceSave | undefined {
  if (typeof value !== 'object' || value === null || Reflect.get(value, 'kind') !== 'Save') return undefined;
  const sequence: unknown = Reflect.get(value, 'sequence');
  const database: unknown = Reflect.get(value, 'database');
  return Number.isSafeInteger(sequence) && typeof sequence === 'number' && database instanceof ArrayBuffer ? { kind: 'Save', sequence, database } : undefined;
}

export function readWorkspaceSaved(value: unknown): WorkspaceSaved | undefined {
  if (typeof value !== 'object' || value === null || Reflect.get(value, 'kind') !== 'Saved') return undefined;
  const sequence: unknown = Reflect.get(value, 'sequence');
  const kept: unknown = Reflect.get(value, 'kept');
  return typeof sequence === 'number' && (kept === 'Stored' || kept === 'NotStored') ? { kind: 'Saved', sequence, kept } : undefined;
}

/** The number fields of `RealmInit`, and its text and binary fields, for the realm's own check of what it was given. */
export const REALM_INIT_NUMBERS = ['pageCacheBytes', 'maxFileBytes', 'maxLayerDepth', 'chunkMinBytes', 'chunkAverageBytes', 'chunkMaxBytes', 'stackBytes'] as const;
export const REALM_INIT_TEXTS = ['sitePackages', 'workspaceMount'] as const;
export const REALM_INIT_BINARIES = ['sqliteWasm', 'quickjsWasm', 'pyodideWasm', 'pyodideStdlib', 'pyodideLock', 'typescript', 'typescriptLibrary'] as const;

/** Reads a posted value as a `RealmInit`, or says what is wrong with it. */
export function readRealmInit(value: unknown): RealmInit | string {
  if (typeof value !== 'object' || value === null) return 'the start message is not an object';
  const field = (name: string): unknown => Reflect.get(value, name);
  for (const name of REALM_INIT_NUMBERS) if (!Number.isSafeInteger(field(name))) return `${name} is not a whole number`;
  for (const name of REALM_INIT_TEXTS) if (typeof field(name) !== 'string') return `${name} is not text`;
  for (const name of REALM_INIT_BINARIES) if (!(field(name) instanceof ArrayBuffer)) return `${name} is not a buffer`;
  if (readRealmInitTools(field('wasiTools')) === undefined) return 'wasiTools is not a list of names and buffers';
  // Checked field by field above; the type says the same.
  return value as RealmInit;
}
