// The host calls of the test runner (18.3 step 5, V11): what a test run in the
// sandbox may ask of the workspace, which is its files and nothing else. Every
// call goes through the view the caller is given, with the caller's path rules:
// a path it may not read is not there, one it may not write is read-only, and a
// file in a read-only zone is refused (18.4). Each call takes and returns JSON
// text; a failure the program should see is an answer with Node's error code
// (ENOENT, EROFS, ...), and anything else, such as the run's layer being gone,
// is the host's fault and is thrown.

import { WorkspacePath, describeFsError, utf8Decode, utf8Encode } from '@fwa/core';
import type { EntryInfo, FsError, SyncFs } from '@fwa/core';
import type { HostCallReply } from '@fwa/wasm-tools';

/** The names a test may call, and nothing else. */
export const TEST_HOST_CALLS: readonly string[] = ['read', 'readText', 'readBytes', 'stat', 'list', 'write', 'mkdir', 'remove', 'rename'];

const FILE_MODE = 0o644;
const DIRECTORY_MODE = 0o755;

type Answer = { readonly kind: 'Returned'; readonly json: string };

const answer = (value: unknown): Answer => ({ kind: 'Returned', json: JSON.stringify(value) });

/** Node's code for each failure a program is told about; any other failure is the host's. */
function codeOf(error: FsError): string {
  switch (error.kind) {
    case 'NotFound':
      return 'ENOENT';
    case 'NotAFile':
      return 'EISDIR';
    case 'NotADirectory':
      return 'ENOTDIR';
    case 'AlreadyExists':
      return 'EEXIST';
    case 'DirectoryNotEmpty':
      return 'ENOTEMPTY';
    case 'ReadOnlyMount':
    case 'ProtectedPath':
      return 'EROFS';
    case 'TooLarge':
      return 'EFBIG';
    case 'InvalidRange':
      return 'EINVAL';
    default:
      throw new Error(`the workspace could not serve a test's file call: ${describeFsError(error)}`);
  }
}

const failed = (error: FsError): Answer => answer({ kind: 'Error', code: codeOf(error), message: describeFsError(error) });

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function unbase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Text as Node decodes a file it is asked for as UTF-8: bytes that are not UTF-8 become U+FFFD. */
const lenient = new TextDecoder('utf-8');

function described(info: EntryInfo): { readonly kind: 'File' | 'Directory'; readonly size: number; readonly mode: number; readonly mtimeMs: number } {
  return { kind: info.kind, size: info.size, mode: info.mode, mtimeMs: info.mtime };
}

function wholeFile(fs: SyncFs, path: WorkspacePath): { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly error: FsError } {
  const info = fs.stat(path);
  if (!info.ok) return info;
  if (info.value.kind === 'Directory') return { ok: false, error: { kind: 'NotAFile', path } };
  const bytes = fs.read(path, 0, info.value.size);
  return bytes.ok ? { ok: true, bytes: bytes.value } : bytes;
}

function writeFile(fs: SyncFs, path: WorkspacePath, data: Uint8Array, flag: string): Answer {
  const info = fs.stat(path);
  if (info.ok && info.value.kind === 'Directory') return failed({ kind: 'NotAFile', path });
  if (info.ok && flag.includes('x')) return failed({ kind: 'AlreadyExists', path });
  if (!info.ok) {
    if (info.error.kind !== 'NotFound') return failed(info.error);
    const created = fs.create(path, FILE_MODE);
    if (!created.ok) return failed(created.error);
  }
  const appending = flag.startsWith('a');
  if (!appending && info.ok && info.value.size > 0) {
    const truncated = fs.truncate(path, 0);
    if (!truncated.ok) return failed(truncated.error);
  }
  const offset = appending && info.ok ? info.value.size : 0;
  const written = fs.write(path, offset, data);
  return written.ok ? answer({ kind: 'Done' }) : failed(written.error);
}

/**
 * Answers one host call of a test run. `read` is how modules are loaded: the
 * text of a UTF-8 file, or why there is none. The others are what `node:fs`
 * in the sandbox is made of.
 */
export function testHostCall(fs: SyncFs, name: string, args: readonly string[]): HostCallReply {
  const [first, second, third, fourth] = args;
  const pathOf = (text: string | undefined): WorkspacePath | undefined => {
    if (text === undefined) return undefined;
    const parsed = WorkspacePath.parse(text);
    return parsed.ok ? parsed.value : undefined;
  };
  const path = pathOf(first);
  if (path === undefined) return { kind: 'Threw', message: `${name} takes an absolute workspace path first` };
  switch (name) {
    case 'read': {
      const read = wholeFile(fs, path);
      if (!read.ok) return answer({ kind: 'Unreadable', why: read.error.kind === 'NotAFile' ? 'it is not a file' : 'it is not there, or not readable by this role', code: codeOf(read.error) });
      const decoded = utf8Decode(read.bytes);
      return answer(decoded.kind === 'Text' ? { kind: 'Text', text: decoded.text } : { kind: 'Unreadable', why: 'it is not UTF-8 text', code: 'EILSEQ' });
    }
    case 'readText': {
      const read = wholeFile(fs, path);
      return read.ok ? answer({ kind: 'Text', text: lenient.decode(read.bytes) }) : failed(read.error);
    }
    case 'readBytes': {
      const read = wholeFile(fs, path);
      return read.ok ? answer({ kind: 'Bytes', base64: base64(read.bytes) }) : failed(read.error);
    }
    case 'stat': {
      const info = fs.stat(path);
      return info.ok ? answer(described(info.value)) : failed(info.error);
    }
    case 'list': {
      const listed = fs.list(path);
      if (!listed.ok) return failed(listed.error);
      return answer({ kind: 'Entries', entries: listed.value.map((entry) => [entry.path.slice(entry.path.lastIndexOf('/') + 1), entry.kind]) });
    }
    case 'write': {
      if (second === undefined || (third !== 'utf8' && third !== 'base64') || fourth === undefined || !/^[aw]x?$/.test(fourth)) {
        return { kind: 'Threw', message: 'write takes a path, the data, its encoding (utf8 or base64) and a flag (w, wx, a or ax)' };
      }
      return writeFile(fs, path, third === 'utf8' ? utf8Encode(second) : unbase64(second), fourth);
    }
    case 'mkdir': {
      const made = fs.makeDirectory(path, DIRECTORY_MODE);
      return made.ok ? answer({ kind: 'Done' }) : failed(made.error);
    }
    case 'remove': {
      const removed = fs.remove(path);
      return removed.ok ? answer({ kind: 'Done' }) : failed(removed.error);
    }
    case 'rename': {
      const to = pathOf(second);
      if (to === undefined) return { kind: 'Threw', message: 'rename takes two absolute workspace paths' };
      const renamed = fs.rename(path, to);
      return renamed.ok ? answer({ kind: 'Done' }) : failed(renamed.error);
    }
    default:
      return { kind: 'Threw', message: `the test runner has no host call "${name}"` };
  }
}
