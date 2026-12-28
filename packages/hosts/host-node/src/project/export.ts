// `fwa export` (30.1): the session's changes since the import, as a patch that
// `git apply` takes, or written into a directory the user names. The host
// computes what git needs that the pure patch module cannot: the SHA-1 of a
// git blob, and zlib's deflate for a binary file's literal.

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { deflateSync } from 'node:zlib';
import { MISSING_BLOB, err, filePatch, hashBytes, isNonEmpty, manifestChanges, ok, protectsPath, textOf } from '@fwa/core';
import type { FilePair, ProjectProtectedPath, Result, Sha256 } from '@fwa/core';
import { fields, parseJson, string } from '@fwa/codec';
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
    return filePatch({ kind: 'Text', path: pair.path, before: beforeText, after: afterText }, pair);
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
  }, pair);
}

function writeAll(descriptor: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
}

// A crash can leave a partly written sibling in the checkout. Without a
// record of its identity it would look like an unrelated user addition on
// every retry. Never discover candidates by globbing for a prefix.
const scratch = fields<{ path: string; identity: string }>({ path: string, identity: string });

function identity(stat: { dev: number; ino: number; birthtimeMs: number }): string {
  // Deno reports integer milliseconds and Node can report fractions.
  return `${stat.dev}:${stat.ino}:${Math.trunc(stat.birthtimeMs)}`;
}

function recoverScratch(project: Project, root: string): Result<null, string> {
  const saved = project.exportScratch(root);
  if (saved.kind === 'None' || !saved.value) return ok(null);
  const loaded = parseJson(scratch, saved.value);
  if (!loaded.ok) return err('invalid pending export record');
  const { path, identity: recorded } = loaded.value;
  const parts = path.split('/');
  const name = parts.pop();
  if (!name || !/^\.fwa-export-[0-9a-f-]{36}$/.test(name) ||
      parts.some(part => !part || part === '.' || part === '..' || isGitName(part))) return err('invalid pending export path');
  let parent = root;
  for (const part of parts) {
    parent = join(parent, part);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) return ok(null);
    if (!stat.isDirectory()) return err(`changed export directory at ${parent}`);
  }
  const file = join(parent, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.nlink !== 1 || identity(stat) !== recorded) return err(`unrecognized file at ${file}, left untouched`);
    unlinkSync(file);
  }
  project.recordExportScratch(root, '');
  return ok(null);
}

/** A file beside `path` that is written, made durable and renamed over it: `path` is whole or as it was, never half written. */
async function replaceFile<T>(path: string, write: (descriptor: number) => Promise<Result<T, string>>, mode?: number, executable = false,
  checkout?: { project: Project; root: string; expected: (Version & { mode: number }) | undefined }): Promise<Result<T, string>> {
  // A project may already contain a file with any fixed temporary name. Never
  // truncate one, and keep the name short even for a 255-byte destination.
  const temporary = join(dirname(path), `.fwa-export-${randomUUID()}`);
  const descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode === undefined ? (executable ? 0o755 : 0o644) : 0o600);
  let renamed = false;
  try {
    let written: Result<T, string>;
    try {
      if (checkout) checkout.project.recordExportScratch(checkout.root, scratch.encode({
        path: relative(checkout.root, temporary), identity: identity(fstatSync(descriptor)),
      }));
      written = await write(descriptor);
      if (!written.ok) return written;
      if (mode !== undefined) fchmodSync(descriptor, mode & 0o777);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    if (checkout) {
      const file = relative(checkout.root, path);
      const found = lookAt(checkout.root, file);
      const current = found.kind === 'File' ? found : undefined;
      if (found.kind === 'Other' || !same(current, checkout.expected) || current?.mode !== checkout.expected?.mode) {
        return err(`${file} changed during export, left untouched`);
      }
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

interface Version {
  readonly hash: Sha256;
  readonly executable: boolean;
}

interface Planned {
  readonly path: string;
  readonly before: Version | undefined;
  readonly after: Version | undefined;
}

function plan(pair: FilePair): Planned {
  return {
    path: pair.path,
    before: pair.before.kind === 'Some' ? { hash: hashBytes(pair.before.value), executable: !!pair.beforeExecutable } : undefined,
    after: pair.after.kind === 'Some' ? { hash: hashBytes(pair.after.value), executable: !!pair.afterExecutable } : undefined,
  };
}

function same(a: Version | undefined, b: Version | undefined, legacy = false): boolean {
  return a?.hash === b?.hash && (legacy || a?.executable === b?.executable);
}

// A peer can still change a shared tree during export. Check protection
// and capture the exact versions in one pass. The second pass writes
// only into a private staging file until the entire plan matches.
async function prepare(project: Project, guard: ExportGuard) {
  const base = project.importBase();
  if (!base.ok) return base;
  const { layer, move, manifest } = base.value;
  const readOnly: string[] = [];
  const hidden: string[] = [];
  const plans: Planned[] = [];
  const listed = await project.eachPair(layer, move.sealed, pair => {
    if (matchesAny(guard.readOnly, pair.path)) readOnly.push(pair.path);
    else if (matchesAny(guard.hidden, pair.path)) hidden.push(pair.path);
    else plans.push(plan(pair));
  });
  if (!listed.ok) return listed;
  if (isNonEmpty(readOnly)) {
    return err(`the session changed files that project.protectedPaths makes read-only for every role, which no tool or program may do; nothing was written. Read-only:\n  ${readOnly.join('\n  ')}`);
  }
  async function stage(visit: (pair: FilePair) => void): Promise<Result<number, string>> {
    let count = 0;
    let stale = false;
    const written = await project.eachPair(layer, move.sealed, pair => {
      if (stale || matchesAny(guard.hidden, pair.path)) return;
      const expected = plans[count++];
      const actual = plan(pair);
      if (!expected || expected.path !== actual.path || !same(expected.before, actual.before) || !same(expected.after, actual.after)) {
        stale = true;
        return;
      }
      visit(pair);
    });
    if (!written.ok) return written;
    return stale || count !== plans.length ? err('workspace changed during export, nothing was written. Review the changes and retry') : ok(count);
  }
  return ok({ plans, stage, hidden, manifest, move });
}

/** Writes a checked patch with a single rename. */
export async function exportPatch(project: Project, file: string, guard: ExportGuard): Promise<Result<Exported, string>> {
  const checked = await prepare(project, guard);
  if (!checked.ok) return checked;
  const encoder = new TextEncoder();
  let files = 0;
  const leftOut: string[] = [];
  const written = await replaceFile(file, descriptor =>
    checked.value.stage(pair => {
      if (pair.path.split('/').some(isGitName)) {
        leftOut.push(`${pair.path}: ${IN_GIT}`);
        return;
      }
      writeAll(descriptor, encoder.encode(pairPatch(pair)));
      files++;
    }),
  );
  return written.ok ? ok({ files, hidden: checked.value.hidden, leftOut }) : written;
}

/** What a path in the directory holds now: the hash of a regular file, `Absent`, or something an export does not write over. */
type Found = (Version & { readonly kind: 'File'; readonly mode: number }) | { readonly kind: 'Absent' } | { readonly kind: 'Other'; readonly what: string };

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
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { kind: 'Absent' };
      return { kind: 'Other', what: `cannot inspect ${path}` };
    }
    if (stats.isSymbolicLink()) return { kind: 'Other', what: `${parts.slice(0, index + 1).join('/')} is a symbolic link` };
    if (index < parts.length - 1 && !stats.isDirectory()) return { kind: 'Other', what: `${parts.slice(0, index + 1).join('/')} is not a directory` };
    if (index === parts.length - 1 && !stats.isFile()) return { kind: 'Other', what: `${path} is not a regular file` };
    if (index === parts.length - 1) {
      const executable = Boolean(stats.mode & 0o100);
      return { kind: 'File', hash: hashBytes(readListed(root, path, executable)), executable, mode: stats.mode };
    }
  }
  return { kind: 'Other', what: 'empty export path' };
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
  const checked = await prepare(project, guard);
  if (!checked.ok) return checked;
  const { plans, stage, hidden, manifest, move } = checked.value;
  let resolved: string;
  try { resolved = realpathSync(directory); }
  catch { return err(`${directory} cannot be compared with the import: the directory is missing or unreadable`); }
  const recovered = recoverScratch(project, resolved);
  if (!recovered.ok) return recovered;
  const scanned = scanDirectory(resolved, limits, guard.hidden);
  if (!scanned.ok) return err(`${directory} cannot be compared with the import: ${scanned.error}`);
  const root = scanned.value.root;
  const leftOut = new Map<string, string>();
  const planned = plans.filter(({ path }) => {
    const leaves = importLeavesOut(root, path);
    if (leaves.kind === 'Some') leftOut.set(path, leaves.value);
    return leaves.kind === 'None';
  });
  const conflicts: string[] = [];
  const exported = new Map(planned.map((plan) => [plan.path, plan]));
  const scannedByPath = new Map(scanned.value.entries.map(entry => [entry.path, entry]));
  const imported = new Map(manifest.map(entry => [entry.path, entry]));
  // Legacy manifests knew only the content, so retain existing permissions.
  const legacy = (path: string) => imported.has(path) && imported.get(path)?.executable === undefined;
  const matches = (item: Planned, now: Version | undefined) =>
    same(now, item.before, legacy(item.path)) || same(now, item.after, legacy(item.path));
  for (const change of manifestChanges(manifest, scanned.value.entries)) {
    const path = change.replace(/ \((added|changed|removed)\)$/, '');
    // A file the export already wrote is not a change of the user's: the export was cut short and is run again.
    const plan = exported.get(path);
    const now = scannedByPath.get(path);
    if (plan !== undefined && (now === undefined ? plan.after === undefined : now.hash === plan.after?.hash && (legacy(path) || now.executable === plan.after.executable))) continue;
    conflicts.push(change);
  }
  for (const plan of planned) {
    const found = lookAt(root, plan.path);
    if (found.kind === 'Other') {
      conflicts.push(found.what);
      continue;
    }
    const now = found.kind === 'File' ? found : undefined;
    // Files the scan leaves out (ignored ones) are checked here too: the export never writes over what it did not see.
    if (!matches(plan, now) && !conflicts.some((line) => line.startsWith(`${plan.path} (`))) conflicts.push(`${plan.path} (changed)`);
  }
  if (isNonEmpty(conflicts)) {
    return err(`${directory} changed since it was imported (${move.source}); nothing was written. Changed:\n  ${[...new Set(conflicts)].sort().join('\n  ')}`);
  }
  const collision = nameCollision(root, planned);
  if (collision !== undefined) return err(collision);
  const result = { files: planned.length, hidden, leftOut: [...leftOut].map(([path, why]) => `${path}: ${why}`) };
  if (!planned.length) return ok(result);
  // Unlink the staging file immediately. A crash releases its disk
  // space, and exporting a large checkout uses one file at a time.
  const path = join(root, `.fwa-stage-${randomUUID()}`);
  const spool = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    unlinkSync(path);
    const sizes: number[] = [];
    const staged = await stage(pair => {
      if (leftOut.has(pair.path) || pair.after.kind === 'None') return;
      sizes.push(pair.after.value.length);
      writeAll(spool, pair.after.value);
    });
    if (!staged.ok) return staged;

    // Check every destination again after the asynchronous reads. A
    // concurrent edit must not be mistaken for an interrupted export.
    for (const item of planned) {
      const found = lookAt(root, item.path);
      if (found.kind === 'Other') return err(found.what);
      const now = found.kind === 'File' ? found : undefined;
      if (!matches(item, now) || importLeavesOut(root, item.path).kind === 'Some') return err(`${item.path} changed during export, nothing was written`);
    }

    let offset = 0;
    let index = 0;
    const piece = Buffer.alloc(65536);
    for (const item of planned) {
      const target = join(root, ...item.path.split('/'));
      const found = lookAt(root, item.path);
      if (found.kind === 'Other') return err(found.what);
      const now = found.kind === 'File' ? found : undefined;
      if (!matches(item, now)) return err(`${item.path} changed during export, left untouched`);
      if (!item.after) {
        if (now) unlinkSync(target);
        continue;
      }
      const size = sizes[index++];
      if (size === undefined) throw new Error('incomplete staged export');
      if (same(now, item.after, legacy(item.path))) {
        offset += size;
        continue;
      }
      let mode = now?.mode;
      if (mode !== undefined && !legacy(item.path) && item.after.executable !== now?.executable) {
        mode = item.after.executable ? mode | 0o100 | ((mode & 0o044) >> 2) : mode & ~0o111;
      }
      mkdirSync(dirname(target), { recursive: true });
      const published = await replaceFile(target, async descriptor => {
        let remaining = size;
        while (remaining > 0) {
          const n = readSync(spool, piece, 0, Math.min(piece.length, remaining), offset);
          if (!n) throw new Error('short read from staged export');
          writeAll(descriptor, piece.subarray(0, n));
          remaining -= n;
          offset += n;
        }
        return ok(null);
      }, mode, item.after.executable, { project, root, expected: now });
      if (!published.ok) return published;
    }
    project.recordExportScratch(root, '');
    return ok(result);
  } finally { closeSync(spool); }
}
