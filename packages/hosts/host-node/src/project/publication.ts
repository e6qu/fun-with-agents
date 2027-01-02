// Sibling-file publication for checkout files, Git patches and transcripts.
// Callers still need an idle destination. Portable Node cannot make the final
// check and rename a single conditional filesystem operation.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fields, integer, parseJson, string } from '@fwa/codec';
import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import type { ExportFile, Project } from '@fwa/runtime';
import { hashFile, isGitName } from './scan.ts';
import { writeAll } from './stream-patch.ts';

type Check = Result<null, string>;

export function identity(stat: { dev: number; ino: number; birthtimeMs: number }): string {
  // Deno reports integer milliseconds and Node can report fractions.
  return `${stat.dev}:${stat.ino}:${Math.trunc(stat.birthtimeMs)}`;
}

export function directoryGuard(directory: string): () => boolean {
  const resolved = realpathSync(directory);
  const original = identity(lstatSync(resolved));
  return () => {
    try {
      if (realpathSync(directory) !== resolved) return false;
      const stat = lstatSync(resolved);
      return stat.isDirectory() && identity(stat) === original;
    } catch { return false; }
  };
}

function outputVersion(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`${path} is not a regular file, left untouched`);
  return `${identity(stat)}:${stat.mode}:${stat.nlink}:${stat.mtimeMs}:${hashFile(path).hash}`;
}

/** Capture before the first workspace request, including an absent output. */
export function captureOutput(path: string): Result<() => Check, string> {
  try {
    const version = outputVersion(path);
    return ok(() => {
      try {
        if (outputVersion(path) === version) return ok(null);
      } catch { /* an inaccessible destination also blocks replacement */ }
      return err(`${path} changed during export, left untouched`);
    });
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
}

interface Receipt {
  readonly path: string;
  readonly identity: string;
  readonly target: string;
  readonly size: number;
  readonly hash: string;
}

const legacy = fields<{ path: string; identity: string }>({ path: string, identity: string });
const receipt = fields<Receipt>({ path: string, identity: string, target: string, size: integer, hash: string });

function owned(path: string, id: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return !!stat && stat.isFile() && stat.nlink === 1 && identity(stat) === id;
}

// A crash can land partway through a write. Only discard a nonempty
// prefix when the checked workspace version still supplies those bytes.
async function recognized(project: Project, path: string, record: Receipt | undefined, files: readonly ExportFile[]): Promise<boolean> {
  const current = hashFile(path);
  if (!current.size) return true;
  if (!record || current.size > record.size) return false;
  if (current.size === record.size) return current.hash === record.hash;
  const version = files.find(file => file.path === record.target)?.after;
  if (!version || version.size !== record.size) return false;
  const hash = createHash('sha256');
  const whole = createHash('sha256');
  let remaining = current.size;
  const read = await project.readExportFile(version, bytes => {
    whole.update(bytes);
    if (remaining > 0) hash.update(bytes.subarray(0, remaining));
    remaining -= bytes.length;
  });
  return read.ok && whole.digest('hex') === record.hash && hash.digest('hex') === current.hash;
}

export async function recoverScratch(project: Project, root: string, files: readonly ExportFile[]): Promise<Check> {
  const saved = project.exportScratch(root);
  if (saved.kind === 'None' || !saved.value) return ok(null);
  const parsed = parseJson(receipt, saved.value);
  const loaded = parsed.ok ? parsed : parseJson(legacy, saved.value);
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
    if (!stat) {
      project.recordExportScratch(root, '');
      return ok(null);
    }
    if (!stat.isDirectory()) return err(`changed export directory at ${parent}`);
  }
  const file = join(parent, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    const directory = directoryGuard(parent);
    if (!owned(file, recorded) || !(await recognized(project, file, parsed.ok ? parsed.value : undefined, files)) ||
        !directory() || !owned(file, recorded)) return err(`unrecognized file at ${file}, left untouched`);
    const after = lstatSync(file);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      return err(`changed file at ${file}, left untouched`);
    }
    unlinkSync(file);
  }
  project.recordExportScratch(root, '');
  return ok(null);
}

interface Checkout {
  readonly project: Project;
  readonly root: string;
  readonly hash: string;
  readonly size: number;
  readonly mode: number | undefined;
  readonly executable: boolean;
}

// Read through the original descriptor even if the final mode is write-only.
function intact(fd: number, size: number, expected: string): boolean {
  const stat = fstatSync(fd);
  if (stat.size !== size || stat.nlink !== 1) return false;
  const piece = Buffer.alloc(Math.min(size, 65536));
  const hash = createHash('sha256');
  let offset = 0;
  while (offset < size) {
    const n = readSync(fd, piece, 0, Math.min(piece.length, size - offset), offset);
    if (!n) return false;
    hash.update(piece.subarray(0, n));
    offset += n;
  }
  const after = fstatSync(fd);
  return after.size === size && after.mtimeMs === stat.mtimeMs && after.ctimeMs === stat.ctimeMs && hash.digest('hex') === expected;
}

/** Hold the descriptor until publication. A substituted name must never
 * be renamed or unlinked, even on an error path. */
export async function replaceFile<T>(path: string, check: () => Check,
  write: (emit: (bytes: Uint8Array) => void) => Promise<Result<T, string>>, checkout?: Checkout, token: string = randomUUID()): Promise<Result<T, string>> {
  const ready = check();
  if (!ready.ok) return ready;
  if (!/^[a-f0-9-]{36}$/.test(token)) return err('invalid export staging ID');
  const temporary = join(dirname(path), `.fwa-export-${token}`);
  const initialMode = checkout && checkout.mode === undefined ? (checkout.executable ? 0o755 : 0o644) : 0o600;
  const fd = openSync(temporary, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, initialMode);
  const hash = createHash('sha256');
  let size = 0;
  let renamed = false;
  let expected: string | undefined;
  let id: string | undefined;
  try {
    const opened = fstatSync(fd);
    id = identity(opened);
    const mode = checkout ? (checkout.mode ?? opened.mode) & 0o777 : 0o600;
    fchmodSync(fd, 0o600);
    if (checkout) checkout.project.recordExportScratch(checkout.root, receipt.encode({
      path: relative(checkout.root, temporary), identity: id, target: relative(checkout.root, path),
      size: checkout.size, hash: checkout.hash,
    }));
    const changed = () => err(`temporary file changed during export at ${temporary}, left untouched`);
    if (!owned(temporary, id) || fstatSync(fd).size !== 0) return changed();
    let interrupted = false;
    const written = await write(bytes => {
      if (interrupted) return;
      // The first workspace read may have yielded since creation. Append
      // throughout so a later extension cannot be silently overwritten.
      if (!size && (!owned(temporary, identity(opened)) || fstatSync(fd).size !== 0)) {
        interrupted = true;
        return;
      }
      hash.update(bytes);
      writeAll(fd, bytes);
      size += bytes.length;
    });
    expected = hash.digest('hex');
    if (interrupted) return changed();
    if (!written.ok) return written;
    if (checkout && expected !== checkout.hash) return err(`staged contents changed for ${path}, left untouched`);
    if (!owned(temporary, id) || !intact(fd, size, expected)) return changed();
    fchmodSync(fd, mode);
    fsyncSync(fd);
    const before = fstatSync(fd);
    const final = check();
    if (!final.ok) return final;
    const after = fstatSync(fd);
    if (after.size !== size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        !owned(temporary, id)) return changed();
    renameSync(temporary, path);
    renamed = true;
    return written;
  } finally {
    try {
      if (!renamed && id && owned(temporary, id)) {
        // Even a throwing writer may have left an unrelated file here.
        // Leave changed data for inspection and close our own descriptor.
        const digest = expected ?? hash.digest('hex');
        if (intact(fd, size, digest) && owned(temporary, id)) unlinkSync(temporary);
      }
    } finally { closeSync(fd); }
  }
}
