// What the demo keeps in this browser, and how it is removed. The origin of
// the project's site is shared by every Pages site of its account, so only
// what the demo writes is removed, each thing by its name, and never the whole
// origin's storage.
//
//   the sessions     localStorage `fwa-demo.home`: each session's name, the
//                    start of its first message, when it was last at work,
//                    and whether it is pinned (design 32.6)
//   a session        localStorage `fwa-demo.session`, and `fwa-demo.session.<name>`
//                    for each but the first: which agent it runs, the mark its
//                    workspace carries, and whether that is stored
//   its workspace    IndexedDB `fwa-demo`, record `current`, or `session:<name>`:
//                    the realm's database and the mark
//   its agent's log  the app origin's private files, `fwa-agent/`, or
//                    `fwa-agent-<name>/` (`agent.ts`)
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
//
// Each session has a sandbox of its own, as every session in the browser does
// (design 28.9): two sessions never share a workspace, so each one's workspace
// agrees with its own log as above. The first session keeps the names the demo
// had when it kept one session, so a session stored then is continued.

import { none } from '@fwa/core';
import type { Option } from '@fwa/core';
import { boolean, client, fields, list, oneOf, optional, integer, parseJson, string, tagged } from '@fwa/codec';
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
const HOME_KEY = `${LOCAL_PREFIX}home`;
const CURRENT_KEY = `${LOCAL_PREFIX}current`;
const WORKSPACE_ID_KEY = `${LOCAL_PREFIX}workspace-id`;
const DATABASE = 'fwa-demo';
const STORE = 'workspace';
const RECORD = 'current';

/** The demo's first session: the one it kept when it kept one. */
export const FIRST_SESSION = 'main';

/** Where one session is kept. */
export interface SessionPlace {
  readonly name: string;
  /** Its record in localStorage. */
  readonly recordKey: string;
  /** Its agent's databases, in the app origin's private files. */
  readonly logDirectory: string;
  /** Its workspace's record in IndexedDB. */
  readonly workspaceRecord: string;
}

/** Where the session called `name` is kept. The name is checked first: it is part of each of these names. */
export function placeOf(name: string): SessionPlace {
  const problem = client.homeNameProblem('session', name);
  if (problem.kind === 'Some') throw new Error(problem.value);
  if (name === FIRST_SESSION) return { name, recordKey: SESSION_KEY, logDirectory: AGENT_DIRECTORY, workspaceRecord: RECORD };
  return { name, recordKey: `${SESSION_KEY}.${name}`, logDirectory: `${AGENT_DIRECTORY}-${name}`, workspaceRecord: `session:${name}` };
}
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
    throw new Error(`couldn't read local storage: ${message(cause)}`);
  }
}

function writeLocal(key: string, value: string | undefined): void {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch (cause) {
    throw new Error(`couldn't write local storage: ${message(cause)}`);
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

async function readWorkspace(place: SessionPlace): Promise<{ readonly mark: string; readonly database: ArrayBuffer } | undefined> {
  const databases = await indexedDB.databases();
  if (!databases.some((entry) => entry.name === DATABASE)) return undefined;
  const value: unknown = await withDatabase('readonly', (store) => store.get(place.workspaceRecord));
  if (typeof value !== 'object' || value === null) return undefined;
  const mark: unknown = Reflect.get(value, 'mark');
  const database: unknown = Reflect.get(value, 'database');
  return typeof mark === 'string' && database instanceof ArrayBuffer ? { mark, database } : undefined;
}

/** Removes one session's workspace, and leaves the others'. */
async function forgetWorkspace(place: SessionPlace): Promise<void> {
  const databases = await indexedDB.databases();
  if (!databases.some((entry) => entry.name === DATABASE)) return;
  await withDatabase('readwrite', (store) => store.delete(place.workspaceRecord));
  // The last session's going takes the database with it: the demo leaves nothing it does not use.
  if ((await withDatabase('readonly', (store) => store.count())) === 0) await forgetWorkspaces();
}

/** Removes every session's workspace: the whole database. */
async function forgetWorkspaces(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const deleting = indexedDB.deleteDatabase(DATABASE);
    deleting.onsuccess = () => resolve();
    deleting.onerror = () => reject(deleting.error ?? new Error('the stored workspace could not be deleted'));
  });
}

async function hasLog(place: SessionPlace): Promise<boolean> {
  try {
    await (await navigator.storage.getDirectory()).getDirectoryHandle(place.logDirectory);
    return true;
  } catch (cause) {
    if (isDomError(cause, 'NotFoundError')) return false;
    throw cause;
  }
}

/** Removes the agent's databases. An agent's Worker holds them open while it runs; one just ended lets go of them a moment later. */
async function forgetLog(place: SessionPlace): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await (await navigator.storage.getDirectory()).removeEntry(place.logDirectory, { recursive: true });
      return;
    } catch (cause) {
      if (isDomError(cause, 'NotFoundError')) return;
      if (!isDomError(cause, 'NoModificationAllowedError') && !isDomError(cause, 'InvalidModificationError')) throw cause;
      if (Date.now() - started > LOG_WAIT_MS) throw new Error(`session ${place.name} is open in another tab. Close it, then try again`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** What this browser holds of a session. */
export async function readStored(place: SessionPlace): Promise<Found> {
  const text = readLocal(place.recordKey);
  const [log, workspace] = await Promise.all([hasLog(place), readWorkspace(place)]);
  if (text === null) return log || workspace !== undefined ? { kind: 'Unusable', why: 'its record is missing' } : { kind: 'Nothing' };
  const parsed = parseJson(sessionRecord, text);
  if (!parsed.ok) return { kind: 'Unusable', why: `its record doesn't parse at ${parsed.error.path}` };
  const record = parsed.value;
  if (record.workspace.kind === 'Memory') return { kind: 'Unusable', why: `its workspace wasn't saved (${record.workspace.why})` };
  if (workspace === undefined || workspace.mark !== record.mark) return { kind: 'Unusable', why: 'its workspace is missing' };
  if (!log) return { kind: 'Unusable', why: "the agent's log is missing" };
  return { kind: 'Session', record, database: workspace.database };
}

/** Removes the session: its log first, which fails while another tab runs it, then its record and its workspace. Keys stay. */
export async function forgetSession(place: SessionPlace): Promise<void> {
  await forgetLog(place);
  writeLocal(place.recordKey, undefined);
  await forgetWorkspace(place);
}

/** Records a new session of `agent`, with a mark its workspace will carry. Any earlier one must have been forgotten. */
export function recordSession(place: SessionPlace, agent: DemoAgent): SessionRecord {
  const record: SessionRecord = { mark: crypto.randomUUID(), agent, workspace: { kind: 'Stored' } };
  writeLocal(place.recordKey, sessionRecord.encode(record));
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
  // Each session's log first: one open in another tab cannot be removed, and the clear stops there.
  for (const name of storedNames()) await forgetLog(placeOf(name));
  await forgetWorkspaces();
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

/** Whether the demo holds anything in this browser: whether "Clear data" has anything to remove. */
export async function holdsAnything(): Promise<boolean> {
  for (const name of storedNames()) if ((await readStored(placeOf(name))).kind !== 'Nothing') return true;
  for (const vendor of DEMO_VENDORS) if (await isRemembered(DEMO_KEY_NAMES[vendor])) return true;
  try {
    for (let index = 0; index < localStorage.length; index += 1) if (localStorage.key(index)?.startsWith(LOCAL_PREFIX) === true) return true;
  } catch (cause) {
    throw new Error(`couldn't read local storage: ${message(cause)}`);
  }
  return false;
}

function size(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/** Why the workspace is not kept in this browser: it is no longer stored, or it could not be, nor its record changed. */
export type StoreProblem = { readonly kind: 'NotStored'; readonly why: string } | { readonly kind: 'Failed'; readonly why: string };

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
export function workspaceKeeper(place: SessionPlace, record: SessionRecord, limit: number, kept: Option<ArrayBuffer>, say: (problem: StoreProblem) => void): DemoKeeper {
  let first = kept;
  let closed = false;
  let saving: Promise<unknown> = Promise.resolve();
  const notStored = async (why: string): Promise<'NotStored'> => {
    // The record first: a visit that finds it so never continues from a workspace left behind.
    writeLocal(place.recordKey, sessionRecord.encode({ ...record, workspace: { kind: 'Memory', why } }));
    await forgetWorkspace(place);
    say({ kind: 'NotStored', why });
    return 'NotStored';
  };
  const save = async (database: ArrayBuffer): Promise<'Stored' | 'NotStored'> => {
    if (closed) return 'NotStored';
    if (database.byteLength > limit) return notStored(`${size(database.byteLength)}, over the ${size(limit)} limit`);
    try {
      await withDatabase('readwrite', (store) => store.put({ mark: record.mark, database }, place.workspaceRecord));
      return 'Stored';
    } catch (cause) {
      return notStored(`the browser refused it (${message(cause)})`);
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
        say({ kind: 'Failed', why: message(cause) });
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

// --- the list of sessions (design 32.6) ---------------------------------------------------------------------

/** What the list says of a session: what its log holds is the agent's, and the page does not read it. */
export interface ListedSession {
  readonly name: string;
  /** The start of the first message the visitor sent it, or empty. */
  readonly title: string;
  /** When the visitor last sent it a message, or its workspace was last kept. */
  readonly lastAt: Option<number>;
  readonly pinned: boolean;
}

const listedSession: Codec<ListedSession> = fields<ListedSession>({ name: string, title: string, lastAt: optional(integer), pinned: boolean });
const listed: Codec<{ readonly sessions: readonly ListedSession[] }> = fields({ sessions: list(listedSession) });

/** The sessions the list holds, and the first session when only its record is there (a session kept before the list was). */
export function readListed(): readonly ListedSession[] {
  const text = readLocal(HOME_KEY);
  const parsed = text === null ? undefined : parseJson(listed, text);
  // A list that does not parse is not believed: the sessions are still there, and the next change writes it anew.
  const sessions = parsed?.ok === true ? parsed.value.sessions.filter((entry) => client.homeNameProblem('session', entry.name).kind === 'None') : [];
  if (!sessions.some((entry) => entry.name === FIRST_SESSION) && readLocal(SESSION_KEY) !== null) return [{ name: FIRST_SESSION, title: '', lastAt: none, pinned: false }, ...sessions];
  return sessions;
}

/** Changes the list's entry for `name`, made empty first when there is none. */
export function changeListed(name: string, change: (entry: ListedSession) => ListedSession): void {
  const sessions = readListed();
  const known = sessions.find((entry) => entry.name === name) ?? { name, title: '', lastAt: none, pinned: false };
  const others = sessions.filter((entry) => entry.name !== name);
  writeLocal(HOME_KEY, listed.encode({ sessions: [...others, change(known)] }));
}

/** Takes `name` off the list; with none left, the list itself goes. */
export function unlist(name: string): void {
  const sessions = readListed().filter((entry) => entry.name !== name);
  writeLocal(HOME_KEY, sessions.length === 0 ? undefined : listed.encode({ sessions }));
}

/** Every session this browser may hold something of: those listed, and the first. */
function storedNames(): readonly string[] {
  return [...new Set([FIRST_SESSION, ...readListed().map((entry) => entry.name)])];
}

/** The session a visit without one in its address opens: the one opened last, or the first. */
export function lastOpened(): string {
  const name = readLocal(CURRENT_KEY);
  return name !== null && client.homeNameProblem('session', name).kind === 'None' ? name : FIRST_SESSION;
}

export function setLastOpened(name: string): void {
  writeLocal(CURRENT_KEY, name === FIRST_SESSION ? undefined : name);
}
