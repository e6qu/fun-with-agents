// Reading the user's directory for `fwa import` and `fwa export --to` (30.1).
// Only the command line does this, on the user's command: the agent and its
// workspace never see the host's files, only what an import copies in.

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Sha256, err, isIgnored, manifestDigest, matchesPattern, none, ok, parseIgnore, some } from '@fwa/core';
import type { IgnoreRule, ManifestEntry, Option, ProjectProtectedPath, Result } from '@fwa/core';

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

/** The patterns of the Hidden entries of `project.protectedPaths` (30.1): what an import leaves out and an export never touches. */
export function hiddenPatterns(paths: readonly ProjectProtectedPath[]): readonly string[] {
  return paths.filter((entry) => entry.effect === 'Hidden').map((entry) => entry.pattern);
}

const READ_PIECE = 1 << 20;

/** The SHA-256 of a regular file, read in pieces, never following a link at its last part. */
function hashFile(path: string): { readonly hash: Sha256; readonly size: number } {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    const piece = Buffer.alloc(READ_PIECE);
    let size = 0;
    for (;;) {
      const read = readSync(descriptor, piece, 0, READ_PIECE, null);
      if (read === 0) break;
      hash.update(piece.subarray(0, read));
      size += read;
    }
    const digest = hash.digest('hex');
    if (!Sha256.is(digest)) throw new Error('sha256 produced a malformed digest');
    return { hash: digest, size };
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
  const isHidden = (path: string): boolean => hidden.some((pattern) => matchesPattern(pattern, path));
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
      const full = join(dir, name);
      const path = base === '' ? name : `${base}/${name}`;
      const stats = lstatSync(full);
      if (stats.isDirectory()) {
        if (name === '.git' || isIgnored(here, path, true)) continue;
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
      const { hash, size } = hashFile(full);
      bytes += size;
      if (bytes > limits.maxTotalBytes) return err(`the files to import come to more than project.import.maxTotalBytes (${limits.maxTotalBytes}) bytes`);
      entries.push({ path, size, hash });
    }
    return ok(null);
  };
  const walked = walk(root, []);
  if (!walked.ok) return walked;
  return ok({ root, entries, digest: manifestDigest(entries), bytes, skipped, hidden: leftHidden });
}

/** One listed file's bytes, read now from under `root`, never through a link at its last part. */
export function readListed(root: string, path: string): Uint8Array {
  const descriptor = openSync(join(root, ...path.split('/')), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const size = fstatSync(descriptor).size;
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(descriptor, bytes, offset, size - offset, null);
      if (read === 0) break;
      offset += read;
    }
    return new Uint8Array(bytes.buffer, bytes.byteOffset, offset);
  } finally {
    closeSync(descriptor);
  }
}
