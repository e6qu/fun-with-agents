// Reading the user's directory for `fwa import` and `fwa export --to` (30.1).
// Only the command line does this, on the user's command: the agent and its
// workspace never see the host's files, only what an import copies in.

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { IMPORT_PIECE_BYTES, Sha256, WorkspacePath, concatBytes, err, isIgnored, manifestDigest, none, ok, parseIgnore, protectsPath, some } from '@fwa/core';
import type { IgnoreRule, ManifestEntry, Option, Result } from '@fwa/core';
import type { ImportSource } from '@fwa/runtime';

export interface ImportLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

export interface Scan {
  /** The directory, its symbolic links resolved. */
  readonly root: string;
  readonly entries: readonly ManifestEntry[];
  readonly digest: Sha256;
  readonly bytes: number;
  /** Entries left out because they are neither regular files nor directories, or are links that stay in the tree. */
  readonly skipped: readonly string[];
  /** Paths left out because a Hidden entry of `project.protectedPaths` names them (30.1); a directory ends in "/". */
  readonly hidden: readonly string[];
}

// Kept in core, where the `diff` tool reads them too.
export { hiddenPatterns } from '@fwa/core';

const READ_PIECE = IMPORT_PIECE_BYTES;

/** The SHA-256 of a regular file, read in pieces, never following a link at its last part. */
export function hashFile(path: string) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = fstatSync(descriptor);
    if (!initial.isFile()) throw new Error(`${path} is not a regular file`);
    const hash = createHash('sha256');
    const piece = Buffer.alloc(Math.min(READ_PIECE, initial.size + 1));
    let size = 0;
    for (;;) {
      const read = readSync(descriptor, piece, 0, piece.length, null);
      if (read === 0) break;
      hash.update(piece.subarray(0, read));
      size += read;
    }
    const digest = hash.digest('hex');
    if (!Sha256.is(digest)) throw new Error('sha256 produced a malformed digest');
    const { mode } = fstatSync(descriptor);
    return { hash: digest, size, executable: Boolean(mode & 0o100), mode };
  } finally {
    closeSync(descriptor);
  }
}

function within(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${sep}`);
}

/**
 * Whether a symbolic link leads out of `root`, and how. Its target is read
 * first, without following it, so that a link out of the tree is refused
 * without the host being asked about the place it names; one that stays in by
 * its name is then followed through, as a link to a link can still lead out.
 */
function leavesTree(root: string, link: string): Option<string> {
  const named = resolve(dirname(link), readlinkSync(link));
  if (!within(root, named)) return some(`leads out of the directory, to ${named}`);
  let target: string;
  try {
    target = realpathSync(link);
  } catch {
    return some('leads nowhere');
  }
  return within(root, target) ? none : some(`leads out of the directory, to ${target}`);
}

/**
 * Lists what an import of `directory` copies: every regular file that the
 * repository's `.gitignore` files do not leave out, with its size and hash.
 * `.git` is never entered. A path that one of the `hidden` patterns matches is
 * left out and listed, before anything else is asked of it (30.1). A symbolic
 * link that leads out of the directory is refused; one that stays in it is
 * left out, as is anything else that is not a regular file or a directory.
 * Over a limit, the scan is refused.
 */
export function scanDirectory(directory: string, limits: ImportLimits, hidden: readonly string[]): Result<Scan, string> {
  let root: string;
  try {
    root = realpathSync(directory);
  } catch (cause) {
    return err(`${directory} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (!lstatSync(root).isDirectory()) return err(`${directory} is not a directory`);
  const entries: ManifestEntry[] = [];
  const skipped: string[] = [];
  const leftHidden: string[] = [];
  const isHidden = (path: string): boolean => hidden.some((pattern) => protectsPath(pattern, path));
  let bytes = 0;
  const walk = (dir: string, rules: readonly IgnoreRule[]): Result<null, string> => {
    const base = relative(root, dir).split(sep).join('/');
    const ignoreFile = join(dir, '.gitignore');
    let here = rules;
    try {
      if (lstatSync(ignoreFile).isFile()) here = [...rules, ...parseIgnore(base, readFileSync(ignoreFile, 'utf8'))];
    } catch {
      // No `.gitignore` in this directory: its parent's rules hold.
    }
    const names = readdirSync(dir).sort();
    for (const name of names) {
      // In a linked worktree .git is a file containing a host path.
      if (isGitName(name)) continue;
      const full = join(dir, name);
      const path = base === '' ? name : `${base}/${name}`;
      const stats = lstatSync(full);
      if (stats.isDirectory()) {
        if (isIgnored(here, path, true)) continue;
        if (isHidden(path)) {
          leftHidden.push(`${path}/`);
          continue;
        }
        const inner = walk(full, here);
        if (!inner.ok) return inner;
        continue;
      }
      if (isIgnored(here, path, false)) continue;
      if (isHidden(path)) {
        leftHidden.push(path);
        continue;
      }
      if (stats.isSymbolicLink()) {
        const leaves = leavesTree(root, full);
        if (leaves.kind === 'Some') return err(`${path} is a symbolic link that ${leaves.value}; an import copies nothing from outside the directory`);
        skipped.push(`${path} (a symbolic link)`);
        continue;
      }
      if (!stats.isFile()) {
        skipped.push(`${path} (not a regular file)`);
        continue;
      }
      if (stats.size > limits.maxFileBytes) return err(`${path} is ${stats.size} bytes, over project.import.maxFileBytes (${limits.maxFileBytes})`);
      if (entries.length + 1 > limits.maxFiles) return err(`the directory has more than project.import.maxFiles (${limits.maxFiles}) files to import`);
      const { hash, size, executable } = hashFile(full);
      bytes += size;
      if (bytes > limits.maxTotalBytes) return err(`the files to import come to more than project.import.maxTotalBytes (${limits.maxTotalBytes}) bytes`);
      entries.push({ path, size, hash, executable });
    }
    return ok(null);
  };
  const walked = walk(root, []);
  if (!walked.ok) return walked;
  return ok({ root, entries, digest: manifestDigest(entries), bytes, skipped, hidden: leftHidden });
}

/** Code points a file system may drop from a name (HFS+ ignores these, as git's own `.git` check knows). */
const IGNORABLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

/**
 * Whether some file system takes `name` for `.git`: in any letter case and composition, with code
 * points HFS+ ignores, with the trailing dots and spaces Windows drops, or as its short name.
 */
export function isGitName(name: string): boolean {
  const plain = name.normalize('NFC').replace(IGNORABLE, '').toUpperCase().toLowerCase().replace(/[. ]+$/, '');
  return plain === '.git' || plain === 'git~1';
}

/**
 * Why an import of `root` would not have copied `path`, or nothing when it would: a name on the way is
 * `.git`, or the `.gitignore` files under `root`, as they are now, ignore it or a directory on its way.
 * Nothing is followed through a link: a `.gitignore` that is not a regular file is not read, as the scan
 * reads none.
 */
export function importLeavesOut(root: string, path: string): Option<string> {
  const parts = path.split('/');
  if (parts.some(isGitName)) return some('it is in a .git directory, which an import never copies');
  let rules: readonly IgnoreRule[] = [];
  for (let index = 0; index < parts.length; index++) {
    const base = parts.slice(0, index).join('/');
    const parent = join(root, ...parts.slice(0, index));
    // Stop before looking for rules through a link. The destination
    // check will reject a non-directory ancestor before publication.
    const stat = index ? lstatSync(parent, { throwIfNoEntry: false }) : undefined;
    if (stat && !stat.isDirectory()) break;
    const ignoreFile = join(parent, '.gitignore');
    try {
      if (lstatSync(ignoreFile).isFile()) rules = [...rules, ...parseIgnore(base, readFileSync(ignoreFile, 'utf8'))];
    } catch {
      // No `.gitignore` in this directory, or no such directory yet: its parent's rules hold.
    }
    const here = parts.slice(0, index + 1).join('/');
    const directory = index < parts.length - 1;
    if (isIgnored(rules, here, directory)) return some(`git ignores ${directory ? `${here}/` : here} there, so an import never copied it`);
  }
  return none;
}

// Check every component again when reopening the scanned path. A parent
// may have been replaced by a symlink since the directory walk.
function listedPath(root: string, path: string): string {
  if (!path || !WorkspacePath.is('/' + path)) throw new Error('invalid checkout path');
  let file = root;
  for (const part of path.split('/')) {
    if (!lstatSync(file).isDirectory()) throw new Error(`${file} is no longer a directory`);
    file = join(file, part);
  }
  return file;
}

/** Keep one descriptor across the upload. A completed iterator also
 * checks that the original file and executable status are still there. */
export function* readListedPieces(root: string, path: string, executable?: boolean): Generator<Uint8Array> {
  const descriptor = openSync(listedPath(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = fstatSync(descriptor);
    if (!initial.isFile()) throw new Error('not a regular file');
    if (executable !== undefined && executable !== Boolean(initial.mode & 0o100)) throw new Error('executable status changed since scan');
    for (let offset = 0; offset < initial.size;) {
      const piece = Buffer.alloc(Math.min(IMPORT_PIECE_BYTES, initial.size - offset));
      const n = readSync(descriptor, piece, 0, piece.length, null);
      if (!n) throw new Error('short read during import');
      offset += n;
      yield piece.subarray(0, n);
    }
    const now = lstatSync(listedPath(root, path));
    if (!now.isFile() || initial.dev !== now.dev || initial.ino !== now.ino || initial.size !== now.size ||
        initial.mode !== now.mode || initial.mtimeMs !== now.mtimeMs || initial.ctimeMs !== now.ctimeMs) {
      throw new Error(`${path} changed while it was being imported`);
    }
  } finally { closeSync(descriptor); }
}

/** Use the same checked, bounded file reader for CLI and API imports. */
export function importSource(scan: Scan): ImportSource {
  const { root, entries, digest, bytes } = scan;
  return { source: root, entries, digest, bytes, read: async (path, executable) => readListedPieces(root, path, executable) };
}

/** Compatibility helper for callers that need a complete array. */
export function readListed(root: string, path: string, executable?: boolean): Uint8Array {
  return concatBytes([...readListedPieces(root, path, executable)]);
}
