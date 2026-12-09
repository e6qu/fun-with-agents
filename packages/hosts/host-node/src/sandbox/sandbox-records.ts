// A named sandbox's own records (section 28), in a SQLite file of its own
// beside the realm's database and outside the one directory the realm may
// write: the sandbox's id, name and settings, the layer of the working tree its
// sessions share, its members, the notices each member has still to take, and
// the tokens handed out to their agents that have not expired (E4.2).
// The command line writes the first three when it makes the sandbox; the
// sandbox process keeps the rest.

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { LayerId, none, SecretId, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { observabilityConfig } from '@fwa/runtime';
import type { HandedOutToken } from '@fwa/egress';
import type { ObservabilityConfig } from '@fwa/runtime';
import type { SandboxSettings } from './pure/sandbox-rules.ts';
import { sandboxSettings } from './sandbox-protocol.ts';

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS members (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, directory TEXT NOT NULL, session TEXT NOT NULL, UNIQUE (directory, session))',
  'CREATE TABLE IF NOT EXISTS notices (seq INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, text TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS handed_out (value TEXT PRIMARY KEY, credential TEXT NOT NULL, expires_at INTEGER NOT NULL, seal TEXT NOT NULL) WITHOUT ROWID',
];

/** How many tokens are kept that have not expired; those that expire first go first. */
const KEPT_TOKENS = 1_000;

/** How many notices are kept for a member that has not taken them; the oldest go first. */
const KEPT_NOTICES = 100;

export interface Member {
  readonly id: string;
  readonly directory: string;
  readonly session: string;
}

export interface PendingNotice {
  readonly seq: number;
  readonly text: string;
}

export interface SandboxRecords {
  readonly id: string;
  readonly name: string;
  readonly settings: SandboxSettings;
  /** How long the process runs with no session joined before it stops itself. */
  readonly idleStopMs: number;
  /** Where and what the sandbox's process writes of its signals (31), from the file it was made with. */
  readonly observability: ObservabilityConfig;
  /** The layer of the working tree, once the realm has made it. */
  readonly tree: () => Option<LayerId>;
  readonly setTree: (tree: LayerId) => void;
  /** The member a session is, made the first time it joins. `fresh` says whether it was made now. */
  readonly member: (directory: string, session: string) => { readonly member: Member; readonly fresh: boolean };
  /** Every member, in the order they first joined. */
  readonly members: () => readonly Member[];
  readonly addNotice: (member: string, text: string) => number;
  readonly pending: (member: string) => readonly PendingNotice[];
  readonly ack: (member: string, seq: number) => void;
  /** Keeps tokens handed out until they expire, by the clock of `now`; returns those not kept already. */
  readonly addHandedOut: (tokens: readonly HandedOutToken[], now: number) => readonly HandedOutToken[];
  /** The tokens handed out that have not expired by `now`. */
  readonly handedOut: (now: number) => readonly HandedOutToken[];
  readonly close: () => void;
}

function open(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  for (const statement of SCHEMA) db.exec(statement);
  return db;
}

function text(value: unknown, what: string): string {
  if (typeof value === 'string') return value;
  throw new Error(`the sandbox's records are corrupt: ${what} is not text`);
}

function whole(value: unknown, what: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  throw new Error(`the sandbox's records are corrupt: ${what} is not a whole number`);
}

/** Writes the records of a new sandbox. The file must not exist yet. */
export function createSandboxRecords(
  file: string,
  made: { readonly id: string; readonly name: string; readonly settings: SandboxSettings; readonly idleStopMs: number; readonly observability: ObservabilityConfig },
): void {
  if (existsSync(file)) throw new Error(`${file} already exists`);
  const db = open(file);
  try {
    const insert = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    db.exec('BEGIN');
    insert.run('id', made.id);
    insert.run('name', made.name);
    insert.run('settings', sandboxSettings.encode(made.settings));
    insert.run('idleStopMs', String(made.idleStopMs));
    insert.run('observability', observabilityConfig.encode(made.observability));
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

/** Opens the records of a sandbox that was made. */
export function openSandboxRecords(file: string): SandboxRecords {
  if (!existsSync(file)) throw new Error(`${file} does not exist: this is not a sandbox`);
  const db = open(file);
  const meta = (key: string): Option<string> => {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row === undefined ? none : some(text(row['value'], key));
  };
  const required = (key: string): string => {
    const value = meta(key);
    if (value.kind === 'None') throw new Error(`the sandbox's records are corrupt: they have no ${key}`);
    return value.value;
  };
  const settings = parseJson(sandboxSettings, required('settings'));
  // A sandbox made before chunks were cut by content has no chunking settings, and none is assumed for it (principle 3).
  if (!settings.ok && settings.error.path.startsWith('$.chunking')) throw new Error('this sandbox was made before chunks were cut by content and has no chunking settings: make it again with `fwa sandbox create`');
  if (!settings.ok) throw new Error(`the sandbox's records are corrupt: its settings do not parse at ${settings.error.path}`);
  // Records made before the idle stop have none. Such a sandbox is made again, not given an idle stop nobody chose.
  const idle = meta('idleStopMs');
  if (idle.kind === 'None') throw new Error(`the sandbox's records have no idle stop: it was made by an earlier version of fwa. Make it again with \`fwa sandbox create\``);
  const idleStopMs = Number(idle.value);
  if (!Number.isSafeInteger(idleStopMs) || idleStopMs < 1) throw new Error(`the sandbox's records are corrupt: its idle stop "${idle.value}" is not a positive whole number of milliseconds`);
  const observability = meta('observability');
  // A sandbox made before its process wrote signals has no such settings, and none is assumed for it (principle 3).
  if (observability.kind === 'None') throw new Error('this sandbox was made before sandboxes wrote signals and has no observability settings: make it again with `fwa sandbox create`');
  const observed = parseJson(observabilityConfig, observability.value);
  // One made before signal files were rotated has no rotation settings; none is assumed for it either.
  if (!observed.ok && (observed.error.path === '$.maxFileBytes' || observed.error.path === '$.maxFiles') && observed.error.found === 'nothing') {
    throw new Error('this sandbox was made before signal files were rotated and has no rotation settings: make it again with `fwa sandbox create`');
  }
  if (!observed.ok) throw new Error(`the sandbox's records are corrupt: its observability settings do not parse at ${observed.error.path}`);
  const toMember = (row: Record<string, unknown>): Member => ({ id: text(row['id'], 'a member id'), directory: text(row['directory'], 'a directory'), session: text(row['session'], 'a session') });

  return {
    id: required('id'),
    name: required('name'),
    settings: settings.value,
    idleStopMs,
    observability: observed.value,
    tree: () => {
      const value = meta('tree');
      if (value.kind === 'None') return none;
      if (!LayerId.is(value.value)) throw new Error(`the sandbox's records are corrupt: its tree "${value.value}" is not a layer id`);
      return some(value.value);
    },
    setTree: (tree) => {
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run('tree', tree);
    },
    member: (directory, session) => {
      const found = db.prepare('SELECT id, directory, session FROM members WHERE directory = ? AND session = ?').get(directory, session);
      if (found !== undefined) return { member: toMember(found), fresh: false };
      db.exec('BEGIN');
      try {
        const next = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM members').get();
        const id = `s${whole(next?.['next'], 'the next member number')}`;
        db.prepare('INSERT INTO members (id, directory, session) VALUES (?, ?, ?)').run(id, directory, session);
        db.exec('COMMIT');
        return { member: { id, directory, session }, fresh: true };
      } catch (cause) {
        db.exec('ROLLBACK');
        throw cause;
      }
    },
    members: () => db.prepare('SELECT id, directory, session FROM members ORDER BY seq').all().map(toMember),
    addNotice: (member, body) => {
      db.exec('BEGIN');
      try {
        const result = db.prepare('INSERT INTO notices (member, text) VALUES (?, ?)').run(member, body);
        db.prepare('DELETE FROM notices WHERE member = ? AND seq NOT IN (SELECT seq FROM notices WHERE member = ? ORDER BY seq DESC LIMIT ?)').run(member, member, KEPT_NOTICES);
        db.exec('COMMIT');
        return whole(result.lastInsertRowid, 'a notice number');
      } catch (cause) {
        db.exec('ROLLBACK');
        throw cause;
      }
    },
    pending: (member) =>
      db
        .prepare('SELECT seq, text FROM notices WHERE member = ? ORDER BY seq')
        .all(member)
        .map((row) => ({ seq: whole(row['seq'], 'a notice number'), text: text(row['text'], 'a notice') })),
    ack: (member, seq) => {
      db.prepare('DELETE FROM notices WHERE member = ? AND seq = ?').run(member, seq);
    },
    addHandedOut: (tokens, now) => {
      const added: HandedOutToken[] = [];
      db.exec('BEGIN');
      try {
        const insert = db.prepare('INSERT INTO handed_out (value, credential, expires_at, seal) VALUES (?, ?, ?, ?) ON CONFLICT (value) DO NOTHING');
        for (const token of tokens) {
          if (token.expiresAt > now && insert.run(token.value, token.credential, token.expiresAt, token.seal).changes > 0) added.push(token);
        }
        db.prepare('DELETE FROM handed_out WHERE expires_at <= ?').run(now);
        db.prepare('DELETE FROM handed_out WHERE value NOT IN (SELECT value FROM handed_out ORDER BY expires_at DESC LIMIT ?)').run(KEPT_TOKENS);
        db.exec('COMMIT');
        return added;
      } catch (cause) {
        db.exec('ROLLBACK');
        throw cause;
      }
    },
    handedOut: (now) =>
      db
        .prepare('SELECT value, credential, expires_at, seal FROM handed_out WHERE expires_at > ? ORDER BY expires_at')
        .all(now)
        .map((row) => {
          const credential = text(row['credential'], 'a credential');
          if (!SecretId.is(credential)) throw new Error(`the sandbox's records are corrupt: "${credential}" is not a credential id`);
          return { credential, value: text(row['value'], 'a token'), expiresAt: whole(row['expires_at'], 'an expiry'), seal: text(row['seal'], 'a seal') };
        }),
    close: () => db.close(),
  };
}
