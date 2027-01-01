// Staging and compression for unbounded CLI and Git patch output.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createDeflate } from 'node:zlib';
import { MISSING_BLOB, base85Lines, err, gitBinaryHeader, ok } from '@fwa/core';
import type { DiffFile, LayerId, Result } from '@fwa/core';
import type { ExportFile, ExportVersion, Project } from '@fwa/runtime';

const BLOCK = 256 * 1024;

export function writeAll(descriptor: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const n = writeSync(descriptor, bytes, offset, bytes.length - offset);
    if (!n) throw new Error('incomplete export write');
    offset += n;
  }
}

/** Stage the entire comparison privately. A peer can change the first
 * file while we read the last. Wait for the consumer before reusing bytes. */
export async function publishDiff(project: Project, directory: string, layer: LayerId, against: LayerId,
  publish: (piece: Uint8Array) => Promise<void>): Promise<Result<null, string>> {
  // Stay within the Deno launcher's session permissions.
  const name = join(directory, `.fwa-diff-${randomUUID()}`);
  const fd = openSync(name, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    unlinkSync(name);
    const staged = await project.stageDiff(layer, against, bytes => writeAll(fd, bytes));
    if (!staged.ok) return staged;
    const size = fstatSync(fd).size;
    const buffer = new Uint8Array(Math.min(size, BLOCK));
    for (let offset = 0; offset < size;) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!n) return err('incomplete staged diff');
      await publish(buffer.subarray(0, n));
      offset += n;
    }
    return ok(null);
  } finally {
    closeSync(fd);
  }
}

async function blob(project: Project, file: ExportVersion | undefined): Promise<Result<string, string>> {
  if (!file) return ok(MISSING_BLOB);
  const hash = createHash('sha1').update(`blob ${file.size}\0`);
  const read = await project.readExportFile(file, bytes => hash.update(bytes));
  return read.ok ? ok(hash.digest('hex')) : read;
}

/** The index precedes the compressed literal. Hash both sides a piece
 * at a time, then reread the checked result under zlib backpressure. */
export async function writeBinary(project: Project, file: ExportFile, meta: DiffFile, write: (part: Uint8Array) => void): Promise<Result<null, string>> {
  const before = await blob(project, file.before);
  if (!before.ok) return before;
  const after = await blob(project, file.after);
  if (!after.ok) return after;
  const size = file.after?.size ?? 0;
  const emit = (text: string) => write(Buffer.from(text));
  emit(gitBinaryHeader(meta, before.value, after.value, size));
  if (before.value === after.value) return ok(null);

  async function* pieces() {
    if (!file.after) return;
    for (let offset = 0; offset < size; offset += BLOCK) {
      const piece = await project.readPiece(file.after, offset, Math.min(BLOCK, size - offset), 'export');
      if (!piece.ok) throw new Error(piece.error);
      yield piece.value;
    }
  }

  try {
    await pipeline(pieces(), createDeflate(), async (compressed: AsyncIterable<Uint8Array>) => {
      // Only the final base85 line may have fewer than 52 input bytes.
      let carry = new Uint8Array(0);
      for await (const part of compressed) {
        const bytes = Buffer.concat([carry, part]);
        const end = bytes.length - bytes.length % 52;
        if (end) emit(base85Lines(bytes.subarray(0, end)));
        carry = new Uint8Array(bytes.subarray(end));
      }
      emit(base85Lines(carry) + '\n');
    });
    return ok(null);
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
}
