// `fwa export` (30.1): the session's changes since the import, as a patch that
// `git apply` takes, or written into a directory the user names. The host
// computes what git needs that the pure patch module cannot: the SHA-1 of a
// git blob, and zlib's deflate for a binary file's literal.

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { MISSING_BLOB, err, filePatch, hashBytes, isNonEmpty, manifestChanges, ok, protectsPath, textOf } from '@fwa/core';
import type { FilePair, LayerId, ProjectProtectedPath, Result, Sha256 } from '@fwa/core';
import type { Project } from '@fwa/runtime';
import { hiddenPatterns, importLeavesOut, isGitName, readListed, scanDirectory } from './scan.ts';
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
async function replaceFile<T>(path: string, write: (descriptor: number) => Promise<Result<T, string>>, mode?: number): Promise<Result<T, string>> {
  // A project may already contain a file with any fixed temporary name. Never
  // truncate one, and keep the name short even for a 255-byte destination.
  const temporary = join(dirname(path), `.fwa-export-${randomUUID()}`);
  const descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode === undefined ? 0o644 : 0o600);
  let renamed = false;
  try {
    let written: Result<T, string>;
    try {
      written = await write(descriptor);
      if (!written.ok) return written;
      if (mode !== undefined) fchmodSync(descriptor, mode & 0o777);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, path);
    renamed = true;
    return written;
  } finally {
    if (!renamed) unlinkSync(temporary);
  }
}

/** A conversation can contain private tool results. Only its owner gets access. */
export function exportConversation(path: string, text: string): Promise<Result<null, string>> {
  return replaceFile(path, async (descriptor) => {
    writeAll(descriptor, new TextEncoder().encode(text));
    return ok(null);
  }, 0o600);
}

/** What `project.protectedPaths` asks of an export (30.1). */
export interface ExportGuard {
  /** Hidden patterns: such a file is never written, and is left out of a patch. */
  readonly hidden: readonly string[];
  /** ReadOnly patterns that hold for every role: no agent could change such a file, so a change to one is refused. */
  readonly readOnly: readonly string[];
}

export function exportGuard(paths: readonly ProjectProtectedPath[]): ExportGuard {
  return {
    hidden: hiddenPatterns(paths),
    readOnly: paths.filter((entry) => entry.effect === 'ReadOnly' && entry.roles.kind === 'All').map((entry) => entry.pattern),
  };
}

/** What an export wrote: how many files, and the changed paths it left alone because they are hidden. */
export interface Exported {
  readonly files: number;
  readonly hidden: readonly string[];
  /**
   * The changed paths it left alone because an import never copies such a path, each with why: one in
   * a `.git` directory, and, written into a directory, one that directory's `.gitignore` files ignore.
   * The session could make such a file; carried out, it would change what git or a tool runs there.
   */
  readonly leftOut: readonly string[];
}

const IN_GIT = 'it is in a .git directory, which an import never copies';

/** Whether a ReadOnly or Hidden entry covers `path`, in any letter case, as the workspace's zones read them. */
const matchesAny = (patterns: readonly string[], path: string): boolean => patterns.some((pattern) => protectsPath(pattern, path));

/**
 * The backstop (30.1): the session's changes since the import, refused when
 * one is to a file that is read-only for every role. The filesystem refused
 * every such change as it was made; one found here got past it, and is not
 * carried out of the session. Otherwise, the changed paths that are hidden.
 */
async function checkGuard(project: Project, layer: LayerId, against: LayerId, guard: ExportGuard): Promise<Result<readonly string[], string>> {
  const readOnly: string[] = [];
  const hidden: string[] = [];
  const listed = await project.eachPair(layer, against, (pair) => {
    if (matchesAny(guard.readOnly, pair.path)) readOnly.push(pair.path);
    else if (matchesAny(guard.hidden, pair.path)) hidden.push(pair.path);
  });
  if (!listed.ok) return listed;
  if (isNonEmpty(readOnly)) {
    return err(`the session changed files that project.protectedPaths makes read-only for every role, which no tool or program may do; nothing was written. Read-only:\n  ${readOnly.join('\n  ')}`);
  }
  return ok(hidden);
}

/** Writes the patch of everything changed since the import to `file`, one file at a time, hidden files left out. */
export async function exportPatch(project: Project, file: string, guard: ExportGuard): Promise<Result<Exported, string>> {
  const base = project.importBase();
  if (!base.ok) return base;
  const { layer } = base.value;
  const { sealed } = base.value.move;
  const checked = await checkGuard(project, layer, sealed, guard);
  if (!checked.ok) return checked;
  const encoder = new TextEncoder();
  let files = 0;
  const leftOut: string[] = [];
  const written = await replaceFile(file, (descriptor) =>
    project.eachPair(layer, sealed, (pair) => {
      if (matchesAny(guard.hidden, pair.path)) return;
      // `git apply` refuses such a path, but `patch` would write it.
      if (pair.path.split('/').some(isGitName)) {
        leftOut.push(`${pair.path}: ${IN_GIT}`);
        return;
      }
      writeAll(descriptor, encoder.encode(pairPatch(pair)));
      files++;
    }),
  );
  return written.ok ? ok({ files, hidden: checked.value, leftOut }) : written;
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

// Two new files can both look absent and then overwrite each other. Check
// ambiguous spellings on the destination volume, which may be case-sensitive
// even on macOS. The scratch directory never contains project data.
function nameCollision(root: string, plans: readonly Planned[]): string | undefined {
  const groups = new Map<string, Set<string>>();
  for (const plan of plans) {
    if (plan.after === undefined) continue;
    let parent = '';
    for (const part of plan.path.split('/')) {
      const key = parent + part.normalize('NFC').toUpperCase().toLowerCase();
      const names = groups.get(key) ?? new Set<string>();
      names.add(part);
      groups.set(key, names);
      parent += part + '/';
    }
  }
  for (const [key, names] of groups) {
    if (names.size < 2) continue;
    const scratch = mkdtempSync(join(root, '.fwa-names-'));
    const created: string[] = [];
    try {
      for (const name of names) {
        const path = join(scratch, name);
        if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
          return `names collide in ${dirname(key)} on the destination filesystem: ${[...names].join(', ')}; nothing was written`;
        }
        mkdirSync(path);
        created.push(path);
      }
    } finally {
      for (const path of created) rmdirSync(path);
      rmdirSync(scratch);
    }
  }
  return undefined;
}

/**
 * Applies the session's changes since the import to `directory` (30.1). It is
 * refused, with the files named, when the directory changed since the import:
 * a file the export writes must hold what the import copied, or already what
 * the export would write, so an export cut short can be run again to finish
 * it. Files are written whole, each by a rename, never through a link. A
 * hidden file is never looked at, written or removed.
 */
export async function exportTo(project: Project, directory: string, limits: ImportLimits, guard: ExportGuard): Promise<Result<Exported, string>> {
  const base = project.importBase();
  if (!base.ok) return base;
  const { layer, manifest, move } = base.value;
  const checked = await checkGuard(project, layer, move.sealed, guard);
  if (!checked.ok) return checked;
  const scanned = scanDirectory(directory, limits, guard.hidden);
  if (!scanned.ok) return err(`${directory} cannot be compared with the import: ${scanned.error}`);
  const root = scanned.value.root;
  // First pass: what each changed file was and is to be, by hash; nothing is written yet. A path an import
  // never copies is never written: one in `.git` would be git's own configuration, and one git ignores,
  // such as a virtual environment's, is code something else runs. Neither shows in `git status`.
  const planned: Planned[] = [];
  const leftOut = new Map<string, string>();
  const listed = await project.eachPair(layer, move.sealed, (pair) => {
    if (matchesAny(guard.hidden, pair.path)) return;
    const leaves = importLeavesOut(root, pair.path);
    if (leaves.kind === 'Some') {
      leftOut.set(pair.path, leaves.value);
      return;
    }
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
  const collision = nameCollision(root, planned);
  if (collision !== undefined) return err(collision);
  // Second pass: each file read from the session and written, one at a time.
  let files = 0;
  const written = await project.eachPair(layer, move.sealed, async (pair) => {
    if (matchesAny(guard.hidden, pair.path) || leftOut.has(pair.path)) return;
    files++;
    const target = join(root, ...pair.path.split('/'));
    if (pair.after.kind === 'None') {
      if (lookAt(root, pair.path).kind === 'File') unlinkSync(target);
      return;
    }
    mkdirSync(dirname(target), { recursive: true });
    const content = pair.after.value;
    const previous = lstatSync(target, { throwIfNoEntry: false });
    await replaceFile(target, async (descriptor) => {
      writeAll(descriptor, content);
      return ok(null);
    }, previous?.mode);
  });
  return written.ok ? ok({ files, hidden: checked.value, leftOut: [...leftOut.entries()].map(([path, why]) => `${path}: ${why}`) }) : written;
}

