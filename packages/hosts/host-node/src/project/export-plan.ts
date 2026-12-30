// The workspace hash identifies a COW version. The checkout uses SHA-256
// of raw bytes, which is deliberately a separate comparison.
import { createHash } from 'node:crypto';
import { Sha256, err, isNonEmpty, manifestDigest, ok, protectsPath } from '@fwa/core';
import type { ManifestEntry, Result } from '@fwa/core';
import { sameVersions } from '@fwa/runtime';
import type { ExportFile, ExportVersion, Project } from '@fwa/runtime';
import type { ExportGuard } from './export.ts';

export interface Version {
  readonly hash: Sha256;
  readonly executable: boolean;
}

export interface Planned {
  readonly path: string;
  readonly before: Version | undefined;
  readonly after: Version | undefined;
  readonly size: number;
  readonly offset: number;
}

export async function prepare(project: Project, guard: ExportGuard) {
  const base = project.importBase();
  if (!base.ok) return base;
  const { layer, move, manifest } = base.value;
  const original = await project.exportFiles(layer, move.sealed);
  if (!original.ok) return original;
  const originalFiles = original.value;
  const readOnly: string[] = [];
  const hidden: string[] = [];
  const files: ExportFile[] = [];
  for (const file of originalFiles) {
    if (guard.readOnly.some(pattern => protectsPath(pattern, file.path))) readOnly.push(file.path);
    else if (guard.hidden.some(pattern => protectsPath(pattern, file.path))) hidden.push(file.path);
    else files.push(file);
  }
  if (isNonEmpty(readOnly)) {
    return err(`the session changed files that project.protectedPaths makes read-only for every role, which no tool or program may do; nothing was written. Read-only:\n  ${readOnly.join('\n  ')}`);
  }
  // An early file can change after its last read. A new or removed path
  // can also invalidate the plan without affecting any individual read.
  async function verify(): Promise<Result<null, string>> {
    const current = await project.exportFiles(layer, move.sealed);
    if (!current.ok) return current;
    if (!sameVersions(originalFiles, current.value)) return err('workspace changed during export, nothing was written. Review the changes and retry');
    return ok(null);
  }
  return ok({ files, verify, hidden, manifest, move });
}

export async function stageFiles(project: Project, files: readonly ExportFile[], manifest: readonly ManifestEntry[],
  digest: Sha256, append: (piece: Uint8Array) => void): Promise<Result<Planned[], string>> {
  // The committed manifest already holds the raw hash of imported bytes.
  // Some files predate the import and have no corresponding manifest row.
  if (manifestDigest(manifest) !== digest) return err('the import manifest does not match the recorded import');
  const originals = new Map(manifest.map(entry => [entry.path, entry]));
  async function version(file: ExportVersion, save: boolean): Promise<Result<Version, string>> {
    const hash = createHash('sha256');
    const read = await project.readExportFile(file, piece => {
      hash.update(piece);
      if (save) append(piece);
    });
    if (!read.ok) return read;
    const value = hash.digest('hex');
    if (!Sha256.is(value)) throw new Error('sha256 produced a malformed digest');
    return ok({ hash: value, executable: Boolean(file.mode & 0o111) });
  }
  let offset = 0;
  const plans: Planned[] = [];
  for (const file of files) {
    const { path } = file;
    let before: Version | undefined;
    if (file.before) {
      const entry = originals.get(path);
      if (entry) {
        before = { hash: entry.hash, executable: Boolean(file.before.mode & 0o111) };
      } else {
        const old = await version(file.before, false);
        if (!old.ok) return old;
        before = old.value;
      }
    }
    const after = file.after ? await version(file.after, true) : ok(undefined);
    if (!after.ok) return after;
    const size = file.after?.size ?? 0;
    plans.push({ path, before, after: after.value, size, offset });
    offset += size;
  }
  return ok(plans);
}
