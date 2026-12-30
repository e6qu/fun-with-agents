// Docker sees an ephemeral, policy-filtered copy. No host paths or tar
// extraction. Treat every byte of the result as untrusted workspace data.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { ENVIRONMENT_BLOCK_BYTES } from '@fwa/ports';
import type { EnvironmentCopy, EnvironmentRanges, MountPiece } from '@fwa/ports';
import { Count, WorkspacePath, describeFsError, describeProtectedChange, octetPayload, programMayWrite, programProtected, programSees } from '@fwa/core';
import type { EntryInfo, ExecRequest, FsRequest } from '@fwa/core';
import { MIN_FILE } from './cache-plan.ts';
import type { RealmClient } from '@fwa/runtime';

const MAX_ENTRIES = 10_000;
const MAX_BYTES = 256 * 1024 * 1024;
export const MAX_TRANSFER = MAX_BYTES + 32 * 1024 * 1024;
export const PIECE = ENVIRONMENT_BLOCK_BYTES;
export class OutputLimit extends Error {}
export type Visible = EntryInfo & { digest?: string; raw?: string; blocks?: readonly string[] };

export type Checkout = Awaited<ReturnType<typeof checkout>>;
export type WriteInput = (data: string | Uint8Array) => Promise<void>;
export interface CachedFile {
  readonly slot: number;
  readonly hash: string;
  readonly size: number;
  readonly digest: string;
  readonly raw: string;
  readonly blocks: readonly string[];
}

// Match the bridge's SHA-256 over relative path, NUL and file bytes.
// Same-path references use this digest. Copies require a separate visible input.
function fingerprint(root: WorkspacePath, path: WorkspacePath) {
  return createHash('sha256').update(path.slice(root.length + 1)).update('\0');
}
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function checkout(client: RealmClient, request: ExecRequest, root: WorkspacePath, signal: AbortSignal) {
  const { layer, access } = request;
  const depth = Number.MAX_SAFE_INTEGER;
  if (!Count.is(depth)) throw new Error('invalid listing depth');
  const list = await client.fs({ kind: 'List', layer, path: root, depth });
  if (list.kind !== 'Listed') throw new Error(list.kind === 'FsFailed' ? describeFsError(list.error) : 'cannot list workspace');
  if (list.entries.length > MAX_ENTRIES) throw new Error('Docker workspace exceeds 10000 entries');
  const visible = new Map<WorkspacePath, Visible>();
  let total = 0;
  let transfer = 4;
  for (const info of list.entries) {
    signal.throwIfAborted();
    const { path } = info;
    if (!WorkspacePath.within(path, root) || path === root || visible.has(path)) throw new Error('invalid workspace listing');
    const seen = programSees(access, path);
    if (seen === 'Nothing' || (seen === 'Ancestor' && info.kind === 'File')) continue;
    if (!Number.isSafeInteger(info.size) || info.size < 0) throw new Error('invalid workspace size');
    total += info.size;
    if (total > MAX_BYTES) throw new Error('Docker workspace exceeds 256 MiB');
    transfer += (info.size >= PIECE ? 65 : 0) + 32 + Math.ceil(Buffer.byteLength(path) / 3) * 4 + info.size;
    if (transfer > MAX_TRANSFER) throw new Error('Docker checkout exceeds transfer limit');
    visible.set(path, { ...info });
  }
  async function sendFile(path: WorkspacePath, info: Visible, write: WriteInput, blocks?: string[]) {
    const digest = fingerprint(root, path);
    for (let offset = 0; offset < info.size; offset += PIECE) {
      signal.throwIfAborted();
      const length = Math.min(PIECE, info.size - offset);
      const read = await client.fs({ kind: 'Read', layer, path, range: { kind: 'Slice', offset, length } });
      if (read.kind !== 'ReadDone' || read.content.bytes.length !== length || info.content.kind !== 'FileContent' ||
          read.info.content.kind !== 'FileContent' || info.content.hash !== read.info.content.hash ||
          read.info.mode !== info.mode || read.info.size !== info.size || read.info.path !== path) {
        throw new Error('workspace changed during checkout, retry the command');
      }
      digest.update(read.content.bytes);
      if (blocks) blocks.push(createHash('sha256').update(read.content.bytes).digest('hex'));
      await write(read.content.bytes);
    }
    return digest.digest('hex');
  }
  async function send(write: WriteInput, cached?: ReadonlyMap<WorkspacePath, CachedFile>) {
    let manifestBytes = 0;
    for (const [path, info] of visible) {
      signal.throwIfAborted();
      const name = Buffer.from(path.slice(root.length + 1)).toString('base64');
      if (info.kind === 'Directory') {
        await write(`D ${name}\n`);
        continue;
      }
      const hit = cached?.get(path);
      if (hit) {
        manifestBytes += 65 * (hit.blocks.length + 1);
        if (transfer + manifestBytes > MAX_TRANSFER) throw new Error('Docker checkout exceeds transfer limit');
        info.digest = hit.digest;
        info.raw = hit.raw;
        info.blocks = hit.blocks;
        await write(`${info.mode & 0o111 ? 'Y' : 'C'} ${name} ${info.size} ${hit.slot} ${hit.digest} ${hit.raw}\n`);
        await write(hit.blocks.join('\n') + '\n');
        continue;
      }
      delete info.raw;
      delete info.blocks;
      await write(`${info.mode & 0o111 ? 'X' : 'F'} ${name} ${info.size}\n`);
      info.digest = await sendFile(path, info, write);
      if (info.size >= PIECE) await write(info.digest + '\n');
    }
    await write('END\n');
  }
  const prefix = (path: WorkspacePath) => Buffer.from(path.slice(root.length + 1) + '\0').toString('base64');
  return { before: list.entries, visible, send, sendFile, prefix };
}

export interface Source {
  readonly length: number;
  read(offset: number, length: number): Buffer;
}

// Keep untrusted paths out of host filesystem calls. A crash or close
// releases this descriptor, including a partial response.
export function resultSpool(directory: string) {
  const name = join(directory, '.fwa-response-' + randomUUID());
  const fd = openSync(name, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { unlinkSync(name); } catch (error) { closeSync(fd); throw error; }
  let length = 0;
  return {
    get length() { return length; },
    append(chunk: Buffer) {
      if (length + chunk.length > MAX_TRANSFER) throw new Error('Docker response exceeds transfer limit');
      for (let i = 0; i < chunk.length;) {
        const n = writeSync(fd, chunk, i, chunk.length - i);
        if (!n) throw new Error('incomplete Docker spool write');
        i += n;
      }
      length += chunk.length;
    },
    read(offset: number, count: number) {
      if (offset < 0 || count < 0 || count > PIECE || offset + count > length) throw new Error('invalid Docker read');
      const bytes = Buffer.allocUnsafe(count);
      for (let i = 0; i < count;) {
        const n = readSync(fd, bytes, i, count - i, offset + i);
        if (!n) throw new Error('incomplete Docker output');
        i += n;
      }
      return bytes;
    },
    close() { closeSync(fd); },
  };
}

interface Block { offset: number; size: number }
export type File =
  | (Block & { kind: 'Data'; digest: string })
  | { kind: 'Reuse'; size: number; digest: string }
  | { kind: 'Copy'; size: number; copy: EnvironmentCopy }
  | { kind: 'Ranges'; size: number; claimedDigest: string; changed: (Block & { destination: number; digest: string })[]; reused: number };

// NUL-terminated fields and length-prefixed raw bytes include newlines,
// spaces, empty files and arbitrary binary contents without quoting.
export function unpack(source: Source, root: WorkspacePath, outputLimit: number, visible: ReadonlyMap<WorkspacePath, Visible> = new Map()) {
  let offset = 0;
  let window: Buffer = Buffer.alloc(0);
  let start = 0;
  const field = () => {
    if (!window.length || (offset + 16385 > start + window.length && start + window.length < source.length)) {
      start = offset;
      window = source.read(offset, Math.min(65536, source.length - offset));
    }
    const end = window.indexOf(0, offset - start);
    if (end < 0 || end + start - offset > 16384) throw new Error('malformed Docker response');
    const value = decoder.decode(window.subarray(offset - start, end));
    offset = start + end + 1;
    return value;
  };
  const block = (): Block => {
    const size = field().trim();
    if (!/^[0-9]{1,10}$/.test(size) || offset + Number(size) > source.length) throw new Error('incomplete Docker output');
    const begin = offset;
    offset += Number(size);
    return { offset: begin, size: Number(size) };
  };
  const code = field();
  if (!/^[0-9]{1,3}$/.test(code) || Number(code) > 255) throw new Error('invalid Docker exit status');
  const out = block();
  const err = block();
  if (out.size + err.size > outputLimit) throw new OutputLimit();
  const output = (part: Block) => {
    const data = Buffer.allocUnsafe(part.size);
    for (let i = 0; i < part.size; i += PIECE) source.read(part.offset + i, Math.min(PIECE, part.size - i)).copy(data, i);
    return data;
  };
  // The program can request only content that this command was actually
  // given. Never resolve a reference against the unfiltered listing.
  const inputs = new Map<string, Visible>();
  for (const [path, info] of visible) {
    if (path === info.path && info.kind === 'File' && info.size >= MIN_FILE && info.raw && info.digest && info.blocks) inputs.set(info.raw, info);
  }
  const executables = new Set<WorkspacePath>();
  const files = new Map<WorkspacePath, File | null>();
  let total = 0;
  for (;;) {
    const record = field();
    if (record === 'END') break;
    const reuse = record === 'R';
    const ranges = record === 'P';
    const copy = record === 'L';
    const kind = reuse || ranges || copy ? field() : record;
    if ((reuse || ranges || copy) && kind === 'D') throw new Error('invalid Docker file reference');
    if (kind !== 'D' && kind !== 'F' && kind !== 'X') throw new Error('unsupported Docker entry, only regular files and directories can be saved');
    const path = root + '/' + field();
    if (!WorkspacePath.is(path) || files.has(path)) throw new Error('invalid or duplicate Docker path');
    if (files.size >= MAX_ENTRIES) throw new Error('Docker result exceeds 10000 entries');
    if (kind === 'D') { files.set(path, null); continue; }
    if (kind === 'X') executables.add(path);
    if (copy) {
      const length = field();
      const raw = field();
      const input = inputs.get(raw);
      if (!input || input.content.kind !== 'FileContent' || String(input.size) !== length || !/^[0-9a-f]{64}$/.test(raw)) {
        throw new Error('invalid Docker copy reference');
      }
      const size = input.size;
      total += size;
      if (total > MAX_BYTES) throw new Error('Docker result exceeds 256 MiB');
      const old = visible.get(path);
      if (old?.raw === raw && old.size === size && old.digest) files.set(path, { kind: 'Reuse', size, digest: old.digest });
      else files.set(path, { kind: 'Copy', size, copy: { path, from: input.path, hash: input.content.hash } });
      continue;
    }
    if (reuse) {
      const digest = field();
      const original = visible.get(path);
      if (original?.kind !== 'File' || original.content.kind !== 'FileContent' || original.digest !== digest || original.size < PIECE) {
        throw new Error('invalid Docker file reference');
      }
      total += original.size;
      if (total > MAX_BYTES) throw new Error('Docker result exceeds 256 MiB');
      files.set(path, { kind: 'Reuse', size: original.size, digest });
      continue;
    }
    if (ranges) {
      const original = visible.get(path);
      const length = field();
      // This is an extra check on the disposable cache, never authority
      // for a workspace edit or an unchanged block.
      const claimedDigest = field();
      if (!/^[0-9a-f]{64}$/.test(claimedDigest) || original?.kind !== 'File' || !original.blocks || !original.digest || !/^[0-9]{1,10}$/.test(length)) {
        throw new Error('invalid Docker range reference');
      }
      const size = Number(length);
      total += size;
      if (total > MAX_BYTES) throw new Error('Docker result exceeds 256 MiB');
      const changed = [];
      let reused = 0;
      for (let destination = 0; destination < size; destination += PIECE) {
        const tag = field();
        const digest = field();
        const count = Math.min(PIECE, size - destination);
        // A reference must match this path, this offset and the original
        // block length. In particular a short tail cannot stand for growth.
        if (tag === 'R') {
          if (original.blocks[destination / PIECE] !== digest || Math.min(PIECE, original.size - destination) !== count) {
            throw new Error('invalid Docker block reference');
          }
          reused += count;
        } else {
          if (tag !== 'B' || offset + count > source.length ||
              createHash('sha256').update(source.read(offset, count)).digest('hex') !== digest) {
            throw new Error('invalid Docker block data');
          }
          changed.push({ offset, size: count, destination, digest });
          offset += count;
        }
      }
      if (!changed.length && size === original.size) files.set(path, { kind: 'Reuse', size, digest: original.digest });
      else files.set(path, { kind: 'Ranges', size, claimedDigest, changed, reused });
      continue;
    }
    const data = block();
    total += data.size;
    if (total > MAX_BYTES) throw new Error('Docker result exceeds 256 MiB');
    const digest = fingerprint(root, path);
    for (let i = 0; i < data.size; i += PIECE) digest.update(source.read(data.offset + i, Math.min(PIECE, data.size - i)));
    files.set(path, { kind: 'Data', ...data, digest: digest.digest('hex') });
  }
  if (offset !== source.length) throw new Error('trailing Docker output');
  for (const path of files.keys()) {
    const parent = WorkspacePath.parent(path);
    if (parent !== root && files.get(parent) !== null) throw new Error('missing Docker parent directory');
  }
  return { code: Number(code), stdout: output(out), stderr: output(err), files, executables };
}

// Only changed files cross the realm channel. A write in the final plan
// references the completed file at that path in the batch.
export async function publish(client: RealmClient, request: ExecRequest, root: WorkspacePath, snapshot: Awaited<ReturnType<typeof checkout>>,
  source: Source, result: ReturnType<typeof unpack>, edits: FsRequest[], signal: AbortSignal) {
  const batch = randomUUID();
  const reuse: WorkspacePath[] = [];
  const ranges: EnvironmentRanges[] = [];
  const copies: EnvironmentCopy[] = [];
  let started = false;
  let size = 0;
  let pieces: MountPiece[] = [];
  const flush = async () => {
    signal.throwIfAborted();
    const action = started ? 'Append' : 'Begin';
    started = true;
    const reply = await client.stageEnvironment(batch, action, pieces);
    if (reply.kind !== 'Patched') throw new Error(reply.kind === 'FsFailed' ? describeFsError(reply.error) : 'cannot stage Docker files');
    size = 0;
    pieces = [];
  };
  try {
    for (const edit of edits) {
      if (edit.kind !== 'Write') continue;
      const file = result.files.get(edit.path);
      if (!file) throw new Error('missing Docker file');
      if (file.kind === 'Copy') {
        copies.push(file.copy);
        continue;
      }
      // A small inline file or an image without sha256sum can also
      // return identical bytes with just an executable-bit change.
      if (file.kind === 'Reuse' || (file.kind === 'Data' && snapshot.visible.get(edit.path)?.digest === file.digest)) {
        reuse.push(edit.path);
        continue;
      }
      // Stage the changed bytes contiguously. Destination offsets travel
      // only in the final guarded publication. If every block changed,
      // the upload is already a complete file.
      if (file.kind === 'Ranges' && file.reused) {
        ranges.push({ path: edit.path, size: file.size, offsets: file.changed.map(p => p.destination) });
      }
      const blocks = file.kind === 'Ranges' ? file.changed : [file];
      // A pure truncation still needs a completed empty staged file.
      const packed = blocks.length ? blocks : [{ offset: 0, size: 0 }];
      let sent = 0;
      for (const [index, part] of packed.entries()) {
        for (let offset = 0; ; offset += PIECE) {
          const length = Math.min(PIECE, part.size - offset);
          if (size + length > PIECE || pieces.length >= 128) await flush();
          const last = offset + length === part.size;
          pieces.push({ path: edit.path, offset: sent, end: last && index === packed.length - 1 ? 'Last' : 'More',
            content: octetPayload(source.read(part.offset + offset, length)) });
          sent += length;
          size += length;
          if (last) break;
        }
      }
    }
    // Copy-only plans still reserve a unique batch. The realm pins
    // their source chunks inside the final transaction.
    if (pieces.length || (copies.length && !started)) await flush();
    signal.throwIfAborted();
    const reply = await client.applyEnvironment(request.layer, root, snapshot.before, edits, [...result.executables], batch, reuse, ranges, copies);
    if (reply.kind === 'Patched') started = false;
    return reply;
  } finally {
    if (started) await client.stageEnvironment(batch, 'Discard', []).catch(() => {});
  }
}

export function editsFor(request: ExecRequest, visible: ReadonlyMap<WorkspacePath, Visible>, files: ReadonlyMap<WorkspacePath, File | null>, executables: ReadonlySet<WorkspacePath>): FsRequest[] {
  const { access, layer } = request;
  const edits: FsRequest[] = [];
  const check = (path: WorkspacePath, fresh: boolean) => {
    if (!programMayWrite(access, path)) throw new Error(`Docker write denied at ${path}`);
    const denied = programProtected(access, path, fresh ? 'NewFile' : 'File');
    if (denied.kind === 'Some') throw new Error(describeProtectedChange(denied.value));
  };
  // Children go first on removal. Create parents before files. A type
  // replacement is both operations, and they commit or roll back together.
  for (const [path, info] of [...visible].reverse()) {
    if (files.has(path) && (files.get(path) === null) === (info.kind === 'Directory')) continue;
    check(path, false);
    edits.push({ kind: 'Remove', path, layer, recursive: false, protected: access.protected });
  }
  for (const [path, bytes] of [...files].sort(([a], [b]) => a.length - b.length)) {
    const old = visible.get(path);
    if (bytes === null) {
      if (old?.kind === 'Directory') continue;
      check(path, true);
      edits.push({ kind: 'MakeDirectory', path, layer });
    } else {
      const hash = old?.content.kind === 'FileContent' ? old.content.hash : undefined;
      if (bytes.kind !== 'Ranges' && bytes.kind !== 'Copy' && hash && old && Boolean(old.mode & 0o111) === executables.has(path) && old.digest === bytes.digest) continue;
      check(path, !hash);
      edits.push({ kind: 'Write', path, layer, content: octetPayload(new Uint8Array()), protected: access.protected,
        mode: hash ? 'Overwrite' : 'Create', guard: hash ? { kind: 'ReadAs', hash } : { kind: 'Unread' } });
    }
  }
  return edits;
}
