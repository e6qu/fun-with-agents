// The process runner (section 7): runs programs on the workspace thread, one
// at a time, each under a time limit, a memory ceiling and an output cap (S7).
// JavaScript runs in QuickJS (code mode, section 10); Python runs in a fresh
// Pyodide interpreter (D11). A limit ends the process with a reported end.
// The code indexers are fixed programs of the host that run in the same two
// executors (22.7, D35). WASI tools (D5) are binaries of the host, run by name
// from the shell or as a program of their own.

import { APPLICATION_JSON, Millis, WorkspacePath, describeDenial, describeFsError, describeProtectedChange, jsonPayload, none, programMayWrite, programProtected, programSees, some, utf8Decode, utf8Encode } from '@fwa/core';
import type { EntryInfo, ExecRequest, ExecutionId, FileChange, FsError, HostCallResult, Option, Payload, ProcessEnd, ProgramAccess, Sha256, SyncFs, SyncFsResult, TypecheckTarget } from '@fwa/core';
import { parseJson, string, list } from '@fwa/codec';
import { encodeHostReturn } from '@fwa/codemode';
import { testReportCodec, writeTestReport } from './test-report.ts';
import { PYTHON_INDEXER_PROGRAM, TYPESCRIPT_INDEXER_PROGRAM } from '@fwa/facts/indexers';
import { indexReportCodec } from '@fwa/facts/pure';
import type { FileReading, FileReport } from '@fwa/facts/pure';
import { runPython } from '@fwa/python';
import type { PythonAssets } from '@fwa/python';
import { QuickJs, describePluginRefusal, describeWasiEnd, describeWasiRefusal, prepareWasi, runPlugin, runWasi } from '@fwa/wasm-tools';
import type { HostCallSettlement, StreamAnswer, WasiProgram, WasmModule } from '@fwa/wasm-tools';
import { beneath, rebasePath, subtreeFs } from '@fwa/workspace-core';
import { LimitHit, put, runShell } from '../shell/shell.ts';
import { TEST_HOST_CALLS, testHostCall } from './test-files.ts';
import { TEST_RUNNER_PROGRAM, driveTests } from './test-runner.ts';
import { TYPECHECK_PROGRAM, TYPESCRIPT_LIBRARY_FILE } from './typecheck.ts';
import type { ShellTool, Sink } from '../shell/shell.ts';
import type { WorkspaceFs } from '../fs/workspace-fs.ts';
import { SHARED_LIBRARIES } from './wheels.ts';

export interface ProcessDone {
  readonly end: ProcessEnd;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly value: Option<string>;
  readonly changes: readonly FileChange[];
}

export interface ProcessRunnerOptions {
  readonly fs: WorkspaceFs;
  /** Absent on a host that cannot run WebAssembly in the realm (a component under wasmtime); asking for JavaScript there is an error. */
  readonly quickjs: Option<WasmModule>;
  /** Absent on a host whose manifest has no Python executor; asking for Python there is an error (P7). */
  readonly python: Option<PythonAssets>;
  /** Where installed Python packages live, inside every layer. */
  readonly sitePackages: WorkspacePath;
  /** The directory a Python program sees as `/workspace`. */
  readonly workspaceMount: WorkspacePath;
  /** Removes TypeScript type annotations; a host provides its own (section 10). */
  readonly stripTypes: (code: string) => { readonly ok: true; readonly code: string } | { readonly ok: false; readonly message: string };
  readonly now: () => number;
  readonly after: (delayMs: number, fire: () => void) => () => void;
  /** A program's turn has come and it starts to run; its time limit counts from now. */
  readonly started: (execution: ExecutionId) => void;
  readonly hostCall: (execution: ExecutionId, index: number, tool: string, args: Payload) => void;
  /** The engine stack given to QuickJS programs. */
  readonly stackBytes: number;
  /**
   * Reads the source of the TypeScript compiler, which the TypeScript indexer
   * parses with (22.7). The realm has no network, so its host hands it over.
   * Absent on a host without that indexer; asking for it there is an error (P7).
   */
  readonly typescriptCompiler: Option<() => string>;
  /**
   * The compiler's library files (lib.es2023.d.ts and the rest), by file
   * name, for the type checker (30.3): none for a name the host does not
   * have. Absent on a host that does not check types.
   */
  readonly typescriptLibrary: Option<(fileName: string) => Option<string>>;
  /**
   * The WASI tools of this host, by command name (D5, 7.4): the bytes of each
   * binary, which the host has checked against its pinned hash. A tool is
   * compiled when it is first run.
   */
  readonly wasiTools: ReadonlyMap<string, Uint8Array>;
  /** Where termination can leave files locked, abandon this realm at the WASI wall limit. */
  readonly onWasiTimeout?: (() => never) | undefined;
  /**
   * Reads, without waiting, the requests sent to the realm since it last had
   * a turn, and calls `kill` for each kill among them. Python, the indexers
   * and JavaScript between host calls run synchronously on this thread, so a
   * kill would otherwise be read only once the program had ended (7.1); their
   * interrupt checks call this. Does nothing on a host whose realm cannot read
   * its channel without giving up the thread.
   */
  readonly hearKills: () => void;
}

/** How one run of a WASI tool ended, as the shell and the runner report it. */
type ToolOutcome =
  /** It ended with a status. `message` is what the host adds to its standard error: why it could not run, or how it broke. */
  | { readonly kind: 'Status'; readonly code: number; readonly message: Option<string> }
  /** The module needs more memory to start than the run's ceiling. */
  | { readonly kind: 'OverMemory'; readonly message: string }
  /** It was stopped because nothing more could be taken of what it wrote. */
  | { readonly kind: 'OutputStopped' };

/** The status of a command that was found and could not be run, as in the POSIX shell. */
const CANNOT_RUN = 126;
/** The status of a program that ended by breaking, as after `abort`. */
const BROKE = 134;

interface ToolStreams {
  readonly argv: readonly string[];
  readonly env: readonly (readonly [string, string])[];
  readonly stdin: Uint8Array;
  readonly stdout: (bytes: Uint8Array) => StreamAnswer;
  readonly stderr: (bytes: Uint8Array) => StreamAnswer;
}

interface ToolClock {
  readonly onYield: () => void;
  readonly now: () => number;
  readonly random: () => number;
}

type Wake = { readonly kind: 'Returned' } | { readonly kind: 'Deadline' } | { readonly kind: 'Killed' };

interface Running {
  readonly execution: ExecutionId;
  /** Host calls awaiting an answer: call index to the engine's call id. */
  readonly pending: Map<number, number>;
  /** Results not yet given to the program, by their place in the return order. */
  readonly returned: Map<number, { readonly index: number; readonly result: HostCallResult }>;
  /** The place in the return order the program is given next. Results are given one at a time, in order (T6). */
  nextOrder: number;
  wake: (reason: Wake) => void;
  killed: boolean;
}

class Output {
  private readonly chunks: Uint8Array[] = [];
  private size = 0;
  exceeded = false;
  private readonly cap: number;
  private readonly used: () => number;
  private readonly charge: (bytes: number) => boolean;

  constructor(cap: number, used: () => number, charge: (bytes: number) => boolean) {
    this.cap = cap;
    this.used = used;
    this.charge = charge;
  }

  write(text: string): void {
    const bytes = utf8Encode(text);
    const room = this.cap - this.used();
    if (bytes.length > room) {
      this.exceeded = true;
      if (room > 0) {
        this.chunks.push(bytes.slice(0, room));
        this.size += room;
        this.charge(room);
      }
      return;
    }
    this.chunks.push(bytes);
    this.size += bytes.length;
    this.charge(bytes.length);
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

/** A small deterministic generator, so a replayed run sees the same `Math.random` (section 10). */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function textOf(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${payload.bytes.length} bytes of binary data]`;
}

/** A result's media type says whether the program gets a JSON value or text; nothing is guessed from the bytes. */
function returnedOf(content: Payload): HostCallSettlement {
  if (content.mediaType !== APPLICATION_JSON) return { kind: 'Resolve', text: encodeHostReturn({ kind: 'Text', text: textOf(content) }) };
  const decoded = utf8Decode(content.bytes);
  if (decoded.kind === 'NotUtf8') return { kind: 'Reject', message: `the tool returned ${content.bytes.length} bytes labelled JSON that are not UTF-8 text` };
  return { kind: 'Resolve', text: encodeHostReturn({ kind: 'Json', json: decoded.text }) };
}

function settlementOf(result: HostCallResult): HostCallSettlement {
  switch (result.kind) {
    case 'Returned':
      return returnedOf(result.content);
    case 'Failed':
      return { kind: 'Reject', message: textOf(result.content) };
    case 'Denied':
      // A denial is a typed result the program can handle, not an exception (section 10).
      return { kind: 'Resolve', text: encodeHostReturn({ kind: 'Json', json: JSON.stringify({ kind: 'Denied', reason: describeDenial(result.denial) }) }) };
    case 'OutcomeUnknown':
      return { kind: 'Reject', message: 'outcome unknown: the call was interrupted before its result was recorded; verify the current state' };
  }
}

interface Touched {
  readonly before: { readonly kind: 'Absent' } | { readonly kind: 'File'; readonly hash: Option<Sha256> } | { readonly kind: 'Directory' };
}

function hashOf(info: EntryInfo): Option<Sha256> {
  return info.content.kind === 'FileContent' ? some(info.content.hash) : none;
}

/** Wraps a filesystem view so the paths a program changed can be reported when it ends. */
function tracking(fs: SyncFs): { readonly fs: SyncFs; readonly changes: () => readonly FileChange[] } {
  const touched = new Map<WorkspacePath, Touched>();
  const note = (path: WorkspacePath): void => {
    if (touched.has(path)) return;
    const info = fs.stat(path);
    touched.set(path, {
      before: !info.ok ? { kind: 'Absent' } : info.value.kind === 'Directory' ? { kind: 'Directory' } : { kind: 'File', hash: hashOf(info.value) },
    });
  };
  const noteTree = (directory: WorkspacePath, from: WorkspacePath, to: WorkspacePath): void => {
    const listed = fs.list(directory);
    if (!listed.ok) return;
    for (const entry of listed.value) {
      note(entry.path);
      const moved = rebasePath(entry.path, from, to);
      if (moved.kind === 'Some') note(moved.value);
      if (entry.kind === 'Directory') noteTree(entry.path, from, to);
    }
  };
  const wrapped: SyncFs = {
    stat: fs.stat,
    list: fs.list,
    read: fs.read,
    setMode: fs.setMode,
    commit: fs.commit,
    create: (path, mode) => {
      note(path);
      return fs.create(path, mode);
    },
    write: (path, offset, data) => {
      note(path);
      return fs.write(path, offset, data);
    },
    truncate: (path, size) => {
      note(path);
      return fs.truncate(path, size);
    },
    makeDirectory: (path, mode) => {
      note(path);
      return fs.makeDirectory(path, mode);
    },
    remove: (path) => {
      note(path);
      return fs.remove(path);
    },
    rename: (from, to) => {
      note(from);
      note(to);
      // A directory moves with everything under it: each entry and its new place are noted too,
      // so the run reports the files it moved, as the Move tool does.
      const info = fs.stat(from);
      if (info.ok && info.value.kind === 'Directory') noteTree(from, from, to);
      return fs.rename(from, to);
    },
  };
  const changes = (): readonly FileChange[] => {
    const out: FileChange[] = [];
    for (const [path, { before }] of touched) {
      const after = fs.stat(path);
      if (!after.ok) {
        if (before.kind === 'File' && before.hash.kind === 'Some') out.push({ kind: 'Removed', path, before: before.hash.value });
        else if (before.kind === 'Directory') out.push({ kind: 'DirectoryRemoved', path });
        continue;
      }
      if (after.value.kind === 'Directory') {
        if (before.kind !== 'Directory') out.push({ kind: 'DirectoryAdded', path });
        continue;
      }
      const hash = hashOf(after.value);
      if (hash.kind === 'None') continue;
      if (before.kind === 'File' && before.hash.kind === 'Some') {
        if (before.hash.value !== hash.value) out.push({ kind: 'Modified', path, before: before.hash.value, after: hash.value });
      } else {
        out.push({ kind: 'Added', path, hash: hash.value });
      }
    }
    return out;
  };
  return { fs: wrapped, changes };
}

/** At most this many refused changes are named at the end of a program's error output; the rest are counted. */
const MAX_REFUSAL_NOTES = 10;

/** A guarded view, and what it refused in the read-only zones (18.4, 30.1). */
interface Guarded {
  readonly fs: SyncFs;
  /** Whether the program may open `path` for writing. A refusal in a zone is noted, as a write would be. */
  readonly mayWrite: (path: WorkspacePath) => boolean;
  /** `stderr` with a line for each change refused in a zone appended, so the program's caller reads why. */
  readonly withRefusals: (stderr: Uint8Array) => Uint8Array;
}

/**
 * Wraps a filesystem view so a program sees and changes only what its caller
 * may (O1). A path it may not read does not exist for it; one it may not write
 * is read-only. `alwaysReadable` is where installed packages live.
 *
 * Inside a read-only zone (18.4, 30.1) a file cannot be created, written,
 * truncated, removed, renamed or have its mode changed, whatever `writable`
 * says: the program is told the filesystem is read-only (EROFS), and the run's
 * error output names each path and why. A directory there may still be made,
 * and an empty one removed: neither is a file of the zone. A directory renamed
 * whole is refused when any file it holds, where it is or where it would go, is
 * in a zone. Where a zone lets the agent only add files (`CreateOnly`), a file
 * may be made where none is, and the run that made it may go on writing it;
 * one that was there when the run began is not changed.
 */
function guarded(fs: SyncFs, access: ProgramAccess, alwaysReadable: WorkspacePath): Guarded {
  const sees = (path: WorkspacePath): 'Whole' | 'Ancestor' | 'Nothing' => (WorkspacePath.within(path, alwaysReadable) ? 'Whole' : programSees(access, path));
  const absent = <T>(path: WorkspacePath): SyncFsResult<T> => ({ ok: false, error: { kind: 'NotFound', path } });
  const readOnly = <T>(path: WorkspacePath): SyncFsResult<T> => ({ ok: false, error: { kind: 'ReadOnlyMount', path } });
  const notes: string[] = [];
  let unnoted = 0;
  /** The files this run made where none was: it may go on writing them, as a program writes the file it creates. */
  const made = new Set<WorkspacePath>();
  const isFile = (path: WorkspacePath): boolean => {
    const info = fs.stat(path);
    return info.ok && info.value.kind !== 'Directory';
  };
  /** Whether a change to the file `path` is outside every zone; a refusal is noted once. */
  const outsideZones = (path: WorkspacePath, reach: 'File' | 'NewFile' = made.has(path) ? 'NewFile' : 'File'): boolean => {
    const found = programProtected(access, path, reach);
    if (found.kind === 'None') return true;
    const note = `fwa: refused: ${describeProtectedChange(found.value)}.`;
    if (!notes.includes(note)) {
      if (notes.length < MAX_REFUSAL_NOTES) notes.push(note);
      else unnoted += 1;
    }
    return false;
  };
  const isDirectory = (path: WorkspacePath): boolean => {
    const info = fs.stat(path);
    return info.ok && info.value.kind === 'Directory';
  };
  /** The files beneath a directory, at any depth. */
  const filesBeneath = (directory: WorkspacePath): readonly WorkspacePath[] => {
    const listed = fs.list(directory);
    if (!listed.ok) return [];
    return listed.value.flatMap((entry) => (entry.kind === 'Directory' ? filesBeneath(entry.path) : [entry.path]));
  };
  const writing = <T>(path: WorkspacePath, run: () => SyncFsResult<T>): SyncFsResult<T> => (programMayWrite(access, path) ? run() : readOnly(path));
  /** A change to a file, or to a directory, which no zone holds. */
  const changing = <T>(path: WorkspacePath, run: () => SyncFsResult<T>): SyncFsResult<T> =>
    writing(path, () => (isDirectory(path) || outsideZones(path) ? run() : readOnly(path)));
  /** Where a file is moved to: a new file there, unless one is there already or this run made it. */
  const arriving = (to: WorkspacePath): 'File' | 'NewFile' => (made.has(to) || !isFile(to) ? 'NewFile' : 'File');
  const renaming = (from: WorkspacePath, to: WorkspacePath): ReturnType<SyncFs['rename']> => {
    if (!isDirectory(from)) {
      if (!outsideZones(from)) return readOnly(from);
      if (!outsideZones(to, arriving(to))) return readOnly(to);
      const renamed = fs.rename(from, to);
      if (renamed.ok && made.delete(from)) made.add(to);
      return renamed;
    }
    for (const file of filesBeneath(from)) {
      if (!outsideZones(file)) return readOnly(file);
      const moved = rebasePath(file, from, to);
      if (moved.kind === 'Some' && !outsideZones(moved.value, arriving(moved.value))) return readOnly(moved.value);
    }
    return fs.rename(from, to);
  };
  const creating = (path: WorkspacePath, mode: number): ReturnType<SyncFs['create']> => {
    const fresh = !isFile(path);
    if (!outsideZones(path, fresh || made.has(path) ? 'NewFile' : 'File')) return readOnly(path);
    const created = fs.create(path, mode);
    if (created.ok && fresh) made.add(path);
    return created;
  };
  const view: SyncFs = {
    stat: (path) => (sees(path) === 'Nothing' ? absent(path) : fs.stat(path)),
    list: (path) => {
      const seen = sees(path);
      if (seen === 'Nothing') return absent(path);
      const listed = fs.list(path);
      if (!listed.ok || seen === 'Whole') return listed;
      return { ok: true, value: listed.value.filter((entry) => sees(entry.path) !== 'Nothing') };
    },
    read: (path, offset, length) => (sees(path) === 'Whole' ? fs.read(path, offset, length) : absent(path)),
    create: (path, mode) => writing(path, () => creating(path, mode)),
    write: (path, offset, data) => writing(path, () => (outsideZones(path) ? fs.write(path, offset, data) : readOnly(path))),
    truncate: (path, size) => writing(path, () => (outsideZones(path) ? fs.truncate(path, size) : readOnly(path))),
    makeDirectory: (path, mode) => writing(path, () => fs.makeDirectory(path, mode)),
    remove: (path) =>
      changing(path, () => {
        const removed = fs.remove(path);
        if (removed.ok) made.delete(path);
        return removed;
      }),
    rename: (from, to) => writing(from, () => writing(to, () => renaming(from, to))),
    setMode: (path, mode) => changing(path, () => fs.setMode(path, mode)),
    commit: fs.commit,
  };
  const withRefusals = (stderr: Uint8Array): Uint8Array => {
    if (notes.length === 0) return stderr;
    const more = unnoted === 0 ? '' : `fwa: and ${String(unnoted)} more change(s) to protected paths were refused.\n`;
    const text = utf8Encode(`${notes.join('\n')}\n${more}`);
    const lead = stderr.length > 0 && stderr[stderr.length - 1] !== 10 ? utf8Encode('\n') : new Uint8Array(0);
    const all = new Uint8Array(stderr.length + lead.length + text.length);
    all.set(stderr, 0);
    all.set(lead, stderr.length);
    all.set(text, stderr.length + lead.length);
    return all;
  };
  return { fs: view, mayWrite: (path) => programMayWrite(access, path) && outsideZones(path), withRefusals };
}

const KILLED: ProcessEnd = { kind: 'Killed', detail: 'the run was stopped' };

/** How often, at most, a running program's interrupt check reads the realm's channel for a kill. */
const HEAR_EVERY_MS = 20;

/** A program that runs synchronously and asks for no host calls: all a kill does to it is mark it. */
interface Hearing {
  killed: boolean;
}

const NO_OUTPUT = new Uint8Array(0);

/**
 * A tree with nothing in it that cannot be written to. An indexer's
 * interpreter is given this in place of the workspace: the program is handed
 * the text of each file and needs no file of its own.
 */
function emptyTree(): SyncFs {
  const mtime = Millis.parse(0);
  if (!mtime.ok) throw new Error('zero is not a time');
  const root: EntryInfo = { path: WorkspacePath.root, kind: 'Directory', size: 0, mode: 0o555, mtime: mtime.value, content: { kind: 'NoContent' } };
  const absent = <T>(path: WorkspacePath): SyncFsResult<T> => ({ ok: false, error: { kind: 'NotFound', path } });
  const readOnly = <T>(path: WorkspacePath): SyncFsResult<T> => ({ ok: false, error: { kind: 'ReadOnlyMount', path } });
  return {
    stat: (path) => (path === WorkspacePath.root ? { ok: true, value: root } : absent(path)),
    list: (path) => (path === WorkspacePath.root ? { ok: true, value: [] } : absent(path)),
    read: absent,
    create: readOnly,
    write: readOnly,
    truncate: readOnly,
    makeDirectory: readOnly,
    remove: readOnly,
    rename: readOnly,
    setMode: readOnly,
    commit: () => undefined,
  };
}

/** One file as an indexer is given it: its text, and the hash of the content that text is. */
type IndexerSource = { readonly kind: 'Source'; readonly hash: Sha256; readonly text: string } | Exclude<FileReading, { readonly kind: 'Read' | 'IndexerFailed' }>;

/**
 * A failed stat or read that is an answer for the program: the path is not
 * there (or the program may not see it), is not a file, or the range is wrong.
 * Anything else, such as the run's layer being gone, is the host's fault: it
 * is thrown, and the run ends as a fault of the realm instead of telling the
 * program the file is unreadable. Storage faults throw in the filesystem itself.
 */
function failOnHostFault(error: FsError): void {
  switch (error.kind) {
    case 'NotFound':
    case 'NotAFile':
    case 'NotADirectory':
    case 'InvalidRange':
      return;
    default:
      throw new Error(`the workspace could not serve a program's read: ${describeFsError(error)}`);
  }
}

function sourceFor(fs: SyncFs, path: WorkspacePath): IndexerSource {
  const info = fs.stat(path);
  if (!info.ok) {
    failOnHostFault(info.error);
    return { kind: 'NotReadable' };
  }
  if (info.value.content.kind !== 'FileContent') return { kind: 'NotAFile' };
  const bytes = fs.read(path, 0, info.value.size);
  if (!bytes.ok) {
    failOnHostFault(bytes.error);
    return { kind: 'NotReadable' };
  }
  const decoded = utf8Decode(bytes.value);
  return decoded.kind === 'Text' ? { kind: 'Source', hash: info.value.content.hash, text: decoded.text } : { kind: 'NotText' };
}

export class ProcessRunner {
  private readonly options: ProcessRunnerOptions;
  /** One process runs at a time per workspace (section 7); the rest wait their turn here. */
  private queue: Promise<void> = Promise.resolve();
  private running: Running | undefined = undefined;
  /** Indexer runs that a running program asked for. They take their turn inside that program's turn, one at a time. */
  private nested: Promise<void> = Promise.resolve();
  /** Runs asked for whose turn has not come. Only these can be killed before they start. */
  private readonly waiting = new Set<string>();
  private readonly killedBeforeStart = new Set<string>();
  /** Python programs and indexers that are running, by execution: an indexer a program asked for runs inside that program's turn. */
  private readonly hearing = new Map<string, Hearing>();
  /** WASI tools compiled so far, by memory ceiling and name: the ceiling is part of the compiled module. */
  private readonly preparedTools = new Map<string, WasiProgram>();

  private retired = false;

  /** A rejected turn must never release the next program onto a dirty layer. */
  retire(): void {
    this.retired = true;
  }

  private afterTurn(run: Promise<unknown>): Promise<void> {
    return run.then(() => undefined, () => this.retire());
  }

  private checkLive(): void {
    if (this.retired) throw new Error('the workspace realm has ended');
  }

  constructor(options: ProcessRunnerOptions) {
    this.options = options;
  }

  run(request: ExecRequest, prelude: string): Promise<ProcessDone> {
    const program = request.program;
    const execution = request.execution;
    this.waiting.add(execution);
    // However the run ends, a kill kept for it goes with it.
    const forget = (): void => {
      this.waiting.delete(execution);
      this.killedBeforeStart.delete(execution);
    };
    if (program.kind === 'Index' && program.within.kind === 'Some' && this.running?.execution === program.within.value) {
      // The running program waits for this answer, so a place behind it in the queue would never come (22.7).
      const inside = this.nested.then(() => this.start(request, prelude)).finally(forget);
      this.nested = this.afterTurn(inside);
      return inside;
    }
    return this.inTurn(() => this.start(request, prelude)).finally(forget);
  }

  /**
   * Does `work` in a turn of its own among the programs, so that none runs
   * while it does: a wheel being unpacked into a layer, which a program would
   * otherwise see half written (S10).
   */
  inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => this.nested).then(() => {
      this.checkLive();
      return work();
    });
    this.queue = this.afterTurn(result);
    return result;
  }

  hostReturn(execution: ExecutionId, index: number, order: number, result: HostCallResult): void {
    const running = this.running;
    if (running === undefined || running.execution !== execution) return; // the run is gone; nothing waits for this
    // A result delivered twice is the same result: the first one stands.
    if (order < running.nextOrder || running.returned.has(order)) return;
    running.returned.set(order, { index, result });
    running.wake({ kind: 'Returned' });
  }

  kill(execution: ExecutionId): void {
    const running = this.running;
    const heard = this.hearing.get(execution);
    if (running !== undefined && running.execution === execution) {
      running.killed = true;
      running.wake({ kind: 'Killed' });
    } else if (heard !== undefined) {
      heard.killed = true;
    } else if (this.waiting.has(execution)) {
      this.killedBeforeStart.add(execution);
    }
    // Otherwise nothing is kept: the run has ended, or was never asked for. A program that runs synchronously
    // hears a kill through `hearKills`, from its interrupt check; where the host has no way to read the channel
    // then, it is read once the program has ended, and the program is left to its time limit (7.1).
  }

  /**
   * Whether `run` has been killed, reading the channel first for a kill sent
   * since the last look, at most once every `HEAR_EVERY_MS`: an interrupt
   * check runs far more often than that.
   */
  private killedCheck(run: Hearing): () => boolean {
    let heardAt = Number.NEGATIVE_INFINITY;
    return () => {
      if (!run.killed) {
        const now = this.options.now();
        if (now - heardAt >= HEAR_EVERY_MS) {
          heardAt = now;
          this.options.hearKills();
        }
      }
      return run.killed;
    };
  }

  /** Runs `work` as a program a kill can mark while it runs, though it is not `running`: Python and the indexers. */
  private async heard<T>(execution: ExecutionId, work: (killed: () => boolean) => Promise<T> | T): Promise<T> {
    const run: Hearing = { killed: false };
    this.hearing.set(execution, run);
    try {
      return await work(this.killedCheck(run));
    } finally {
      if (this.hearing.get(execution) === run) this.hearing.delete(execution);
    }
  }

  private async start(request: ExecRequest, prelude: string): Promise<ProcessDone> {
    this.checkLive();
    this.waiting.delete(request.execution);
    if (this.killedBeforeStart.delete(request.execution)) {
      return { end: KILLED, stdout: new Uint8Array(0), stderr: new Uint8Array(0), value: none, changes: [] };
    }
    this.options.started(request.execution);
    const program = request.program;
    switch (program.kind) {
      case 'JavaScript':
        return this.runJavaScript(request, program.code, prelude);
      case 'Python':
        return this.heard(request.execution, (killed) => this.runPythonProgram(request, program.code, killed));
      case 'Shell':
        return this.runShellProgram(request, program.command);
      case 'Index':
        return this.heard(request.execution, (killed) => (program.language === 'TypeScript' ? this.indexTypeScript(request, program.files, killed) : this.indexPython(request, program.files, killed)));
      case 'Plugin':
        return this.runPluginCall(request, program.module, program.tool, program.input);
      case 'Wasi':
        return this.runWasiProgram(request, program.tool, program.args, program.stdin);
      case 'Tests':
        return this.runTests(request, program.root, program.files);
      case 'Typecheck':
        return this.runTypecheck(request, program.target, program.maxFiles, program.maxDiagnostics);
    }
  }

  /**
   * The TypeScript type check (30.3): the compiler is loaded into a fresh
   * engine, then the checker, which reads each file it needs through a
   * synchronous host call: `read` and `entries` for the workspace, with the
   * caller's path rules, and `library` for the compiler's own declaration
   * files. It writes nothing. Its answer is handed back unparsed, as the
   * program's value: the agent side parses it.
   */
  private runTypecheck(request: ExecRequest, target: TypecheckTarget, maxFiles: number, maxDiagnostics: number): ProcessDone {
    const { options } = this;
    const limits = request.limits;
    const deadline = options.now() + limits.wallMs;
    // What the compiler logs, if anything: a check reports through its answer, not its output.
    let logged = '';
    const done = (end: ProcessEnd, value: Option<string>): ProcessDone => ({ end, stdout: NO_OUTPUT, stderr: utf8Encode(logged.slice(0, limits.outputBytes)), value, changes: [] });
    if (options.typescriptCompiler.kind === 'None' || options.typescriptLibrary.kind === 'None') return done({ kind: 'Killed', detail: 'this host has no TypeScript compiler to check types with' }, none);
    if (options.quickjs.kind === 'None') return done({ kind: 'Killed', detail: 'this host has no JavaScript executor' }, none);
    const library = options.typescriptLibrary.value;
    const fs = this.indexerView(request);
    const running: Running = { execution: request.execution, pending: new Map(), returned: new Map(), nextOrder: 0, wake: () => undefined, killed: false };
    this.running = running;
    // A kill is heard while the compiler runs, read from the channel by the interrupt check (7.1).
    const killed = this.killedCheck(running);
    // Module resolution looks in several places for each import: a generous bound on host calls, past the bound on files.
    const maxCalls = maxFiles * 50 + 1_000;
    let calls = 0;
    const answer = (value: unknown): { readonly kind: 'Returned'; readonly json: string } => ({ kind: 'Returned', json: JSON.stringify(value) });
    const engine = QuickJs.instantiate(
      options.quickjs.value,
      { memoryBytes: limits.memoryBytes, stackBytes: options.stackBytes },
      {
        shouldInterrupt: () => (killed() || options.now() > deadline ? 'Interrupt' : 'Continue'),
        callSync: (name, argsJson) => {
          const args = parseJson(list(string), argsJson);
          const asked = args.ok ? args.value[0] : undefined;
          if (asked === undefined) return { kind: 'Threw', message: `${name} takes one string` };
          calls += 1;
          if (calls > maxCalls) return { kind: 'Threw', message: 'the check looked for more files than it may' };
          if (name === 'library') {
            const found = TYPESCRIPT_LIBRARY_FILE.test(asked) ? library(asked) : none;
            return answer(found.kind === 'Some' ? { kind: 'Text', text: found.value } : { kind: 'Unreadable' });
          }
          const path = WorkspacePath.parse(asked);
          // A relative or malformed name is no file of the workspace.
          if (!path.ok) return answer({ kind: 'Unreadable' });
          if (name === 'read') {
            const source = sourceFor(fs, path.value);
            return answer(source.kind === 'Source' ? { kind: 'Text', text: source.text } : { kind: 'Unreadable' });
          }
          if (name === 'entries') {
            const listed = fs.list(path.value);
            if (!listed.ok) {
              failOnHostFault(listed.error);
              return answer({ kind: 'Missing' });
            }
            const named = (kind: EntryInfo['kind']): string[] => listed.value.filter((entry) => entry.kind === kind).map((entry) => entry.path.slice(entry.path.lastIndexOf('/') + 1));
            return answer({ kind: 'Directory', files: named('File'), directories: named('Directory') });
          }
          return { kind: 'Threw', message: `the type checker has no host call "${name}"` };
        },
        callAsync: () => undefined,
        log: (_level, text) => {
          if (logged.length < limits.outputBytes) logged += `${text}\n`;
        },
        nowMs: () => request.seed.time + calls,
        random: seededRandom(request.seed.random),
      },
    );
    const aborted = (kind: 'Interrupted' | 'OutOfMemory' | 'StackOverflow'): ProcessDone => {
      if (kind === 'OutOfMemory') return done({ kind: 'LimitExceeded', limit: 'Memory' }, none);
      if (kind === 'StackOverflow') return done({ kind: 'Killed', detail: 'the type checker overflowed its stack' }, none);
      if (running.killed) return done(KILLED, none);
      return done({ kind: 'LimitExceeded', limit: 'Time' }, none);
    };
    try {
      const compiler = engine.evalScript(`${options.typescriptCompiler.value()}\n;void 0;`, 'typescript.js');
      if (compiler.kind === 'Interrupted' || compiler.kind === 'OutOfMemory' || compiler.kind === 'StackOverflow') return aborted(compiler.kind);
      if (compiler.kind !== 'Returned') return done({ kind: 'Killed', detail: 'the TypeScript compiler did not load in the sandbox' }, none);
      const loaded = engine.evalScript(TYPECHECK_PROGRAM, 'typecheck.js');
      if (loaded.kind === 'Interrupted' || loaded.kind === 'OutOfMemory' || loaded.kind === 'StackOverflow') return aborted(loaded.kind);
      if (loaded.kind !== 'Returned') return done({ kind: 'Killed', detail: 'the type checker did not start' }, none);
      const started = engine.startAsyncMain(
        `return __fwaTypecheck(${JSON.stringify(target)}, ${JSON.stringify(request.cwd)}, ${String(maxFiles)}, ${String(maxDiagnostics)});`,
        'check.js',
      );
      if (started.kind === 'Threw') return done({ kind: 'Killed', detail: `the type checker did not start: ${started.error.message}` }, none);
      if (started.kind !== 'Started') return aborted(started.kind);
      const jobs = engine.runJobs();
      if (jobs.kind === 'Threw') return done({ kind: 'Killed', detail: `the type checker failed: ${jobs.error.name}: ${jobs.error.message}` }, none);
      if (jobs.kind !== 'Idle') return aborted(jobs.kind);
      const state = engine.mainState();
      switch (state.kind) {
        case 'Fulfilled':
          return state.value.kind === 'Json' ? done({ kind: 'Exited', code: 0 }, some(state.value.json)) : done({ kind: 'Killed', detail: 'the type checker returned nothing' }, none);
        case 'Rejected':
          return done({ kind: 'Killed', detail: `the type checker failed: ${state.error.name}: ${state.error.message}` }, none);
        case 'Pending':
          return done({ kind: 'Killed', detail: 'the type checker did not finish' }, none);
        case 'Interrupted':
        case 'OutOfMemory':
        case 'StackOverflow':
          return aborted(state.kind);
      }
    } finally {
      engine.dispose();
      this.running = undefined;
    }
  }

  /**
   * Test files in the JavaScript engine (18.3 step 5, V11): the compiler is
   * loaded into a fresh engine, then the test runner, which reads the modules
   * it needs and the files a test opens through synchronous host calls, with
   * the caller's path rules, and writes where they let it, as a program does.
   * Its clock is virtual: when nothing can run, it moves to the next timer.
   * It ends with code 0 when every test passed, and returns its report.
   */
  private async runTests(request: ExecRequest, root: WorkspacePath, files: readonly WorkspacePath[]): Promise<ProcessDone> {
    const { options } = this;
    const limits = request.limits;
    const deadline = options.now() + limits.wallMs;
    let used = 0;
    const charge = (bytes: number): boolean => {
      used += bytes;
      return true;
    };
    const stdout = new Output(limits.outputBytes, () => used, charge);
    const stderr = new Output(limits.outputBytes, () => used, charge);
    const guard = guarded(options.fs.view(request.layer), request.access, options.sitePackages);
    const view = tracking(guard.fs);
    const done = (end: ProcessEnd, value: Option<string>): ProcessDone => {
      options.fs.commit();
      return {
        end: end.kind === 'Exited' && (stdout.exceeded || stderr.exceeded) ? { kind: 'LimitExceeded', limit: 'Output' } : end,
        stdout: stdout.bytes(),
        stderr: guard.withRefusals(stderr.bytes()),
        value,
        changes: view.changes(),
      };
    };
    if (options.typescriptCompiler.kind === 'None') return done({ kind: 'Killed', detail: 'this host has no TypeScript compiler to run tests with' }, none);
    if (options.quickjs.kind === 'None') return done({ kind: 'Killed', detail: 'this host has no JavaScript executor' }, none);
    const quickjs = options.quickjs.value;
    const running: Running = { execution: request.execution, pending: new Map(), returned: new Map(), nextOrder: 0, wake: () => undefined, killed: false };
    this.running = running;
    // A kill is heard while the tests run, read from the channel by the interrupt check (7.1).
    const killed = this.killedCheck(running);
    let calls = 0;
    // The run's clock: the seed, moved on by each host call and by each timer the runner waits for.
    let clock = 0;
    const engine = QuickJs.instantiate(
      quickjs,
      { memoryBytes: limits.memoryBytes, stackBytes: options.stackBytes },
      {
        shouldInterrupt: () => (killed() || stdout.exceeded || stderr.exceeded || options.now() > deadline ? 'Interrupt' : 'Continue'),
        callSync: (name, argsJson) => {
          if (!TEST_HOST_CALLS.includes(name)) return { kind: 'Threw', message: `the test runner has no host call "${name}"` };
          const args = parseJson(list(string), argsJson);
          if (!args.ok) return { kind: 'Threw', message: `${name} takes a list of strings` };
          calls += 1;
          if (calls > limits.hostCalls * 50) return { kind: 'Threw', message: 'the tests made more file calls than this run may' };
          return testHostCall(view.fs, name, args.value);
        },
        callAsync: () => undefined,
        log: (level, text) => (level === 'warn' || level === 'error' ? stderr : stdout).write(`${text}\n`),
        // Time inside a run is the seed plus a counter, as for any program (section 10), plus the virtual clock.
        nowMs: () => request.seed.time + calls + clock,
        random: seededRandom(request.seed.random),
      },
    );
    const aborted = (kind: 'Interrupted' | 'OutOfMemory' | 'StackOverflow'): ProcessDone => {
      if (kind === 'OutOfMemory') return done({ kind: 'LimitExceeded', limit: 'Memory' }, none);
      if (kind === 'StackOverflow') {
        stderr.write('InternalError: stack overflow\n');
        return done({ kind: 'Exited', code: 1 }, none);
      }
      if (running.killed) return done(KILLED, none);
      if (stdout.exceeded || stderr.exceeded) return done({ kind: 'LimitExceeded', limit: 'Output' }, none);
      return done({ kind: 'LimitExceeded', limit: 'Time' }, none);
    };
    try {
      const compiler = engine.evalScript(`${options.typescriptCompiler.value()}\n;void 0;`, 'typescript.js');
      if (compiler.kind === 'Interrupted' || compiler.kind === 'OutOfMemory' || compiler.kind === 'StackOverflow') return aborted(compiler.kind);
      if (compiler.kind !== 'Returned') return done({ kind: 'Killed', detail: 'the TypeScript compiler did not load in the sandbox' }, none);
      const loaded = engine.evalScript(TEST_RUNNER_PROGRAM, 'test-runner.js');
      if (loaded.kind === 'Interrupted' || loaded.kind === 'OutOfMemory' || loaded.kind === 'StackOverflow') return aborted(loaded.kind);
      if (loaded.kind !== 'Returned') return done({ kind: 'Killed', detail: 'the test runner did not start' }, none);
      const started = engine.startAsyncMain(`return await __fwaRunTests(${JSON.stringify(root)}, ${JSON.stringify(files)});`, 'tests.js');
      if (started.kind === 'Threw') return done({ kind: 'Killed', detail: `the test runner did not start: ${started.error.message}` }, none);
      if (started.kind !== 'Started') return aborted(started.kind);
      // The runner makes no asynchronous host call: it runs until it has answered, moving its clock to its timers on the way.
      const driven = driveTests(engine, (ms) => {
        clock += ms;
      });
      if (driven.kind === 'Aborted') return aborted(driven.reason);
      if (driven.kind === 'Threw') {
        stderr.write(`${driven.message}\n`);
        return done({ kind: 'Exited', code: 1 }, none);
      }
      const state = engine.mainState();
      switch (state.kind) {
        case 'Fulfilled': {
          const report = state.value.kind === 'Json' ? parseJson(testReportCodec, state.value.json) : undefined;
          if (report === undefined || !report.ok) return done({ kind: 'Killed', detail: 'the test runner returned no report' }, none);
          const failed = writeTestReport(report.value, stdout);
          return done({ kind: 'Exited', code: failed ? 1 : 0 }, some(state.value.kind === 'Json' ? state.value.json : ''));
        }
        case 'Rejected':
          stderr.write(`${state.error.name}: ${state.error.message}\n${state.error.stack}`);
          return done({ kind: 'Exited', code: 1 }, none);
        case 'Pending':
          stderr.write('Error: the test runner waits on something it cannot fail\n');
          return done({ kind: 'Exited', code: 1 }, none);
        case 'Interrupted':
        case 'OutOfMemory':
        case 'StackOverflow':
          return aborted(state.kind);
      }
    } finally {
      engine.dispose();
      this.running = undefined;
    }
  }

  /**
   * Runs one WASI tool to its end on this thread (D5). The tool sees the
   * filesystem it is given and nothing else of the host. The host can
   * abandon the realm at a yield or by an external hard kill (7.1). The clock
   * and the random numbers come from the run's seed, so a replay sees the same.
   */
  private runTool(request: ExecRequest, binary: Uint8Array, run: ToolStreams, guard: Guarded, fs: SyncFs, clock: ToolClock): ToolOutcome {
    const name = run.argv[0] ?? '';
    const key = `${request.limits.memoryBytes}:${name}`;
    let program = this.preparedTools.get(key);
    if (program === undefined) {
      const prepared = prepareWasi(binary, request.limits.memoryBytes);
      if (!prepared.ok) {
        const message = `${name}: ${describeWasiRefusal(prepared.error)}`;
        return prepared.error.kind === 'MemoryOverLimit' ? { kind: 'OverMemory', message } : { kind: 'Status', code: CANNOT_RUN, message: some(message) };
      }
      program = prepared.value;
      this.preparedTools.set(key, program);
    }
    const end = runWasi(program, {
      args: run.argv,
      env: run.env,
      stdin: run.stdin,
      stdout: run.stdout,
      stderr: run.stderr,
      fs,
      writable: guard.mayWrite,
      onYield: clock.onYield,
      now: clock.now,
      random: clock.random,
    });
    switch (end.kind) {
      case 'Exited':
        return { kind: 'Status', code: end.code, message: none };
      case 'OutputStopped':
        return { kind: 'OutputStopped' };
      case 'Trapped':
      case 'BadPointer':
        return { kind: 'Status', code: BROKE, message: some(`${name}: ${describeWasiEnd(end)}`) };
    }
  }

  /** The clock and random numbers of one run: the seed plus a counter, as for JavaScript (section 10). */
  private seeded(request: ExecRequest): ToolClock {
    let ticks = 0;
    // One deadline for the shell, including all its tools. Polling must
    // never advance the seeded guest clock or affect its random stream.
    const { now, onWasiTimeout } = this.options;
    const deadline = now() + request.limits.wallMs;
    const onYield = () => {
      if (onWasiTimeout && now() >= deadline) onWasiTimeout();
    };
    return { now: () => request.seed.time + ticks++, random: seededRandom(request.seed.random), onYield };
  }

  /** A WASI tool run on its own, without the shell: the same tool, the same view of the files, the same limits. */
  private runWasiProgram(request: ExecRequest, tool: string, args: readonly string[], stdin: string): ProcessDone {
    const { options } = this;
    const binary = options.wasiTools.get(tool);
    if (binary === undefined) {
      const known = [...options.wasiTools.keys()].sort();
      const message = `${tool}: no such tool. ${known.length === 0 ? 'This host has no tools.' : `The tools are: ${known.join(', ')}.`}\n`;
      return { end: { kind: 'Exited', code: 127 }, stdout: NO_OUTPUT, stderr: utf8Encode(message), value: none, changes: [] };
    }
    const guard = guarded(options.fs.view(request.layer), request.access, options.sitePackages);
    const view = tracking(guard.fs);
    // One cap for both streams, as for every program. What passes it is dropped, and the tool is stopped at once.
    const cap = request.limits.outputBytes;
    let used = 0;
    let exceeded = false;
    const collect =
      (chunks: Uint8Array[]) =>
      (bytes: Uint8Array): StreamAnswer => {
        const room = cap - used;
        const taken = bytes.length > room ? bytes.slice(0, Math.max(0, room)) : bytes;
        if (taken.length > 0) chunks.push(taken);
        used += taken.length;
        if (bytes.length <= room) return 'More';
        exceeded = true;
        return 'Stop';
      };
    const joined = (chunks: readonly Uint8Array[]): Uint8Array => {
      const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.length;
      }
      return all;
    };
    const out: Uint8Array[] = [];
    const err: Uint8Array[] = [];
    const outcome = this.runTool(
      request,
      binary,
      { argv: [tool, ...args], env: [['PWD', request.cwd]], stdin: utf8Encode(stdin), stdout: collect(out), stderr: collect(err) },
      guard,
      view.fs,
      this.seeded(request),
    );
    options.fs.commit();
    const done = (end: ProcessEnd): ProcessDone => ({
      end: exceeded ? { kind: 'LimitExceeded', limit: 'Output' } : end,
      stdout: joined(out),
      stderr: guard.withRefusals(joined(err)),
      value: none,
      changes: view.changes(),
    });
    switch (outcome.kind) {
      case 'Status':
        if (outcome.message.kind === 'Some') collect(err)(utf8Encode(`${outcome.message.value}\n`));
        return done({ kind: 'Exited', code: outcome.code });
      case 'OverMemory':
        collect(err)(utf8Encode(`${outcome.message}\n`));
        return done({ kind: 'LimitExceeded', limit: 'Memory' });
      case 'OutputStopped':
        return done({ kind: 'LimitExceeded', limit: 'Output' });
    }
  }

  /** The WASI tools as commands of the shell (7.4): each runs on the shell's own view of the files. */
  private shellTools(request: ExecRequest, guard: Guarded, fs: SyncFs): ReadonlyMap<string, ShellTool> {
    const clock = this.seeded(request);
    const tools = new Map<string, ShellTool>();
    for (const [name, binary] of this.options.wasiTools) {
      tools.set(name, (run) => {
        // A pipe that is full or a file that cannot be written says so by throwing, which must not
        // pass through the module's frames: the tool is stopped, and the throw goes on from here.
        const thrown: { cause: Option<unknown> } = { cause: none };
        const into =
          (sink: Sink) =>
          (bytes: Uint8Array): StreamAnswer => {
            if (thrown.cause.kind === 'Some') return 'Stop';
            try {
              sink.write(bytes);
            } catch (cause) {
              thrown.cause = some(cause);
              return 'Stop';
            }
            return run.outputFull() ? 'Stop' : 'More';
          };
        const outcome = this.runTool(request, binary, { argv: run.argv, env: run.env, stdin: run.stdin, stdout: into(run.out), stderr: into(run.err) }, guard, fs, clock);
        if (thrown.cause.kind === 'Some') throw thrown.cause.value;
        switch (outcome.kind) {
          case 'Status':
            if (outcome.message.kind === 'Some') put(run.err, `${outcome.message.value}\n`);
            return outcome.code;
          case 'OverMemory':
            put(run.err, `${outcome.message}\n`);
            throw new LimitHit('Memory');
          case 'OutputStopped':
            throw new LimitHit('Output');
        }
      });
    }
    return tools;
  }

  /**
   * One call of a wasm tool plugin (A5, D21). The plugin reads through the
   * paths its caller passed as readable and writes nothing. It cannot be
   * interrupted from here: its time limit is the host's hard kill (7.1).
   */
  private async runPluginCall(request: ExecRequest, modulePath: WorkspacePath, tool: string, input: string): Promise<ProcessDone> {
    const empty = new Uint8Array(0);
    const fs = this.options.fs.view(request.layer);
    const failed = (message: string): ProcessDone => ({ end: { kind: 'Exited', code: 1 }, stdout: empty, stderr: utf8Encode(message), value: none, changes: [] });
    const whole = (path: WorkspacePath): SyncFsResult<Uint8Array> => {
      if (programSees(request.access, path) !== 'Whole') return { ok: false, error: { kind: 'NotFound', path } };
      const info = fs.stat(path);
      if (!info.ok) {
        failOnHostFault(info.error);
        return info;
      }
      if (info.value.kind !== 'File') return { ok: false, error: { kind: 'NotAFile', path } };
      const data = fs.read(path, 0, info.value.size);
      if (!data.ok) failOnHostFault(data.error);
      return data;
    };
    const binary = whole(modulePath);
    if (!binary.ok) return failed(`the plugin module ${modulePath} could not be read: ${binary.error.kind}`);
    const run = await runPlugin(binary.value, tool, input, { memoryBytes: request.limits.memoryBytes, outputBytes: request.limits.outputBytes }, {
      size: (text) => {
        const path = WorkspacePath.parse(text);
        if (!path.ok) return { ok: false, error: 'BadPath' };
        if (programSees(request.access, path.value) !== 'Whole') return { ok: false, error: 'Unreadable' };
        const info = fs.stat(path.value);
        if (!info.ok) failOnHostFault(info.error);
        return info.ok && info.value.kind === 'File' ? { ok: true, value: info.value.size } : { ok: false, error: 'Unreadable' };
      },
      read: (text, offset, length) => {
        const path = WorkspacePath.parse(text);
        if (!path.ok) return { ok: false, error: 'BadPath' };
        if (programSees(request.access, path.value) !== 'Whole') return { ok: false, error: 'Unreadable' };
        const data = fs.read(path.value, offset, length);
        if (!data.ok) failOnHostFault(data.error);
        return data.ok ? { ok: true, value: data.value } : { ok: false, error: 'Unreadable' };
      },
    });
    switch (run.kind) {
      case 'Returned':
        return { end: { kind: 'Exited', code: 0 }, stdout: empty, stderr: empty, value: some(run.output), changes: [] };
      case 'Refused':
        if (run.refusal.kind === 'MemoryOverLimit') return { end: { kind: 'LimitExceeded', limit: 'Memory' }, stdout: empty, stderr: utf8Encode(describePluginRefusal(run.refusal)), value: none, changes: [] };
        return failed(describePluginRefusal(run.refusal));
      case 'Failed':
        return failed(run.detail);
      case 'OutputOverLimit':
        return { end: { kind: 'LimitExceeded', limit: 'Output' }, stdout: empty, stderr: empty, value: none, changes: [] };
    }
  }

  /**
   * The shell (T8) runs to its end on this thread: its commands are
   * synchronous, so a kill cannot reach it while it runs. Its own time limit,
   * checked as its built-in commands work, is what ends a long run of those; a
   * WASI tool it runs is ended only by the host's hard kill (7.1).
   */
  private runShellProgram(request: ExecRequest, command: string): ProcessDone {
    const { options } = this;
    const guard = guarded(options.fs.view(request.layer), request.access, options.sitePackages);
    const view = tracking(guard.fs);
    const run = runShell({
      fs: view.fs,
      cwd: request.cwd,
      command,
      limits: { wallMs: request.limits.wallMs, memoryBytes: request.limits.memoryBytes, outputBytes: request.limits.outputBytes },
      now: options.now,
      tools: this.shellTools(request, guard, view.fs),
    });
    options.fs.commit();
    return { end: run.end, stdout: run.stdout, stderr: guard.withRefusals(run.stderr), value: none, changes: view.changes() };
  }

  /** An indexer reads what its caller may read and writes nothing (O1). */
  private indexerView(request: ExecRequest): SyncFs {
    return guarded(this.options.fs.view(request.layer), { readable: request.access.readable, writable: [], protected: [] }, this.options.sitePackages).fs;
  }

  /**
   * The TypeScript indexer (22.7): the compiler is loaded into a fresh engine,
   * then the indexer program, which is called once for each file. The engine
   * has no host calls; the files are read here and handed in as text.
   */
  private indexTypeScript(request: ExecRequest, files: readonly WorkspacePath[], killed: () => boolean): ProcessDone {
    const { options } = this;
    const ended = (end: ProcessEnd, value: Option<string>): ProcessDone => ({ end, stdout: NO_OUTPUT, stderr: NO_OUTPUT, value, changes: [] });
    if (options.typescriptCompiler.kind === 'None') return ended({ kind: 'Killed', detail: 'this host has no TypeScript indexer' }, none);
    if (options.quickjs.kind === 'None') return ended({ kind: 'Killed', detail: 'this host has no JavaScript executor' }, none);
    const fs = this.indexerView(request);
    const deadline = options.now() + request.limits.wallMs;
    const engine = QuickJs.instantiate(
      options.quickjs.value,
      { memoryBytes: request.limits.memoryBytes, stackBytes: options.stackBytes },
      {
        shouldInterrupt: () => (killed() || options.now() > deadline ? 'Interrupt' : 'Continue'),
        callSync: () => ({ kind: 'Threw', message: 'the indexer has no host calls' }),
        callAsync: () => undefined,
        log: () => undefined,
        nowMs: () => request.seed.time,
        random: () => 0,
      },
    );
    const stopped = (kind: 'Interrupted' | 'OutOfMemory'): ProcessDone =>
      kind === 'Interrupted' && killed() ? ended(KILLED, none) : ended({ kind: 'LimitExceeded', limit: kind === 'OutOfMemory' ? 'Memory' : 'Time' }, none);
    try {
      const compiler = engine.evalScript(`${options.typescriptCompiler.value()}\n;void 0;`, 'typescript.js');
      if (compiler.kind === 'Interrupted' || compiler.kind === 'OutOfMemory') return stopped(compiler.kind);
      if (compiler.kind !== 'Returned') return ended({ kind: 'Killed', detail: 'the TypeScript compiler did not load in the sandbox' }, none);
      const loaded = engine.evalScript(TYPESCRIPT_INDEXER_PROGRAM, 'indexer.js');
      if (loaded.kind === 'Interrupted' || loaded.kind === 'OutOfMemory') return stopped(loaded.kind);
      const version = loaded.kind === 'Returned' && loaded.value.kind === 'Json' ? parseJson(string, loaded.value.json) : undefined;
      if (version === undefined || !version.ok) return ended({ kind: 'Killed', detail: 'the TypeScript indexer did not start' }, none);

      const reports: FileReport[] = [];
      for (const path of files) {
        const source = sourceFor(fs, path);
        if (source.kind !== 'Source') {
          reports.push({ path, reading: source });
          continue;
        }
        const outcome = engine.evalScript(`__fwaIndex(${JSON.stringify(path)},${JSON.stringify(source.text)})`, 'file.js');
        switch (outcome.kind) {
          case 'Interrupted':
          case 'OutOfMemory':
            return stopped(outcome.kind);
          case 'Returned':
            reports.push({
              path,
              reading: outcome.value.kind === 'Json' ? { kind: 'Read', hash: source.hash, output: outcome.value.json } : { kind: 'IndexerFailed', detail: 'the indexer returned nothing' },
            });
            break;
          case 'Threw':
            reports.push({ path, reading: { kind: 'IndexerFailed', detail: `${outcome.error.name}: ${outcome.error.message}` } });
            break;
          case 'StackOverflow':
            // The engine's stack is spent; nothing more can be asked of it.
            return ended({ kind: 'Killed', detail: `the indexer ran out of stack on ${path}` }, none);
        }
      }
      return ended({ kind: 'Exited', code: 0 }, some(indexReportCodec.encode({ version: version.value, files: reports })));
    } finally {
      engine.dispose();
    }
  }

  /**
   * The Python indexer (22.7): the indexer program runs in a fresh interpreter
   * and asks for one file after another through its host call, handing back
   * what it found in the one before. The files are read here.
   */
  private async indexPython(request: ExecRequest, files: readonly WorkspacePath[], killed: () => boolean): Promise<ProcessDone> {
    const { options } = this;
    const ended = (end: ProcessEnd, stderr: Uint8Array, value: Option<string>): ProcessDone => ({ end, stdout: NO_OUTPUT, stderr, value, changes: [] });
    if (options.python.kind === 'None') return ended({ kind: 'Killed', detail: 'this host has no Python executor' }, NO_OUTPUT, none);
    const fs = this.indexerView(request);
    const reports: FileReport[] = [];
    let version: Option<string> = none;
    /** The file the program is reading now: its answer is the next thing it says. */
    let reading: Option<{ readonly path: WorkspacePath; readonly hash: Sha256 }> = none;
    let next = 0;
    const hostCall = (message: string): string => {
      if (version.kind === 'None') version = some(message);
      else if (reading.kind === 'Some') reports.push({ path: reading.value.path, reading: { kind: 'Read', hash: reading.value.hash, output: message } });
      reading = none;
      for (;;) {
        const path = files[next];
        if (path === undefined) return '';
        next += 1;
        const source = sourceFor(fs, path);
        if (source.kind === 'Source') {
          reading = some({ path, hash: source.hash });
          return JSON.stringify({ path, text: source.text });
        }
        reports.push({ path, reading: source });
      }
    };
    const run = await runPython({
      assets: options.python.value,
      workspace: emptyTree(),
      sitePackages: emptyTree(),
      sharedLibraries: none,
      code: PYTHON_INDEXER_PROGRAM,
      cwd: WorkspacePath.root,
      limits: { wallMs: request.limits.wallMs, memoryBytes: request.limits.memoryBytes, outputBytes: request.limits.outputBytes },
      nowMs: options.now,
      hostCall: some(hostCall),
      stopRequested: killed,
    });
    if (run.end.kind === 'LimitExceeded') return ended(run.end, run.stderr, none);
    if (run.end.kind === 'Stopped') return ended(KILLED, run.stderr, none);
    if (run.end.kind === 'Crashed') return ended({ kind: 'Killed', detail: `the interpreter failed: ${run.end.detail}` }, run.stderr, none);
    if (run.end.code !== 0) return ended(run.end, run.stderr, none);
    if (version.kind === 'None' || reports.length !== files.length) {
      return ended({ kind: 'Killed', detail: 'the Python indexer ended before it had read every file' }, run.stderr, none);
    }
    return ended(run.end, run.stderr, some(indexReportCodec.encode({ version: version.value, files: reports })));
  }

  private async runJavaScript(request: ExecRequest, source: string, prelude: string): Promise<ProcessDone> {
    const { options } = this;
    if (options.quickjs.kind === 'None') return { end: { kind: 'Killed', detail: 'this host has no JavaScript executor' }, stdout: NO_OUTPUT, stderr: NO_OUTPUT, value: none, changes: [] };
    const quickjs = options.quickjs.value;
    const limits = request.limits;
    const deadline = options.now() + limits.wallMs;
    let used = 0;
    const charge = (bytes: number): boolean => {
      used += bytes;
      return true;
    };
    const stdout = new Output(limits.outputBytes, () => used, charge);
    const stderr = new Output(limits.outputBytes, () => used, charge);
    const done = (end: ProcessEnd, value: Option<string>): ProcessDone => ({
      // Output past the cap was dropped: the run is reported as cut short, however it ended itself (S7).
      end: end.kind === 'Exited' && (stdout.exceeded || stderr.exceeded) ? { kind: 'LimitExceeded', limit: 'Output' } : end,
      stdout: stdout.bytes(),
      stderr: stderr.bytes(),
      value,
      changes: [],
    });

    const stripped = options.stripTypes(source);
    if (!stripped.ok) {
      stderr.write(`SyntaxError: ${stripped.message}\n`);
      return done({ kind: 'Exited', code: 1 }, none);
    }

    const running: Running = { execution: request.execution, pending: new Map(), returned: new Map(), nextOrder: 0, wake: () => undefined, killed: false };
    this.running = running;
    const killed = this.killedCheck(running);
    let nextIndex = 0;
    let ticks = 0;
    const random = seededRandom(request.seed.random);

    const engine = QuickJs.instantiate(
      quickjs,
      { memoryBytes: limits.memoryBytes, stackBytes: options.stackBytes },
      {
        shouldInterrupt: () => (killed() || stdout.exceeded || stderr.exceeded || options.now() > deadline ? 'Interrupt' : 'Continue'),
        callSync: () => ({ kind: 'Threw', message: 'synchronous host calls are not available' }),
        callAsync: (callId, name, argsJson) => {
          const index = nextIndex++;
          running.pending.set(index, callId);
          options.hostCall(request.execution, index, name, jsonPayload(argsJson));
        },
        log: (level, text) => (level === 'warn' || level === 'error' ? stderr : stdout).write(`${text}\n`),
        // Time inside a run is the seed plus a counter: a replay sees the same clock (section 10).
        nowMs: () => request.seed.time + ticks++,
        random,
      },
    );

    const aborted = (kind: 'Interrupted' | 'OutOfMemory' | 'StackOverflow'): ProcessDone => {
      if (kind === 'OutOfMemory') return done({ kind: 'LimitExceeded', limit: 'Memory' }, none);
      if (kind === 'StackOverflow') {
        stderr.write('InternalError: stack overflow\n');
        return done({ kind: 'Exited', code: 1 }, none);
      }
      if (running.killed) return done(KILLED, none);
      if (stdout.exceeded || stderr.exceeded) return done({ kind: 'LimitExceeded', limit: 'Output' }, none);
      return done({ kind: 'LimitExceeded', limit: 'Time' }, none);
    };

    try {
      const prepared = engine.evalScript(prelude, 'tools.js');
      if (prepared.kind !== 'Returned') {
        if (prepared.kind === 'Threw') throw new Error(`the tools prelude failed: ${prepared.error.message}`);
        return aborted(prepared.kind);
      }
      const started = engine.startAsyncMain(stripped.code, 'program.js');
      if (started.kind === 'Threw') {
        stderr.write(`${started.error.name}: ${started.error.message}\n${started.error.stack}`);
        return done({ kind: 'Exited', code: 1 }, none);
      }
      if (started.kind !== 'Started') return aborted(started.kind);

      for (;;) {
        const jobs = engine.runJobs();
        if (jobs.kind === 'Threw') {
          stderr.write(`${jobs.error.name}: ${jobs.error.message}\n${jobs.error.stack}`);
          return done({ kind: 'Exited', code: 1 }, none);
        }
        if (jobs.kind !== 'Idle') return aborted(jobs.kind);
        const state = engine.mainState();
        switch (state.kind) {
          case 'Fulfilled':
            return done({ kind: 'Exited', code: 0 }, state.value.kind === 'Json' ? some(state.value.json) : none);
          case 'Rejected':
            stderr.write(`${state.error.name}: ${state.error.message}\n${state.error.stack}`);
            return done({ kind: 'Exited', code: 1 }, none);
          case 'Interrupted':
          case 'OutOfMemory':
          case 'StackOverflow':
            return aborted(state.kind);
          case 'Pending':
            break;
        }
        const next = running.returned.get(running.nextOrder);
        if (next === undefined) {
          if (running.pending.size === 0) {
            // Nothing is in flight and nothing can wake the program: it awaits a promise that never settles.
            stderr.write('Error: the program is waiting on a promise that can never settle\n');
            return done({ kind: 'Exited', code: 1 }, none);
          }
          const reason = await new Promise<Wake>((resolve) => {
            const cancel = options.after(Math.max(0, deadline - options.now()), () => resolve({ kind: 'Deadline' }));
            running.wake = (why) => {
              cancel();
              resolve(why);
            };
          });
          running.wake = () => undefined;
          if (reason.kind === 'Killed') return done(KILLED, none);
          if (reason.kind === 'Deadline') return done({ kind: 'LimitExceeded', limit: 'Time' }, none);
          continue;
        }
        // One result, then the program runs until it is idle again: the order of results is the only
        // thing a replay has to reproduce, and it does, whatever order they arrive here in.
        const callId = running.pending.get(next.index);
        if (callId === undefined) {
          stderr.write(`Error: a result arrived for call ${next.index}, which this run never made; the replay diverged from the recorded run\n`);
          return done({ kind: 'Exited', code: 1 }, none);
        }
        running.returned.delete(running.nextOrder);
        running.nextOrder += 1;
        running.pending.delete(next.index);
        const settled = engine.settle(callId, settlementOf(next.result));
        if (settled.kind === 'OutOfMemory') return done({ kind: 'LimitExceeded', limit: 'Memory' }, none);
      }
    } finally {
      engine.dispose();
      this.running = undefined;
    }
  }

  private async runPythonProgram(request: ExecRequest, code: string, killed: () => boolean): Promise<ProcessDone> {
    const { options } = this;
    const empty = new Uint8Array(0);
    if (options.python.kind === 'None') {
      return { end: { kind: 'Killed', detail: 'this host has no Python executor' }, stdout: empty, stderr: empty, value: none, changes: [] };
    }
    // A program sees only the mount as `/workspace`; a working directory elsewhere is one it cannot be in.
    const cwd = beneath(options.workspaceMount, request.cwd);
    if (cwd.kind === 'None') {
      return { end: { kind: 'Killed', detail: `the working directory ${request.cwd} is outside ${options.workspaceMount}, which a Python program sees as /workspace` }, stdout: empty, stderr: empty, value: none, changes: [] };
    }
    const guard = guarded(options.fs.view(request.layer), request.access, options.sitePackages);
    const view = tracking(guard.fs);
    const sitePackages = subtreeFs(view.fs, options.sitePackages);
    // Shown to the interpreter only once a shared library is installed: a mount needs its directory to exist.
    const libraries = sitePackages.stat(SHARED_LIBRARIES);
    const run = await runPython({
      assets: options.python.value,
      workspace: subtreeFs(view.fs, options.workspaceMount),
      sitePackages,
      sharedLibraries: libraries.ok && libraries.value.kind === 'Directory' ? some(subtreeFs(sitePackages, SHARED_LIBRARIES)) : none,
      code,
      cwd: cwd.value,
      limits: { wallMs: request.limits.wallMs, memoryBytes: request.limits.memoryBytes, outputBytes: request.limits.outputBytes },
      nowMs: options.now,
      hostCall: none,
      stopRequested: killed,
    });
    options.fs.commit();
    const end = ((): ProcessEnd => {
      switch (run.end.kind) {
        case 'Crashed':
          return { kind: 'Killed', detail: `the interpreter failed: ${run.end.detail}` };
        case 'Stopped':
          return KILLED;
        case 'Exited':
          return { kind: 'Exited', code: run.end.code };
        case 'LimitExceeded':
          return { kind: 'LimitExceeded', limit: run.end.limit };
      }
    })();
    return { end, stdout: run.stdout, stderr: guard.withRefusals(run.stderr), value: none, changes: view.changes() };
  }
}
