// An Emscripten filesystem backend that maps a mount point onto a `SyncFs`
// (design 7.2, assumption V7). It has the shape `FS.mount` accepts (`mount`,
// `node_ops`, `stream_ops`) and is modelled on Emscripten's own NODEFS.
//
// Nothing is cached here except Emscripten's nodes, which are names and modes.
// Every read and write goes to `SyncFs.read` and `SyncFs.write` at an offset;
// no file content is kept in JavaScript memory between calls.
//
// Emscripten's `FS` object has no types of its own. The small interfaces below
// describe exactly the parts this file touches, and `parseEmscriptenFs` is the
// one place an untyped value becomes one of them.

import { absurd, WorkspacePath } from '@fwa/core';
import type { EntryInfo, FsError, Option, SyncFs, SyncFsResult } from '@fwa/core';

// --- Emscripten's side, as far as this backend uses it -----------------------

export interface EmscriptenNode {
  readonly id: number;
  name: string;
  mode: number;
  parent: EmscriptenNode;
  node_ops: NodeOperations;
  stream_ops: StreamOperations;
}

export interface EmscriptenStream {
  readonly node: EmscriptenNode;
  readonly position: number;
}

/** What `getattr` returns; Emscripten copies it into a `struct stat`. */
export interface NodeAttributes {
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
  readonly nlink: number;
  readonly uid: number;
  readonly gid: number;
  readonly rdev: number;
  readonly size: number;
  readonly atime: Date;
  readonly mtime: Date;
  readonly ctime: Date;
  readonly blksize: number;
  readonly blocks: number;
}

/** What `setattr` receives. Emscripten sets only the fields it wants changed. */
export interface AttributeChange {
  readonly mode?: number;
  readonly size?: number;
  readonly atime?: number;
  readonly mtime?: number;
}

export interface NodeOperations {
  readonly getattr: (node: EmscriptenNode) => NodeAttributes;
  readonly setattr: (node: EmscriptenNode, change: AttributeChange) => void;
  readonly lookup: (parent: EmscriptenNode, name: string) => EmscriptenNode;
  readonly mknod: (parent: EmscriptenNode, name: string, mode: number, dev: number) => EmscriptenNode;
  readonly rename: (node: EmscriptenNode, newParent: EmscriptenNode, newName: string) => void;
  readonly unlink: (parent: EmscriptenNode, name: string) => void;
  readonly rmdir: (parent: EmscriptenNode, name: string) => void;
  readonly readdir: (node: EmscriptenNode) => readonly string[];
}

/** Emscripten passes its heap, which it views as signed bytes, or a plain byte array. */
export type ByteView = Uint8Array | Int8Array;

export interface StreamOperations {
  readonly read: (stream: EmscriptenStream, buffer: ByteView, offset: number, length: number, position: number) => number;
  readonly write: (stream: EmscriptenStream, buffer: ByteView, offset: number, length: number, position: number) => number;
  readonly llseek: (stream: EmscriptenStream, offset: number, whence: number) => number;
  readonly mmap: (stream: EmscriptenStream, length: number, position: number) => MappedRegion;
  readonly msync: (stream: EmscriptenStream, buffer: ByteView, offset: number, length: number) => number;
}

export interface MappedRegion {
  readonly ptr: number;
  readonly allocated: true;
}

/** The object `FS.mount` accepts as a filesystem type. */
export interface EmscriptenBackend {
  readonly mount: () => EmscriptenNode;
  readonly node_ops: NodeOperations;
  readonly stream_ops: StreamOperations;
}

/** No mount options: the backend is bound to its `SyncFs` when it is created. */
export interface NoMountOptions {
  readonly [option: string]: never;
}

export interface EmscriptenFs {
  readonly ErrnoError: new (errno: number) => object;
  readonly createNode: (parent: EmscriptenNode | null, name: string, mode: number, dev: number) => EmscriptenNode;
  readonly destroyNode: (node: EmscriptenNode) => void;
  /** Emscripten's node cache first, then the parent's `lookup`. Throws `ErrnoError`. */
  readonly lookupNode: (parent: EmscriptenNode, name: string) => EmscriptenNode;
  readonly mkdirTree: (path: string) => void;
  readonly mount: (type: EmscriptenBackend, options: NoMountOptions, mountPoint: string) => EmscriptenNode;
  readonly readdir: (path: string) => readonly string[];
  readonly stat: (path: string) => { readonly mode: number; readonly size: number };
  /** Like `stat`, but a symbolic link is reported as itself. */
  readonly lstat: (path: string) => { readonly mode: number };
  readonly chmod: (path: string, mode: number) => void;
}

const FS_FUNCTIONS = [
  'ErrnoError',
  'createNode',
  'destroyNode',
  'lookupNode',
  'mkdirTree',
  'mount',
  'readdir',
  'stat',
  'lstat',
  'chmod',
] as const;

function hasFunction(value: object, name: string): boolean {
  return typeof Reflect.get(value, name) === 'function';
}

function isEmscriptenFs(value: unknown): value is EmscriptenFs {
  return typeof value === 'object' && value !== null && FS_FUNCTIONS.every((name) => hasFunction(value, name));
}

/** Turns the untyped `FS` object Pyodide hands out into the part this backend uses. */
export function parseEmscriptenFs(value: unknown): Option<EmscriptenFs> {
  return isEmscriptenFs(value) ? { kind: 'Some', value } : { kind: 'None' };
}

/**
 * The interpreter's heap, for `mmap` only: Emscripten implements a file mapping
 * by copying the mapped range into memory it allocates.
 */
export interface HeapAccess {
  /** Allocates zeroed, page-aligned memory. Returns 0 when the heap cannot grow. */
  readonly allocate: (size: number) => number;
  /** The current view of the heap. It is replaced whenever the heap grows. */
  readonly bytes: () => Uint8Array;
}

// --- errno -------------------------------------------------------------------

/** Emscripten's errno values (wasi-libc numbering), for the errors this backend raises. */
export const ERRNO = {
  EINVAL: 28,
  EIO: 29,
  EISDIR: 31,
  ENAMETOOLONG: 37,
  ENODEV: 43,
  ENOENT: 44,
  ENOMEM: 48,
  ENOSYS: 52,
  ENOTDIR: 54,
  ENOTEMPTY: 55,
  EPERM: 63,
  EROFS: 69,
  EEXIST: 20,
  EFBIG: 22,
} as const;

/**
 * The errno a workspace error is reported as. Errors that only the layer and
 * search operations produce cannot come out of a `SyncFs` call; if one does, it
 * is reported as an I/O error rather than disguised as something else.
 */
export function errnoOf(error: FsError): number {
  switch (error.kind) {
    case 'NotFound':
      return ERRNO.ENOENT;
    case 'NotAFile':
      return ERRNO.EISDIR;
    case 'NotADirectory':
      return ERRNO.ENOTDIR;
    case 'AlreadyExists':
      return ERRNO.EEXIST;
    case 'DirectoryNotEmpty':
      return ERRNO.ENOTEMPTY;
    case 'TooLarge':
      return ERRNO.EFBIG;
    case 'ReadOnlyMount':
    case 'ProtectedPath':
    case 'LayerSealed':
      return ERRNO.EROFS;
    case 'InvalidRange':
      return ERRNO.EINVAL;
    case 'LayerNotFound':
    case 'LayerNotSealed':
    case 'LayerHasChildren':
    case 'NotAnAncestor':
    case 'NotText':
    case 'EditNoMatch':
    case 'EditAmbiguous':
    case 'InvalidPattern':
    case 'MergeConflict':
    case 'NotReadBeforeWrite':
    case 'ChangedSinceRead':
    case 'PatchFailed':
      return ERRNO.EIO;
    default:
      return absurd(error);
  }
}

// --- the backend -------------------------------------------------------------

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFMT = 0o170000;
const PERMISSIONS = 0o7777;
const SEEK_CUR = 1;
const SEEK_END = 2;

/** Largest single `SyncFs.read`: one chunk of the store (design 6.1). */
export const READ_PIECE_BYTES = 256 * 1024;

const BLOCK_BYTES = 4096;

function modeOf(info: EntryInfo): number {
  return (info.kind === 'Directory' ? S_IFDIR : S_IFREG) | (info.mode & PERMISSIONS);
}

function isDirectoryMode(mode: number): boolean {
  return (mode & S_IFMT) === S_IFDIR;
}

function isFileMode(mode: number): boolean {
  return (mode & S_IFMT) === S_IFREG;
}

function unsigned(buffer: ByteView): Uint8Array {
  return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function errnoOfThrown(thrown: unknown): Option<number> {
  if (typeof thrown === 'object' && thrown !== null && 'errno' in thrown && typeof thrown.errno === 'number') {
    return { kind: 'Some', value: thrown.errno };
  }
  return { kind: 'None' };
}

/** A directory listing being turned into nodes, so that `lookup` need not ask again. */
interface Listing {
  readonly parent: EmscriptenNode;
  readonly entries: ReadonlyMap<string, EntryInfo>;
}

/**
 * Builds the backend for one mount. `emscripten` is the interpreter's `FS`
 * object; `fs` is the tree the mount point shows, with the mount point as `/`.
 */
export function createSyncFsBackend(emscripten: EmscriptenFs, fs: SyncFs, heap: HeapAccess): EmscriptenBackend {
  let listing: Option<Listing> = { kind: 'None' };

  const fail = (errno: number): never => {
    throw new emscripten.ErrnoError(errno);
  };

  const unwrap = <T>(result: SyncFsResult<T>): T => (result.ok ? result.value : fail(errnoOf(result.error)));

  const pathOf = (node: EmscriptenNode): WorkspacePath => {
    const names: string[] = [];
    for (let at = node; at.parent !== at; at = at.parent) names.push(at.name);
    const parsed = WorkspacePath.parse(`/${names.reverse().join('/')}`);
    return parsed.ok ? parsed.value : fail(ERRNO.ENAMETOOLONG);
  };

  const childPath = (parent: EmscriptenNode, name: string): WorkspacePath => {
    const resolved = WorkspacePath.resolve(pathOf(parent), name);
    // Emscripten resolves `.` and `..` itself, so a name that does not resolve
    // to a child is one the workspace cannot hold: too long, or with a NUL.
    if (!resolved.ok || WorkspacePath.base(resolved.value) !== name) return fail(ERRNO.ENAMETOOLONG);
    return resolved.value;
  };

  const makeNode = (parent: EmscriptenNode | null, name: string, mode: number): EmscriptenNode => {
    const node = emscripten.createNode(parent, name, mode, 0);
    node.node_ops = nodeOps;
    node.stream_ops = streamOps;
    return node;
  };

  const sizeOf = (node: EmscriptenNode): number => unwrap(fs.stat(pathOf(node))).size;

  const read: StreamOperations['read'] = (stream, buffer, offset, length, position) => {
    const path = pathOf(stream.node);
    let done = 0;
    while (done < length) {
      const want = Math.min(READ_PIECE_BYTES, length - done);
      const piece = unwrap(fs.read(path, position + done, want));
      if (piece.length > want) throw new Error(`SyncFs.read returned ${piece.length} bytes when asked for ${want}`);
      buffer.set(piece, offset + done);
      done += piece.length;
      if (piece.length < want) break;
    }
    return done;
  };

  const write: StreamOperations['write'] = (stream, buffer, offset, length, position) => {
    if (length === 0) return 0;
    // A view of the caller's bytes, not a copy; `SyncFs.write` stores them before it returns.
    unwrap(fs.write(pathOf(stream.node), position, unsigned(buffer).subarray(offset, offset + length)));
    return length;
  };

  const nodeOps: NodeOperations = {
    getattr: (node) => {
      const info = unwrap(fs.stat(pathOf(node)));
      const when = new Date(info.mtime);
      return {
        dev: 1,
        ino: node.id,
        mode: modeOf(info),
        nlink: 1,
        uid: 0,
        gid: 0,
        rdev: 0,
        size: info.size,
        atime: when,
        mtime: when,
        ctime: when,
        blksize: BLOCK_BYTES,
        blocks: Math.ceil(info.size / 512),
      };
    },
    setattr: (node, change) => {
      // The workspace keeps one modification time and sets it itself; it has
      // no operation to set times, so `utime` is reported as unsupported.
      if (change.atime !== undefined || change.mtime !== undefined) fail(ERRNO.ENOSYS);
      const path = pathOf(node);
      if (change.mode !== undefined) {
        unwrap(fs.setMode(path, change.mode & PERMISSIONS));
        node.mode = change.mode;
      }
      if (change.size !== undefined) unwrap(fs.truncate(path, change.size));
    },
    lookup: (parent, name) => {
      if (listing.kind === 'Some' && listing.value.parent === parent) {
        const listed = listing.value.entries.get(name);
        if (listed !== undefined) return makeNode(parent, name, modeOf(listed));
      }
      return makeNode(parent, name, modeOf(unwrap(fs.stat(childPath(parent, name)))));
    },
    mknod: (parent, name, mode) => {
      const path = childPath(parent, name);
      if (isDirectoryMode(mode)) unwrap(fs.makeDirectory(path, mode & PERMISSIONS));
      else if (isFileMode(mode)) unwrap(fs.create(path, mode & PERMISSIONS));
      else fail(ERRNO.EPERM); // links, devices and pipes do not exist in a workspace
      return makeNode(parent, name, mode);
    },
    rename: (node, newParent, newName) => {
      const from = pathOf(node);
      const to = childPath(newParent, newName);
      // POSIX rename replaces the target, and so does `SyncFs.rename`, in one
      // unit: removing the target first would lose it if the move then failed.
      // Emscripten has already checked that the two are of the same kind; an
      // occupied directory fails here.
      let replaced: Option<EmscriptenNode> = { kind: 'None' };
      try {
        replaced = { kind: 'Some', value: emscripten.lookupNode(newParent, newName) };
      } catch (thrown) {
        const errno = errnoOfThrown(thrown);
        if (errno.kind === 'None' || errno.value !== ERRNO.ENOENT) throw thrown;
      }
      unwrap(fs.rename(from, to));
      if (replaced.kind === 'Some') emscripten.destroyNode(replaced.value);
      node.name = newName;
    },
    unlink: (parent, name) => {
      unwrap(fs.remove(childPath(parent, name)));
    },
    rmdir: (parent, name) => {
      unwrap(fs.remove(childPath(parent, name)));
    },
    readdir: (node) => {
      const entries = new Map<string, EntryInfo>();
      for (const info of unwrap(fs.list(pathOf(node)))) entries.set(WorkspacePath.base(info.path), info);
      // Emscripten asks for a node per name right after listing. Creating them
      // from the listing saves one `SyncFs.stat` per directory entry.
      listing = { kind: 'Some', value: { parent: node, entries } };
      try {
        for (const name of entries.keys()) emscripten.lookupNode(node, name);
      } finally {
        listing = { kind: 'None' };
      }
      return ['.', '..', ...entries.keys()];
    },
  };

  const streamOps: StreamOperations = {
    read,
    write,
    llseek: (stream, offset, whence) => {
      let position = offset;
      if (whence === SEEK_CUR) position += stream.position;
      else if (whence === SEEK_END && isFileMode(stream.node.mode)) position += sizeOf(stream.node);
      if (position < 0) fail(ERRNO.EINVAL);
      return position;
    },
    mmap: (stream, length, position) => {
      if (!isFileMode(stream.node.mode)) fail(ERRNO.ENODEV);
      const ptr = heap.allocate(length);
      if (ptr === 0) fail(ERRNO.ENOMEM);
      read(stream, heap.bytes(), ptr, length, position);
      return { ptr, allocated: true };
    },
    msync: (stream, buffer, offset, length) => {
      write(stream, buffer, 0, length, offset);
      return 0;
    },
  };

  return {
    mount: () => {
      const root = fs.stat(WorkspacePath.root);
      if (!root.ok) throw new Error(`cannot mount: the root of the SyncFs is missing (${root.error.kind})`);
      if (root.value.kind !== 'Directory') throw new Error('cannot mount: the root of the SyncFs is not a directory');
      return makeNode(null, '/', modeOf(root.value));
    },
    node_ops: nodeOps,
    stream_ops: streamOps,
  };
}

/** Creates `mountPoint` in the interpreter's own filesystem and mounts `fs` over it. */
export function mountSyncFs(emscripten: EmscriptenFs, mountPoint: string, fs: SyncFs, heap: HeapAccess): void {
  emscripten.mkdirTree(mountPoint);
  emscripten.mount(createSyncFsBackend(emscripten, fs, heap), {}, mountPoint);
}

/**
 * Takes write permission away from every directory and file of the
 * interpreter's own in-memory filesystem, below `/` and outside `skip`.
 *
 * Emscripten keeps such files in JavaScript memory, outside the interpreter's
 * WebAssembly memory and so outside its ceiling, and nothing there is durable.
 * Design 7.2 wants nothing the program writes to land there. Emscripten checks
 * permission bits once the interpreter runs, so after this a write outside the
 * mounts fails with EACCES; Python's `tempfile` then uses the working
 * directory. This is hygiene, like the empty `js` module: the program can give
 * itself the permission back with `os.chmod`.
 *
 * Devices and links are left alone; `skip` names the mount points.
 */
export function sealInMemoryTree(emscripten: EmscriptenFs, skip: readonly string[]): void {
  const seal = (directory: string): void => {
    for (const name of emscripten.readdir(directory)) {
      if (name === '.' || name === '..') continue;
      const path = directory === '/' ? `/${name}` : `${directory}/${name}`;
      if (skip.includes(path)) continue;
      const mode = emscripten.lstat(path).mode;
      if (isDirectoryMode(mode)) seal(path);
      else if (isFileMode(mode)) emscripten.chmod(path, mode & PERMISSIONS & ~0o222);
    }
    emscripten.chmod(directory, emscripten.lstat(directory).mode & PERMISSIONS & ~0o222);
  };
  seal('/');
}
