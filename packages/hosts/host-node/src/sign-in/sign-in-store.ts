// The sign-ins the Node host keeps (24.4): a file for each, which
// `fwa login chatgpt` writes and the egress proxy reads, for each request, as
// a secret of its store, and rewrites as the token endpoint replaces the
// refresh token. The file is the user's alone: mode 0600, in a directory
// closed to other users, and not a link; one that is not is refused, not
// mended. It is outside every session directory, so no agent's workspace
// holds it, and nothing in the realm can name it.

import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { fields, integer, parseJson, string } from '@fwa/codec';
import { err, ok } from '@fwa/core';
import type { MintedCredential, Result, SecretId } from '@fwa/core';
import { environmentSecrets } from '@fwa/egress';
import type { KeepInput, Secrets } from '@fwa/egress';
import type { SecretSource, SignInSource } from '@fwa/runtime';
import { makePrivateDirectory } from '../session/private-directory.ts';

/** What a sign-in file holds. Only `refreshToken` is secret; it is replaced as it is used. */
export interface SignInRecord {
  readonly version: number;
  /** The installation's stable name for itself (`ext_agent_host_id`). */
  readonly hostId: string;
  /** The client ID OpenAI issued at the first sign-in. */
  readonly clientId: string;
  /** Who signed in: the ID token's subject, and its email when it gave one. */
  readonly subject: string;
  readonly email: string;
  readonly refreshToken: string;
}

export const SIGN_IN_VERSION = 1;

const recordCodec = fields<SignInRecord>({ version: integer, hostId: string, clientId: string, subject: string, email: string, refreshToken: string });

const OPEN_TO_OTHERS = 0o077;

/** The file's record, or why it cannot be used. A file that is missing is said so, with how to make it. */
export function readSignIn(file: string): Result<SignInRecord, string> {
  let found;
  try {
    found = lstatSync(file);
  } catch {
    return err(`there is no sign-in at ${file}: sign in with \`fwa login chatgpt --sign-in ${file}\``);
  }
  if (!found.isFile()) return err(`${file} is not a regular file${found.isSymbolicLink() ? ' but a symbolic link' : ''}`);
  if ((found.mode & OPEN_TO_OTHERS) !== 0) return err(`${file} is open to other users (mode ${(found.mode & 0o777).toString(8)}); it must be 600`);
  if (typeof process.getuid === 'function' && found.uid !== process.getuid()) return err(`${file} belongs to another user`);
  const parsed = parseJson(recordCodec, readFileSync(file, 'utf8'));
  if (!parsed.ok) return err(`${file} is not a sign-in: ${parsed.error.path}: expected ${parsed.error.expected}`);
  if (parsed.value.version !== SIGN_IN_VERSION) return err(`${file} is a sign-in of version ${String(parsed.value.version)}; this build reads version ${String(SIGN_IN_VERSION)}`);
  return ok(parsed.value);
}

/**
 * Writes the record whole, to a file beside it that is then renamed over it,
 * so that a reader never sees half of one and a crash leaves the old one.
 */
export function writeSignIn(file: string, record: SignInRecord): void {
  makePrivateDirectory(dirname(file));
  const written = join(dirname(file), `.${String(process.pid)}.${String(Date.now())}.sign-in`);
  try {
    writeFileSync(written, `${recordCodec.encode(record)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(written, file);
  } catch (cause) {
    rmSync(written, { force: true });
    throw cause;
  }
}

export function removeSignIn(file: string): void {
  rmSync(file, { force: true });
}

/** Whether `file` is `directory` or inside it, once both are absolute. */
export function isInside(file: string, directory: string): boolean {
  const base = resolve(directory);
  const path = resolve(file);
  return path === base || path.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

/** The secret store of the Node host: the environment's secrets, and the sign-ins' refresh tokens. */
export interface NodeSecretStore {
  readonly secrets: Secrets;
  /** Every secret the store lists: what signals are redacted of (OB5). */
  readonly ids: readonly SecretId[];
  /** Keeps the refresh token that replaces a sign-in's, for the mint. */
  readonly keep: KeepInput;
}

export type ResolveSecret = (id: SecretId) => Promise<string | undefined>;

export function nodeSecretStore(settings: { readonly names: readonly SecretSource[]; readonly signIns: readonly SignInSource[] }, environment: { readonly [name: string]: string | undefined }, resolveSecret?: ResolveSecret): NodeSecretStore {
  // The host resolver replaces environment lookup for declared names.
  // Cache a single value per open so the proxy and signal redactor agree.
  // Never expose resolver exceptions or use an ambient fallback.
  const resolved = new Map<SecretId, ReturnType<Secrets['read']>>();
  const fromEnvironment = environmentSecrets(settings.names, environment);
  const fileOf = (id: SecretId): string | undefined => settings.signIns.find((entry) => entry.id === id)?.file;
  // One write at a time in this process: a renewal reads the record, replaces the token and writes it back.
  let writes: Promise<unknown> = Promise.resolve();
  return {
    secrets: {
      read: (id) => {
        const file = fileOf(id);
        if (file === undefined) {
          if (!resolveSecret || !settings.names.some(entry => entry.id === id)) return fromEnvironment.read(id);
          const cached = resolved.get(id);
          if (cached) return cached;
          const read = async (): ReturnType<Secrets['read']> => {
            try {
              const value = await resolveSecret(id);
              if (typeof value === 'string' && value) return ok(value);
            } catch { /* Treat unavailable vault entries as missing. */ }
            return err({ kind: 'SecretMissing', id });
          };
          const value = read();
          resolved.set(id, value);
          return value;
        }
        const record = readSignIn(file);
        return Promise.resolve(record.ok ? ok(record.value.refreshToken) : err({ kind: 'SecretMissing', id }));
      },
    },
    ids: [...settings.names.map((entry) => entry.id), ...settings.signIns.map((entry) => entry.id)],
    keep: (id, value) => {
      const file = fileOf(id);
      if (file === undefined) return Promise.resolve(err(`secret ${id} is not a sign-in this host keeps`));
      const kept = writes.then((): Result<void, string> => {
        const record = readSignIn(file);
        if (!record.ok) return record;
        try {
          writeSignIn(file, { ...record.value, refreshToken: value });
          return ok(undefined);
        } catch (cause) {
          return err(`${file} could not be written: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      });
      writes = kept;
      return kept;
    },
  };
}

/**
 * Every ChatGPT sign-in the configuration uses is there, is the user's alone,
 * was issued the client ID its credential names, and is not inside one of
 * `outside` (a session's directory, which holds its workspace). Checked as a
 * process starts, so that a missing sign-in is said once, plainly, and not
 * as each model call's refusal.
 */
export function signInProblems(credentials: readonly MintedCredential[], signIns: readonly SignInSource[], outside: readonly string[]): readonly string[] {
  const problems: string[] = [];
  for (const credential of credentials) {
    if (credential.kind !== 'ChatGptSignIn') continue;
    const source = signIns.find((entry) => entry.id === credential.signIn);
    if (source === undefined) continue;
    const inside = outside.find((directory) => isInside(source.file, directory));
    if (inside !== undefined) problems.push(`the sign-in ${source.file} is inside ${inside}; keep it where no session can reach it`);
    const record = readSignIn(source.file);
    if (!record.ok) problems.push(record.error);
    else if (record.value.clientId !== credential.clientId) {
      problems.push(`the sign-in ${source.file} was issued client ID "${record.value.clientId}", and credential "${credential.id}" names "${credential.clientId}"`);
    }
  }
  return problems;
}

export function checkSignIns(credentials: readonly MintedCredential[], signIns: readonly SignInSource[], outside: readonly string[]): void {
  const problems = signInProblems(credentials, signIns, outside);
  if (problems.length > 0) throw new Error(`ChatGPT sign-in: ${problems.join('; ')}`);
}

