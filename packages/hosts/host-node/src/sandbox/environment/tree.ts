// Docker sees an ephemeral, policy-filtered copy. No host paths or tar
// extraction. Treat every byte of the result as untrusted workspace data.
import { Count, WorkspacePath, describeFsError, describeProtectedChange, hashBytes, octetPayload, programMayWrite, programProtected, programSees } from '@fwa/core';
import type { EntryInfo, ExecRequest, FsRequest } from '@fwa/core';
import type { RealmClient } from '@fwa/runtime';

const MAX_ENTRIES = 10_000;
const MAX_BYTES = 16 * 1024 * 1024;
export const MAX_TRANSFER = 32 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function checkout(client: RealmClient, request: ExecRequest, root: WorkspacePath, signal: AbortSignal) {
  const { layer, access } = request;
  const depth = Number.MAX_SAFE_INTEGER;
  if (!Count.is(depth)) throw new Error('invalid listing depth');
  const list = await client.fs({ kind: 'List', layer, path: root, depth });
  if (list.kind !== 'Listed') throw new Error(list.kind === 'FsFailed' ? describeFsError(list.error) : 'cannot list workspace');
  if (list.entries.length > MAX_ENTRIES) throw new Error('Docker workspace exceeds 10000 entries');
  const input: string[] = [];
  const visible = new Map<WorkspacePath, EntryInfo & { digest?: string }>();
  let total = 0;
  let transfer = 0;
  for (const info of list.entries) {
    signal.throwIfAborted();
    const { path } = info;
    if (!WorkspacePath.within(path, root) || path === root) throw new Error('invalid workspace listing');
    const seen = programSees(access, path);
    if (seen === 'Nothing' || (seen === 'Ancestor' && info.kind === 'File')) continue;
    const relative = path.slice(root.length + 1);
    const name = Buffer.from(relative).toString('base64');
    let record = `D ${name}\n`;
    if (info.kind === 'File') {
      total += info.size;
      if (total > MAX_BYTES) throw new Error('Docker workspace exceeds 16 MiB');
      const read = await client.fs({ kind: 'Read', layer, path, range: { kind: 'Whole' } });
      if (read.kind !== 'ReadDone' || info.content.kind !== 'FileContent' || read.info.content.kind !== 'FileContent' || info.content.hash !== read.info.content.hash) {
        throw new Error('workspace changed during checkout, retry the command');
      }
      visible.set(path, { ...info, digest: hashBytes(read.content.bytes) });
      record = `${info.mode & 0o111 ? 'X' : 'F'} ${name} ${Buffer.from(read.content.bytes).toString('base64')}\n`;
    }
    transfer += record.length;
    if (transfer > MAX_TRANSFER) throw new Error('Docker checkout exceeds transfer limit');
    input.push(record);
    if (info.kind === 'Directory') visible.set(path, info);
  }
  input.push('END\n');
  return { before: list.entries, visible, input: input.join('') };
}

// NUL-terminated fields and length-prefixed raw bytes include newlines,
// spaces, empty files and arbitrary binary contents without quoting.
export function unpack(bytes: Buffer, root: WorkspacePath) {
  let offset = 0;
  const field = () => {
    const end = bytes.indexOf(0, offset);
    if (end < 0 || end - offset > 16384) throw new Error('malformed Docker response');
    const value = decoder.decode(bytes.subarray(offset, end));
    offset = end + 1;
    return value;
  };
  const block = () => {
    const size = field().trim();
    if (!/^[0-9]{1,10}$/.test(size) || offset + Number(size) > bytes.length) throw new Error('incomplete Docker output');
    const start = offset;
    offset += Number(size);
    return bytes.subarray(start, offset);
  };
  const code = field();
  if (!/^[0-9]{1,3}$/.test(code) || Number(code) > 255) throw new Error('invalid Docker exit status');
  const stdout = block();
  const stderr = block();
  const executables = new Set<WorkspacePath>();
  const files = new Map<WorkspacePath, Buffer | null>();
  let total = 0;
  for (;;) {
    const kind = field();
    if (kind === 'END') break;
    if (kind !== 'D' && kind !== 'F' && kind !== 'X') throw new Error('unsupported Docker entry, only regular files and directories can be saved');
    const path = root + '/' + field();
    if (!WorkspacePath.is(path) || files.has(path)) throw new Error('invalid or duplicate Docker path');
    const data = kind === 'D' ? null : block();
    total += data?.length ?? 0;
    if (total > MAX_BYTES || files.size >= MAX_ENTRIES) throw new Error('Docker result exceeds 16 MiB or 10000 entries');
    if (kind === 'X') executables.add(path);
    files.set(path, data);
  }
  if (offset !== bytes.length) throw new Error('trailing Docker output');
  for (const path of files.keys()) {
    const parent = WorkspacePath.parent(path);
    if (parent !== root && files.get(parent) !== null) throw new Error('missing Docker parent directory');
  }
  return { code: Number(code), stdout, stderr, files, executables };
}

export function editsFor(request: ExecRequest, visible: ReadonlyMap<WorkspacePath, EntryInfo & { digest?: string }>, files: ReadonlyMap<WorkspacePath, Buffer | null>, executables: ReadonlySet<WorkspacePath>): FsRequest[] {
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
      if (hash && old && Boolean(old.mode & 0o111) === executables.has(path) && old.digest === hashBytes(bytes)) continue;
      check(path, !hash);
      edits.push({ kind: 'Write', path, layer, content: octetPayload(bytes), protected: access.protected,
        mode: hash ? 'Overwrite' : 'Create', guard: hash ? { kind: 'ReadAs', hash } : { kind: 'Unread' } });
    }
  }
  return edits;
}
