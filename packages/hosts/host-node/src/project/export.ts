// `fwa export` (30.1): the session's changes since the import, as a patch that
// `git apply` takes, or written into a directory the user names. The host
// computes what git needs that the pure patch module cannot: the SHA-1 of a
// git blob, and zlib's deflate for a binary file's literal.

import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { MISSING_BLOB, err, filePatch, hashBytes, isNonEmpty, manifestChanges, ok, textOf } from '@fwa/core';
import type { Result, Sha256 } from '@fwa/core';
import type { FilePair, Project } from '@fwa/runtime';
import { readListed, scanDirectory } from './scan.ts';
import type { ImportLimits } from './scan.ts';

/** The id git gives a blob: the SHA-1 of `blob <size>\0` and the content. */
export function gitBlobId(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** One changed file as a patch: text as a unified diff, anything else as git's binary patch. */
export function pairPatch(pair: FilePair): string {
  const before = pair.before.kind === 'Some' ? pair.before.value : undefined;
  const after = pair.after.kind === 'Some' ? pair.after.value : undefined;
  const beforeText = before === undefined ? undefined : textOf(before);
  const afterText = after === undefined ? undefined : textOf(after);
  if ((before === undefined || beforeText !== undefined) && (after === undefined || afterText !== undefined)) {
    return filePatch({ kind: 'Text', path: pair.path, before: beforeText, after: afterText });
  }
  const content = after ?? new Uint8Array(0);
  return filePatch({
    kind: 'Binary',
    path: pair.path,
    change: pair.change,
    beforeId: before === undefined ? MISSING_BLOB : gitBlobId(before),
    afterId: after === undefined ? MISSING_BLOB : gitBlobId(after),
    size: content.length,
    deflated: new Uint8Array(deflateSync(content)),
  });
}

function writeAll(descriptor: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
}

/** A file beside `path` that is written, made durable and renamed over it: `path` is whole or as it was, never half written. */
async function replaceFile<T>(path: string, write: (descriptor: number) => Promise<Result<T, string>>): Promise<Result<T, string>> {
  const temporary = join(dirname(path), `.${basename(path)}.fwa-export`);
  const descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
  let written: Result<T, string>;
  try {
    written = await write(descriptor);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  if (written.ok) renameSync(temporary, path);
  else unlinkSync(temporary);
  return written;
}

/** Writes the patch of everything changed since the import to `file`, one file at a time. Returns how many files it holds. */
export async function exportPatch(project: Project, file: string): Promise<Result<number, string>> {
  const base = project.importBase();
  if (!base.ok) return base;
  const encoder = new TextEncoder();
  return replaceFile(file, (descriptor) =>
    project.eachPair(base.value.layer, base.value.move.sealed, (pair) => {
      writeAll(descriptor, encoder.encode(pairPatch(pair)));
    }),
  );
}

/** What a path in the directory holds now: the hash of a regular file, `Absent`, or something an export does not write over. */
type Found = { readonly kind: 'File'; readonly hash: Sha256 } | { readonly kind: 'Absent' } | { readonly kind: 'Other'; readonly what: string };

/**
 * Looks at `path` under `root` without following a link anywhere on the way:
 * a directory on the way that is a link, or a path that is not a regular
 * file, is never written through.
 */
function lookAt(root: string, path: string): Found {
  const parts = path.split('/');
  let at = root;
  for (const [index, part] of parts.entries()) {
    at = join(at, part);
    let stats;
    try {
      stats = lstatSync(at);
    } catch {
      return { kind: 'Absent' };
    }
    if (stats.isSymbolicLink()) return { kind: 'Other', what: `${parts.slice(0, index + 1).join('/')} is a symbolic link` };
    if (index < parts.length - 1 && !stats.isDirectory()) return { kind: 'Other', what: `${parts.slice(0, index + 1).join('/')} is not a directory` };
    if (index === parts.length - 1 && !stats.isFile()) return { kind: 'Other', what: `${path} is not a regular file` };
  }
  return { kind: 'File', hash: hashBytes(readListed(root, path)) };
}

interface Planned {
  readonly path: string;
  /** The content the import had, and the content the session has now; none for a side the file is not on. */
  readonly before: Sha256 | undefined;
  readonly after: Sha256 | undefined;
}

function hashOf(side: FilePair['before']): Sha256 | undefined {
  return side.kind === 'Some' ? hashBytes(side.value) : undefined;
}

/**
 * Applies the session's changes since the import to `directory` (30.1). It is
 * refused, with the files named, when the directory changed since the import:
 * a file the export writes must hold what the import copied, or already what
 * the export would write, so an export cut short can be run again to finish
 * it. Files are written whole, each by a rename, never through a link.
 */
export async function exportTo(project: Project, directory: string, limits: ImportLimits): Promise<Result<number, string>> {
  const base = project.importBase();
  if (!base.ok) return base;
  const { layer, manifest, move } = base.value;
  const scanned = scanDirectory(directory, limits);
  if (!scanned.ok) return err(`${directory} cannot be compared with the import: ${scanned.error}`);
  const root = scanned.value.root;
  // First pass: what each changed file was and is to be, by hash; nothing is written yet.
  const planned: Planned[] = [];
  const listed = await project.eachPair(layer, move.sealed, (pair) => {
    planned.push({ path: pair.path, before: hashOf(pair.before), after: hashOf(pair.after) });
  });
  if (!listed.ok) return listed;
  const conflicts: string[] = [];
  const exported = new Map(planned.map((plan) => [plan.path, plan]));
  for (const change of manifestChanges(manifest, scanned.value.entries)) {
    const path = change.replace(/ \((added|changed|removed)\)$/, '');
    // A file the export already wrote is not a change of the user's: the export was cut short and is run again.
    const plan = exported.get(path);
    const now = scanned.value.entries.find((entry) => entry.path === path);
    if (plan !== undefined && (now === undefined ? plan.after === undefined : now.hash === plan.after)) continue;
    conflicts.push(change);
  }
  for (const plan of planned) {
    const found = lookAt(root, plan.path);
    if (found.kind === 'Other') {
      conflicts.push(found.what);
      continue;
    }
    const now = found.kind === 'File' ? found.hash : undefined;
    // Files the scan leaves out (ignored ones) are checked here too: the export never writes over what it did not see.
    if (now !== plan.before && now !== plan.after && !conflicts.some((line) => line.startsWith(`${plan.path} (`))) conflicts.push(`${plan.path} (changed)`);
  }
  if (isNonEmpty(conflicts)) {
    return err(`${directory} changed since it was imported (${move.source}); nothing was written. Changed:\n  ${[...new Set(conflicts)].sort().join('\n  ')}`);
  }
  // Second pass: each file read from the session and written, one at a time.
  const written = await project.eachPair(layer, move.sealed, async (pair) => {
    const target = join(root, ...pair.path.split('/'));
    if (pair.after.kind === 'None') {
      if (lookAt(root, pair.path).kind === 'File') unlinkSync(target);
      return;
    }
    mkdirSync(dirname(target), { recursive: true });
    const content = pair.after.value;
    await replaceFile(target, async (descriptor) => {
      writeAll(descriptor, content);
      return ok(null);
    });
  });
  return written;
}

