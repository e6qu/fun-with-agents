// Git's objects: how one is named, and the two kinds this tool reads and
// writes itself, trees and commits. Everything read here came from a remote
// and is checked before it is believed: a tree's entry names become paths in a
// workspace, so a name that could leave the directory it is unpacked into, or
// that git itself treats as its own, is refused.

import { bytesEqual, concatBytes, err, none, ok, some, toHex, utf8Decode, utf8Encode } from '@fwa/core';
import type { Brand, BrandError, Option, Result } from '@fwa/core';
import { sha1 } from './sha1.ts';
import type { Sha1 } from './sha1.ts';

/** A SHA-1 object id: 40 lower-case hex digits. */
export type ObjectId = Brand<string, 'GitObjectId'>;

function isObjectId(text: string): text is ObjectId {
  return /^[0-9a-f]{40}$/.test(text);
}

function objectIdOfBytes(bytes: Uint8Array): ObjectId {
  const hex = toHex(bytes);
  if (bytes.length === 20 && isObjectId(hex)) return hex;
  throw new Error('an object id is 20 bytes');
}

function zeroId(): ObjectId {
  const zero = '0'.repeat(40);
  if (isObjectId(zero)) return zero;
  throw new Error('unreachable');
}

export const ObjectId = {
  is: isObjectId,
  parse(text: string): Result<ObjectId, BrandError> {
    return isObjectId(text) ? ok(text) : err({ brand: 'GitObjectId', expected: '40 lower-case hex digits', found: text.slice(0, 80) });
  },
  ofBytes: objectIdOfBytes,
  /** What the protocol writes for "no object": the old value of a ref that is being created. */
  zero: zeroId(),
};

export function objectIdBytes(id: ObjectId): Uint8Array {
  const out = new Uint8Array(20);
  for (let i = 0; i < 20; i++) out[i] = Number.parseInt(id.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export type ObjectType = 'commit' | 'tree' | 'blob' | 'tag';

/** A hasher that has already taken the object's header, so the content can follow in pieces. */
export function objectHasher(type: ObjectType, size: number): Sha1 {
  const hasher = sha1();
  hasher.update(utf8Encode(`${type} ${size}\0`));
  return hasher;
}

export function objectId(type: ObjectType, content: Uint8Array): ObjectId {
  const hasher = objectHasher(type, content.length);
  hasher.update(content);
  return objectIdOfBytes(hasher.digest());
}

// --- trees -----------------------------------------------------------------------

/**
 * What a tree entry is. `Link` is a symbolic link, whose blob holds the target;
 * `Submodule` names a commit of another repository, which is not in this one.
 */
export type TreeEntryKind = 'Regular' | 'Executable' | 'Link' | 'Submodule' | 'Directory';

export interface TreeEntry {
  readonly name: string;
  readonly kind: TreeEntryKind;
  readonly id: ObjectId;
}

export type TreeError =
  | { readonly kind: 'MalformedTree'; readonly detail: string }
  /** `name` is shown escaped, so it is safe to print. */
  | { readonly kind: 'UnsafeName'; readonly name: string; readonly reason: string }
  | { readonly kind: 'UnknownMode'; readonly mode: string };

/** Why a name may not be an entry of a tree that is unpacked or pushed, if it may not. */
export function unsafeName(name: string): Option<string> {
  if (name === '') return some('it is empty');
  if (name === '.' || name === '..') return some('it is a dot segment');
  if (name.includes('/')) return some('it contains a slash');
  if (name.includes('\0')) return some('it contains a NUL');
  // Any case: a file system that folds case would take `.GIT` for git's own directory.
  if (name.toLowerCase() === '.git') return some('it is git\'s own directory');
  return none;
}

function printable(bytes: Uint8Array): string {
  let out = '';
  for (const code of bytes.subarray(0, 120)) out += code >= 0x20 && code < 0x7f && code !== 0x5c ? String.fromCharCode(code) : `\\x${toHex(Uint8Array.of(code))}`;
  return bytes.length > 120 ? `${out}…` : out;
}

function kindOfMode(mode: string): Option<TreeEntryKind> {
  switch (mode) {
    case '100644':
    // Written by old versions of git for a group-writable file; git reads it as a regular file.
    case '100664':
      return some('Regular');
    case '100755':
      return some('Executable');
    case '120000':
      return some('Link');
    case '160000':
      return some('Submodule');
    case '40000':
      return some('Directory');
    default:
      return none;
  }
}

function modeOfKind(kind: TreeEntryKind): string {
  switch (kind) {
    case 'Regular':
      return '100644';
    case 'Executable':
      return '100755';
    case 'Link':
      return '120000';
    case 'Submodule':
      return '160000';
    case 'Directory':
      return '40000';
  }
}

export function parseTree(bytes: Uint8Array): Result<readonly TreeEntry[], TreeError> {
  const entries: TreeEntry[] = [];
  const seen = new Set<string>();
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at);
    if (space === -1 || space - at > 7) return err({ kind: 'MalformedTree', detail: 'an entry without a mode' });
    let mode = '';
    for (const code of bytes.subarray(at, space)) mode += String.fromCharCode(code);
    const kind = kindOfMode(mode);
    if (kind.kind === 'None') return err({ kind: 'UnknownMode', mode: printable(bytes.subarray(at, space)) });
    const end = bytes.indexOf(0, space + 1);
    if (end === -1) return err({ kind: 'MalformedTree', detail: 'an entry whose name does not end' });
    if (end + 21 > bytes.length) return err({ kind: 'MalformedTree', detail: 'an entry without an object id' });
    const raw = bytes.subarray(space + 1, end);
    const decoded = utf8Decode(raw);
    if (decoded.kind !== 'Text') return err({ kind: 'UnsafeName', name: printable(raw), reason: 'it is not UTF-8' });
    const unsafe = unsafeName(decoded.text);
    if (unsafe.kind === 'Some') return err({ kind: 'UnsafeName', name: printable(raw), reason: unsafe.value });
    if (seen.has(decoded.text)) return err({ kind: 'MalformedTree', detail: `the name ${printable(raw)} twice` });
    seen.add(decoded.text);
    entries.push({ name: decoded.text, kind: kind.value, id: objectIdOfBytes(bytes.subarray(end + 1, end + 21)) });
    at = end + 21;
  }
  return ok(entries);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

/** A tree object for these entries, in the order git requires: by name, a directory's name ending in a slash. */
export function encodeTree(entries: readonly TreeEntry[]): Uint8Array {
  const keyed = entries.map((entry) => ({ entry, name: utf8Encode(entry.name), key: utf8Encode(entry.kind === 'Directory' ? `${entry.name}/` : entry.name) }));
  keyed.sort((a, b) => compareBytes(a.key, b.key));
  const parts: Uint8Array[] = [];
  for (const { entry, name } of keyed) {
    if (unsafeName(entry.name).kind === 'Some') throw new Error(`a tree cannot hold the name ${entry.name}`);
    parts.push(utf8Encode(`${modeOfKind(entry.kind)} `), name, Uint8Array.of(0), objectIdBytes(entry.id));
  }
  return concatBytes(parts);
}

// --- commits ---------------------------------------------------------------------

export interface Identity {
  readonly name: string;
  readonly email: string;
}

/** Why git would not take this identity as written, if it would not. */
export function identityProblem(identity: Identity): Option<string> {
  const bad = (text: string): boolean => /[<>\n\r\0]/.test(text);
  if (identity.name.trim() === '' || identity.name !== identity.name.trim()) return some('the name is empty or has spaces around it');
  if (bad(identity.name)) return some('the name contains "<", ">" or a line break');
  if (identity.email === '' || bad(identity.email) || /\s/.test(identity.email)) return some('the email is empty or contains "<", ">" or white space');
  return none;
}

export interface CommitFields {
  readonly tree: ObjectId;
  readonly parents: readonly ObjectId[];
  readonly author: Identity;
  readonly committer: Identity;
  /** Seconds since the Unix epoch, for both author and committer. The zone written is UTC. */
  readonly seconds: number;
  /** Ends with a newline. */
  readonly message: string;
}

/** A commit message as git stores it: no NUL, not blank, one newline at the end. */
export function commitMessage(text: string): Result<string, string> {
  if (text.includes('\0')) return err('the message contains a NUL');
  const trimmed = text.replace(/\s+$/, '');
  if (trimmed.trim() === '') return err('the message is empty');
  return ok(`${trimmed}\n`);
}

export function encodeCommit(fields: CommitFields): Uint8Array {
  const who = (identity: Identity): string => `${identity.name} <${identity.email}> ${fields.seconds} +0000`;
  const lines = [`tree ${fields.tree}`, ...fields.parents.map((parent) => `parent ${parent}`), `author ${who(fields.author)}`, `committer ${who(fields.committer)}`, '', fields.message];
  return utf8Encode(lines.join('\n'));
}

const TREE_LINE = utf8Encode('tree ');

/** The tree a commit object names. The rest of the commit is not read. */
export function treeOfCommit(bytes: Uint8Array): Result<ObjectId, string> {
  if (bytes.length < 46 || !bytesEqual(bytes.subarray(0, 5), TREE_LINE) || bytes[45] !== 0x0a) return err('a commit that does not start with its tree');
  let hex = '';
  for (const code of bytes.subarray(5, 45)) hex += String.fromCharCode(code);
  const id = ObjectId.parse(hex);
  return id.ok ? ok(id.value) : err('a commit whose tree is not an object id');
}
