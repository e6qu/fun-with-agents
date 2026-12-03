// What the demo keeps in this browser, and how it is removed. The origin of
// the project's site is shared by every Pages site of its account, so only
// what the demo writes is removed, each thing by its name, and never the whole
// origin's storage.
//
//   the session      localStorage `fwa-demo.session`: which agent it runs, the
//                    mark its workspace carries, and whether that is stored
//   the workspace    IndexedDB `fwa-demo`: the realm's database and the mark
//   the agent's log  the app origin's private files, `fwa-agent/` (`agent.ts`)
//   the keys         `fwa-secrets/<name>` when "remember" was ticked
//                    (`secrets.ts`), and the workspace ID that goes with a
//                    Claude key, in localStorage `fwa-demo.workspace-id`
//
// The workspace agrees with the log by construction: the realm sends its
// database each time it has committed a change, and its next answer to the
// agent waits until the page has stored it (`realm-worker.ts`). The stored
// workspace is never behind the log; it can be ahead by the one request whose
// answer the agent had not yet recorded, which the agent's recovery handles as
// after a crash of a realm on any host (K1, K2). A session is continued only
// when its record, a workspace with its mark and the log are all there.
// Anything else is removed whole, and the page says so.

import { none } from '@fwa/core';
import type { Option } from '@fwa/core';
import { fields, oneOf, parseJson, string, tagged } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { message } from '@fwa/ui-web/page';
import { SECRETS_DIRECTORY } from '../../messages/messages.ts';
import type { WorkspaceKeeper } from '../page/host-page.ts';
import { DEMO_KEY_NAMES, DEMO_VENDORS } from './boot.ts';
import type { DemoVendor } from './boot.ts';

/** The directory of the agent's databases in the app origin's private file system (`agent.ts`). */
const AGENT_DIRECTORY = 'fwa-agent';
/** Every key the demo writes to localStorage starts with this. */
const LOCAL_PREFIX = 'fwa-demo.';
const SESSION_KEY = `${LOCAL_PREFIX}session`;
const WORKSPACE_ID_KEY = `${LOCAL_PREFIX}workspace-id`;
const DATABASE = 'fwa-demo';
const STORE = 'workspace';
const RECORD = 'current';
/** How long the agent's files are waited for after its Worker was ended: they are let go a moment later. */
const LOG_WAIT_MS = 6000;

export type DemoAgent = 'scripted' | DemoVendor;

export interface SessionRecord {
  readonly mark: string;
  readonly agent: DemoAgent;
  readonly workspace: { readonly kind: 'Stored' } | { readonly kind: 'Memory'; readonly why: string };
}

const sessionRecord: Codec<SessionRecord> = fields<SessionRecord>({
  mark: string,
  agent: oneOf(['scripted', ...DEMO_VENDORS]),
  workspace: tagged<SessionRecord['workspace'], 'kind'>('kind', { Stored: {}, Memory: { why: string } }),
});

/** What a visit finds: nothing, a session to continue, or the remains of one that cannot be, and why. */
export type Found = { readonly kind: 'Nothing' } | { readonly kind: 'Session'; readonly record: SessionRecord; readonly database: ArrayBuffer } | { readonly kind: 'Unusable'; readonly why: string };

function isDomError(cause: unknown, name: string): boolean {
  return cause instanceof DOMException && cause.name === name;
}

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch (cause) {
    throw new Error(`this browser's local storage could not be read: ${message(cause)}`);
  }
}

function writeLocal(key: string, value: string | undefined): void {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch (cause) {
    throw new Error(`this browser's local storage could not be written: ${message(cause)}`);
  }
}

function request<T>(made: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    made.onsuccess = () => resolve(made.result);
    made.onerror = () => reject(made.error ?? new Error('IndexedDB failed'));
  });
}

/** Runs `use` on the demo's database, opened for it alone and closed after, so that nothing here holds it open. */
async function withDatabase<T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const opening = indexedDB.open(DATABASE, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore(STORE);
  const db = await request(opening);
  try {
    const transaction = db.transaction(STORE, mode, { durability: 'strict' });
    const result = request(use(transaction.objectStore(STORE)));
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('the IndexedDB transaction was aborted'));
    });
    return await result;
  } finally {
    db.close();
  }
}

async function readWorkspace(): Promise<{ readonly mark: string; readonly database: ArrayBuffer } | undefined> {
  const databases = await indexedDB.databases();
  if (!databases.some((entry) => entry.name === DATABASE)) return undefined;
  const value: unknown = await withDatabase('readonly', (store) => store.get(RECORD));
  if (typeof value !== 'object' || value === null) return undefined;
  const mark: unknown = Reflect.get(value, 'mark');
  const database: unknown = Reflect.get(value, 'database');
  return typeof mark === 'string' && database instanceof ArrayBuffer ? { mark, database } : undefined;
}

async function forgetWorkspace(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const deleting = indexedDB.deleteDatabase(DATABASE);
    deleting.onsuccess = () => resolve();
    deleting.onerror = () => reject(deleting.error ?? new Error('the stored workspace could not be deleted'));
  });
}

async function hasLog(): Promise<boolean> {
  try {
    await (await navigator.storage.getDirectory()).getDirectoryHandle(AGENT_DIRECTORY);
    return true;
  } catch (cause) {
    if (isDomError(cause, 'NotFoundError')) return false;
    throw cause;
  }
}

/** Removes the agent's databases. An agent's Worker holds them open while it runs; one just ended lets go of them a moment later. */
async function forgetLog(): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await (await navigator.storage.getDirectory()).removeEntry(AGENT_DIRECTORY, { recursive: true });
      return;
    } catch (cause) {
      if (isDomError(cause, 'NotFoundError')) return;
      if (!isDomError(cause, 'NoModificationAllowedError') && !isDomError(cause, 'InvalidModificationError')) throw cause;
      if (Date.now() - started > LOG_WAIT_MS) throw new Error('the demo is open in another tab of this browser, which holds its session. Close that tab, then try again here');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** What this browser holds of the demo's session. */
export async function readStored(): Promise<Found> {
  const text = readLocal(SESSION_KEY);
  const [log, workspace] = await Promise.all([hasLog(), readWorkspace()]);
  if (text === null) return log || workspace !== undefined ? { kind: 'Unusable', why: 'parts of an earlier session were stored with no record of which session they belong to' } : { kind: 'Nothing' };
  const parsed = parseJson(sessionRecord, text);
  if (!parsed.ok) return { kind: 'Unusable', why: `its record does not parse at ${parsed.error.path}` };
  const record = parsed.value;
  if (record.workspace.kind === 'Memory') return { kind: 'Unusable', why: `its workspace was not stored: ${record.workspace.why}` };
  if (workspace === undefined || workspace.mark !== record.mark) return { kind: 'Unusable', why: 'its workspace is not stored in this browser' };
  if (!log) return { kind: 'Unusable', why: "the agent's log of it is not stored in this browser" };
  return { kind: 'Session', record, database: workspace.database };
}

/** Removes the session: its log first, which fails while another tab runs it, then its record and its workspace. Keys stay. */
export async function forgetSession(): Promise<void> {
  await forgetLog();
  writeLocal(SESSION_KEY, undefined);
  await forgetWorkspace();
}

/** Records a new session of `agent`, with a mark its workspace will carry. Any earlier one must have been forgotten. */
export function recordSession(agent: DemoAgent): SessionRecord {
  const record: SessionRecord = { mark: crypto.randomUUID(), agent, workspace: { kind: 'Stored' } };
  writeLocal(SESSION_KEY, sessionRecord.encode(record));
  return record;
}

async function secretsDirectory(): Promise<FileSystemDirectoryHandle | undefined> {
  try {
    return await (await navigator.storage.getDirectory()).getDirectoryHandle(SECRETS_DIRECTORY);
  } catch (cause) {
    if (isDomError(cause, 'NotFoundError')) return undefined;
    throw cause;
  }
}

/** Whether a key is remembered on this device under `name`. */
export async function isRemembered(name: string): Promise<boolean> {
  const directory = await secretsDirectory();
  if (directory === undefined) return false;
  try {
    return (await (await directory.getFileHandle(name)).getFile()).size > 0;
  } catch (cause) {
    if (isDomError(cause, 'NotFoundError')) return false;
    throw cause;
  }
}

/** Forgets a remembered key, and, with the Claude key, the workspace ID that goes with it. */
export async function forgetKey(vendor: DemoVendor): Promise<void> {
  if (vendor === 'claude') writeLocal(WORKSPACE_ID_KEY, undefined);
  const directory = await secretsDirectory();
  if (directory === undefined) return;
  try {
    await directory.removeEntry(DEMO_KEY_NAMES[vendor]);
  } catch (cause) {
    if (!isDomError(cause, 'NotFoundError')) throw cause;
  }
}

/** The workspace ID stored with a remembered Claude key, or nothing. */
export function rememberedWorkspaceId(): string {
  return readLocal(WORKSPACE_ID_KEY) ?? '';
}

/** Stores the workspace ID with a Claude key the visitor asked to be remembered; an empty one is none. */
export function rememberWorkspaceId(id: string): void {
  writeLocal(WORKSPACE_ID_KEY, id === '' ? undefined : id);
}

/** Removes everything the demo stored in this browser, and nothing else. The agent must have been ended first. */
export async function forgetEverything(): Promise<void> {
  await forgetSession();
  for (const vendor of DEMO_VENDORS) await forgetKey(vendor);
  // The directory the agent made for keys goes too, when nothing else is in it.
  try {
    await (await navigator.storage.getDirectory()).removeEntry(SECRETS_DIRECTORY);
  } catch (cause) {
    if (!isDomError(cause, 'NotFoundError') && !isDomError(cause, 'InvalidModificationError')) throw cause;
  }
  const ours: string[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key !== null && key.startsWith(LOCAL_PREFIX)) ours.push(key);
  }
  for (const key of ours) writeLocal(key, undefined);
}

/** Whether the demo holds anything in this browser: whether "Clear stored data" has anything to remove. */
export async function holdsAnything(): Promise<boolean> {
  if ((await readStored()).kind !== 'Nothing') return true;
  for (const vendor of DEMO_VENDORS) if (await isRemembered(DEMO_KEY_NAMES[vendor])) return true;
  try {
    for (let index = 0; index < localStorage.length; index += 1) if (localStorage.key(index)?.startsWith(LOCAL_PREFIX) === true) return true;
  } catch (cause) {
    throw new Error(`this browser's local storage could not be read: ${message(cause)}`);
  }
  return false;
}

function size(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/** The keeper of one session's workspace, which can be closed: it then keeps nothing more, once the save under way is done. */
export interface DemoKeeper extends WorkspaceKeeper {
  readonly close: () => Promise<void>;
}

/**
 * Keeps the workspace of the session `record` in IndexedDB, up to `limit`
 * bytes. Past the limit, or when the browser will not store it, the stored
 * workspace is removed, the record says why, and `say` tells the visitor: the
 * session goes on in memory, and the next visit cannot continue it.
 */
export function workspaceKeeper(record: SessionRecord, limit: number, kept: Option<ArrayBuffer>, say: (text: string) => void): DemoKeeper {
  let first = kept;
  let closed = false;
  let saving: Promise<unknown> = Promise.resolve();
  const notStored = async (why: string): Promise<'NotStored'> => {
    // The record first: a visit that finds it so never continues from a workspace left behind.
    writeLocal(SESSION_KEY, sessionRecord.encode({ ...record, workspace: { kind: 'Memory', why } }));
    await forgetWorkspace();
    say(`The workspace is no longer stored in this browser: ${why}. It is kept in this tab's memory and the session goes on, but a reload will start a new one.`);
    return 'NotStored';
  };
  const save = async (database: ArrayBuffer): Promise<'Stored' | 'NotStored'> => {
    if (closed) return 'NotStored';
    if (database.byteLength > limit) return notStored(`it has grown to ${size(database.byteLength)}, past this demo's limit of ${size(limit)}`);
    try {
      await withDatabase('readwrite', (store) => store.put({ mark: record.mark, database }, RECORD));
      return 'Stored';
    } catch (cause) {
      return notStored(`this browser would not store it (${message(cause)})`);
    }
  };
  return {
    stored: () => {
      const value = first;
      first = none;
      return Promise.resolve(value);
    },
    save: (database) => {
      const done = save(database).catch((cause: unknown) => {
        say(`The workspace could not be stored, nor its record changed: ${message(cause)}. Clear the stored data before you reload.`);
        return 'NotStored' as const;
      });
      saving = done;
      return done;
    },
    close: async () => {
      closed = true;
      await saving;
    },
  };
}
