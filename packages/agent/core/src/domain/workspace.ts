// Domain types for the workspace realm's filesystem (design section 6). These
// are the requests the agent side sends over the untrusted channel and the
// replies it parses back. The logic lives in workspace-core and workspace-host.

import type { Count, EventSeq, ExecutionId, LayerId, Millis, Sha256, WorkspacePath } from '../base/brand.ts';
import type { Payload } from '../base/payload.ts';
import type { NonEmptyArray, Option, Result } from '../base/result.ts';
import type { ProtectedChange, ProtectedZone } from '../control/protected-zones.ts';
import type { FilePatch } from './patch.ts';

export type EntryKind = 'File' | 'Directory';

export interface EntryInfo {
  readonly path: WorkspacePath;
  readonly kind: EntryKind;
  /** Bytes for a file, zero for a directory. */
  readonly size: number;
  readonly mode: number;
  readonly mtime: Millis;
  /** Hash of the file's content; directories have none. */
  readonly content: { readonly kind: 'FileContent'; readonly hash: Sha256 } | { readonly kind: 'NoContent' };
}

/** Metadata of both regular-file sides, observed in one workspace transaction. */
export interface WorkspaceFileVersion {
  readonly hash: Sha256;
  readonly size: number;
  readonly mode: number;
}

export interface WorkspaceFileDelta {
  readonly path: WorkspacePath;
  readonly before: Option<WorkspaceFileVersion>;
  readonly after: Option<WorkspaceFileVersion>;
}

export type ReadRange =
  | { readonly kind: 'Whole' }
  | { readonly kind: 'Lines'; readonly from: number; readonly count: number }
  | { readonly kind: 'Bytes'; readonly offset: number; readonly length: number };

/** Internal transfers can skip the file-wide line count of a partial
 * Bytes read. Keep Slice out of recorded agent tool operations. */
export type WorkspaceReadRange = ReadRange
  | { readonly kind: 'Slice'; readonly offset: number; readonly length: number };

export type WriteMode = 'Create' | 'Overwrite' | 'CreateOrOverwrite';

export type EditOccurrence = 'ExactlyOne' | 'All';

/**
 * What the agent last saw of a file it is about to change (PJ5, 30.3). The
 * core decides it from the agent's log; the workspace compares it with the
 * file in the same transaction as the write, so nothing can change the file
 * between the check and the write.
 */
export type WriteGuard =
  /** A write the system makes for itself (a handoff plan, offloaded output): no rule applies. */
  | { readonly kind: 'Unguarded' }
  /** The agent has not read the file in its layer: if the file exists, the write is refused. */
  | { readonly kind: 'Unread' }
  /** The agent read the file, or last wrote it itself, with this content: any other content is refused. */
  | { readonly kind: 'ReadAs'; readonly hash: Sha256 };

/** The guard for one path a patch changes. A path of the patch with no guard here is taken as unread. */
export interface PathGuard {
  readonly path: WorkspacePath;
  readonly guard: WriteGuard;
}

export interface GrepLimits {
  readonly maxMatches: Count;
  readonly maxLineLength: Count;
}

/**
 * How a chain's older snapshots are compacted (`project.retention`, 6.3).
 * Every field is required; `keepRecent` is at least 1.
 */
export interface Retention {
  /** The newest snapshots, kept as they are. */
  readonly keepRecent: number;
  /** Older snapshots are thinned to at most one in each stretch of this length. */
  readonly olderEveryMs: number;
  /** While the snapshots of the chain hold more bytes than this, the oldest are merged. */
  readonly maxBytes: number;
}

/** What became of a snapshot's layer (6.3). */
export type SnapshotState =
  /** It is there to go back to; `bytes` is what its chunks hold beyond its ancestors'. */
  | { readonly kind: 'Held'; readonly bytes: number }
  /** Merged into the layer above it by retention (`project.retention`). */
  | { readonly kind: 'Compacted' }
  /** Merged by the cap on a chain's depth (`filesystem.maxLayerDepth`). */
  | { readonly kind: 'Merged' }
  /** Not in the workspace, and not merged: dropped by a rewind, or never there. */
  | { readonly kind: 'Gone' };

export const IMPORT_PIECE_BYTES = 256 * 1024;

/**
 * Filesystem requests. Every one names the layer it works on. Those that
 * move an agent between layers carry an idempotency `key`: asked again under
 * the same key, the workspace answers as it did the first time and does
 * nothing more (O4), so a request whose answer was lost can simply be repeated.
 */
export type FsRequest =
  /** An ordered piece of a file on a private import draft. The key
   * identifies the snapshot or fork that opened the draft. */
  | {
      readonly kind: 'ImportPiece';
      readonly key: string;
      readonly layer: LayerId;
      readonly path: WorkspacePath;
      readonly offset: number;
      readonly size: number;
      readonly hash: Sha256;
      readonly executable: boolean;
      readonly content: Payload;
    }
  | { readonly kind: 'Read'; readonly layer: LayerId; readonly path: WorkspacePath; readonly range: WorkspaceReadRange }
  /**
   * `protected`: the read-only zones of the agent that asks (18.4, 30.1). A
   * file where a zone lets the agent only add files is written only when none
   * is there; policy cannot see whether one is, the workspace can.
   */
  | {
      readonly kind: 'Write';
      readonly layer: LayerId;
      readonly path: WorkspacePath;
      readonly content: Payload;
      // Import sets executable status along with the bytes. Tool writes
      // retain the existing file mode.
      readonly mode: WriteMode | 'ImportRegular' | 'ImportExecutable';
      readonly protected: readonly ProtectedZone[];
      readonly guard: WriteGuard;
    }
  | {
      readonly kind: 'Edit';
      readonly layer: LayerId;
      readonly path: WorkspacePath;
      readonly find: string;
      readonly replace: string;
      readonly occurrence: EditOccurrence;
      readonly guard: WriteGuard;
    }
  /** A multi-file patch (PJ4): every file of it is changed, or none is. */
  | { readonly kind: 'Patch'; readonly layer: LayerId; readonly files: NonEmptyArray<FilePatch>; readonly guards: readonly PathGuard[] }
  | { readonly kind: 'List'; readonly layer: LayerId; readonly path: WorkspacePath; readonly depth: Count }
  | { readonly kind: 'Glob'; readonly layer: LayerId; readonly base: WorkspacePath; readonly pattern: string }
  | {
      readonly kind: 'Grep';
      readonly layer: LayerId;
      readonly base: WorkspacePath;
      readonly pattern: string;
      readonly caseSensitive: boolean;
      readonly glob: { readonly kind: 'AllFiles' } | { readonly kind: 'Matching'; readonly pattern: string };
      readonly limits: GrepLimits;
    }
  | { readonly kind: 'Stat'; readonly layer: LayerId; readonly path: WorkspacePath }
  | { readonly kind: 'MakeDirectory'; readonly layer: LayerId; readonly path: WorkspacePath }
  /**
   * `protected`: the read-only zones of the agent that asks (18.4, 30.1). A
   * directory removed or moved whole is refused when any file it holds, where
   * it is or where it would go, is in one. Policy cannot see what a directory
   * holds; the workspace can.
   */
  | { readonly kind: 'Remove'; readonly layer: LayerId; readonly path: WorkspacePath; readonly recursive: boolean; readonly protected: readonly ProtectedZone[] }
  | { readonly kind: 'Move'; readonly layer: LayerId; readonly from: WorkspacePath; readonly to: WorkspacePath; readonly protected: readonly ProtectedZone[] }
  /** Seals `layer` and opens a new writable layer on top of it. */
  | { readonly kind: 'Snapshot'; readonly layer: LayerId; readonly label: string; readonly key: string }
  /**
   * A snapshot as a turn opens (30.4): `Snapshot`, then, in a transaction of
   * its own under `<key>:compact`, merges away the chain's older snapshots
   * that `retention` no longer keeps (6.3). Answered as `Snapshot` is.
   */
  | { readonly kind: 'SnapshotRetained'; readonly layer: LayerId; readonly label: string; readonly key: string; readonly retention: Retention }
  /** What became of each of these snapshots' layers, and what each holds. Changes nothing. */
  | { readonly kind: 'DescribeSnapshots'; readonly layers: readonly LayerId[] }
  /** Drops `layer` and every layer above `to`, then opens a new writable layer on `to`. */
  | { readonly kind: 'Rewind'; readonly layer: LayerId; readonly to: LayerId; readonly key: string }
  /** A shared turn rewind. Apply requires an empty successor of `before`.
   * Recover may only return a committed answer for the same key. */
  | { readonly kind: 'RewindShared'; readonly layer: LayerId; readonly to: LayerId; readonly key: string;
      readonly before: LayerId; readonly mode: 'Apply' | 'Recover' }
  /** Opens a new writable layer on the sealed layer `base`. */
  | { readonly kind: 'Fork'; readonly base: LayerId; readonly label: string; readonly key: string }
  /** Both file versions for a guarded export, including sizes and modes. */
  | { readonly kind: 'DiffFiles'; readonly layer: LayerId; readonly against: LayerId }
  /** Changes in `layer` relative to its ancestor `against`. */
  | { readonly kind: 'Diff'; readonly layer: LayerId; readonly against: LayerId }
  /** Applies the changes of sealed layer `child` (relative to its fork point) to `into`. */
  | { readonly kind: 'Merge'; readonly child: LayerId; readonly into: LayerId }
  | { readonly kind: 'Seal'; readonly layer: LayerId };

export interface GrepMatch {
  readonly path: WorkspacePath;
  readonly line: number;
  readonly text: string;
}

/** A file's content as a call showed it to the agent, or as the agent's own write left it (PJ5). */
export interface FileSeen {
  readonly path: WorkspacePath;
  readonly hash: Sha256;
}

export type FileChange =
  | { readonly kind: 'Added'; readonly path: WorkspacePath; readonly hash: Sha256 }
  | { readonly kind: 'Modified'; readonly path: WorkspacePath; readonly before: Sha256; readonly after: Sha256 }
  | { readonly kind: 'Removed'; readonly path: WorkspacePath; readonly before: Sha256 }
  | { readonly kind: 'DirectoryAdded'; readonly path: WorkspacePath }
  | { readonly kind: 'DirectoryRemoved'; readonly path: WorkspacePath };

export type FsError =
  | { readonly kind: 'NotFound'; readonly path: WorkspacePath }
  | { readonly kind: 'NotAFile'; readonly path: WorkspacePath }
  | { readonly kind: 'NotADirectory'; readonly path: WorkspacePath }
  | { readonly kind: 'AlreadyExists'; readonly path: WorkspacePath }
  | { readonly kind: 'DirectoryNotEmpty'; readonly path: WorkspacePath }
  | { readonly kind: 'LayerNotFound'; readonly layer: LayerId }
  | { readonly kind: 'LayerSealed'; readonly layer: LayerId }
  | { readonly kind: 'LayerNotSealed'; readonly layer: LayerId }
  | { readonly kind: 'LayerHasChildren'; readonly layer: LayerId }
  | { readonly kind: 'NotAnAncestor'; readonly layer: LayerId; readonly of: LayerId }
  | { readonly kind: 'TooLarge'; readonly path: WorkspacePath; readonly size: number; readonly limit: number }
  | { readonly kind: 'NotText'; readonly path: WorkspacePath }
  | { readonly kind: 'EditNoMatch'; readonly path: WorkspacePath }
  | { readonly kind: 'EditAmbiguous'; readonly path: WorkspacePath; readonly matches: number }
  | { readonly kind: 'InvalidPattern'; readonly pattern: string; readonly detail: string }
  | { readonly kind: 'RewindRefused'; readonly detail: string }
  | { readonly kind: 'InvalidRange'; readonly detail: string }
  | { readonly kind: 'MergeConflict'; readonly paths: NonEmptyArray<WorkspacePath> }
  | { readonly kind: 'ReadOnlyMount'; readonly path: WorkspacePath }
  /** A file in a read-only zone (18.4, 30.1) would be removed or moved. */
  | ({ readonly kind: 'ProtectedPath' } & ProtectedChange)
  /** PJ5: the file exists and the agent has not read it in its layer. */
  | { readonly kind: 'NotReadBeforeWrite'; readonly path: WorkspacePath }
  /** PJ5: the file is no longer what the agent read, or last wrote. */
  | { readonly kind: 'ChangedSinceRead'; readonly path: WorkspacePath; readonly read: Sha256; readonly current: Sha256 }
  /** A hunk of a patch did not apply; nothing of the patch was applied (PJ4). `hunk` is 1-based. */
  | { readonly kind: 'PatchFailed'; readonly path: WorkspacePath; readonly hunk: number; readonly detail: string };

export type FsReply =
  | {
      readonly kind: 'ReadDone';
      readonly info: EntryInfo;
      readonly content: Payload;
      /** A partial Slice carries no line count. */
      readonly coverage: { readonly kind: 'Whole' } | { readonly kind: 'PartialBytes' } | { readonly kind: 'Partial'; readonly totalLines: number };
    }
  | { readonly kind: 'ImportProgress'; readonly received: number }
  | { readonly kind: 'Written'; readonly change: FileChange }
  | { readonly kind: 'Edited'; readonly change: FileChange; readonly replacements: number }
  | { readonly kind: 'Patched'; readonly changes: readonly FileChange[] }
  | { readonly kind: 'Listed'; readonly entries: readonly EntryInfo[] }
  | { readonly kind: 'Globbed'; readonly paths: readonly WorkspacePath[] }
  | {
      readonly kind: 'Grepped';
      readonly matches: readonly GrepMatch[];
      readonly completeness: 'Complete' | 'Truncated';
    }
  | { readonly kind: 'Statted'; readonly info: EntryInfo }
  | { readonly kind: 'DirectoryMade'; readonly change: FileChange }
  | { readonly kind: 'Removed'; readonly changes: readonly FileChange[] }
  | { readonly kind: 'Moved'; readonly changes: readonly FileChange[] }
  | { readonly kind: 'Snapshotted'; readonly sealed: LayerId; readonly opened: LayerId }
  | { readonly kind: 'Rewound'; readonly opened: LayerId; readonly dropped: readonly LayerId[] }
  | { readonly kind: 'Forked'; readonly opened: LayerId }
  | { readonly kind: 'FileVersions'; readonly files: readonly WorkspaceFileDelta[] }
  | { readonly kind: 'Diffed'; readonly changes: readonly FileChange[] }
  | { readonly kind: 'Merged'; readonly changes: readonly FileChange[] }
  | { readonly kind: 'Sealed'; readonly layer: LayerId }
  | { readonly kind: 'SnapshotsDescribed'; readonly snapshots: readonly { readonly layer: LayerId; readonly state: SnapshotState }[] }
  | { readonly kind: 'FsFailed'; readonly error: FsError };

/** The languages a code indexer reads (22.7). Each is parsed by its own parser, inside the sandbox (D35). */
export type IndexedLanguage = 'TypeScript' | 'Python';

export type Program =
  | { readonly kind: 'JavaScript'; readonly code: string }
  | { readonly kind: 'Python'; readonly code: string }
  | { readonly kind: 'Shell'; readonly command: string }
  /**
   * A code indexer (22.7, D35): a fixed program of the host, not text from a
   * model. It reads `files` and returns what it found in them. `within` names
   * the running program that asked for it, if one did: that program waits for
   * the answer, so the indexer takes its turn inside that program's turn.
   */
  | { readonly kind: 'Index'; readonly language: IndexedLanguage; readonly files: readonly WorkspacePath[]; readonly within: Option<ExecutionId> }
  /**
   * One call of a wasm tool plugin (A5, D21): `module` is the plugin's binary
   * in the workspace, `input` the call's arguments as JSON text. Only the
   * plugin tools start one, after the plugin's declared needs have been checked.
   */
  | { readonly kind: 'Plugin'; readonly module: WorkspacePath; readonly tool: string; readonly input: string }
  /**
   * Test files written for `node:test`, run in the JavaScript engine by a
   * fixed program of the host (18.3 step 5, V11). `root` is the checkout whose
   * `packages/<component>/<name>/src` an `@fwa/<name>` import is read from. The program
   * reads; it writes nothing.
   */
  | { readonly kind: 'Tests'; readonly root: WorkspacePath; readonly files: readonly WorkspacePath[] }
  /**
   * The TypeScript compiler's type check, run in the JavaScript engine by a
   * fixed program of the host (30.3). It reads the files of `target`, what
   * they import, and the compiler's library files, which the host supplies; it
   * writes nothing. It gives up past `maxFiles` source files, and reports at
   * most `maxDiagnostics` diagnostics with the number there were.
   */
  | { readonly kind: 'Typecheck'; readonly target: TypecheckTarget; readonly maxFiles: Count; readonly maxDiagnostics: Count }
  /**
   * One run of a WASI tool (D5, 7.4): `tool` names a binary of the host, never
   * a file in the workspace. `args` are its arguments after its name, and
   * `stdin` is what it reads as standard input. The shell runs the same tools
   * by name; this is the same run without a command line to parse.
   */
  | { readonly kind: 'Wasi'; readonly tool: string; readonly args: readonly string[]; readonly stdin: string };

/** What a type check covers: the named files and what they import, or the project a tsconfig file describes. */
export type TypecheckTarget = { readonly kind: 'Files'; readonly files: NonEmptyArray<WorkspacePath> } | { readonly kind: 'Project'; readonly tsconfig: WorkspacePath };

export interface ProcessLimits {
  readonly wallMs: Count;
  readonly memoryBytes: Count;
  readonly outputBytes: Count;
  readonly hostCalls: Count;
}

export type ProcessLimitName = 'Time' | 'Memory' | 'Output' | 'HostCalls';

export type ProcessEnd =
  | { readonly kind: 'Exited'; readonly code: number }
  | { readonly kind: 'LimitExceeded'; readonly limit: ProcessLimitName }
  | { readonly kind: 'Killed'; readonly detail: string };

export interface ProcessOutput {
  readonly stdout: Payload;
  readonly stderr: Payload;
  /** The value the program returned, for code mode; absent for programs that return none. */
  readonly value: { readonly kind: 'Returned'; readonly json: Payload } | { readonly kind: 'NoValue' };
}

export interface ExecRequest {
  readonly execution: ExecutionId;
  readonly layer: LayerId;
  readonly cwd: WorkspacePath;
  readonly program: Program;
  readonly limits: ProcessLimits;
  /** Seed for `Date` and `Math.random` inside the run, so a replay sees the same values. */
  readonly seed: { readonly time: Millis; readonly random: number };
  /** The paths the program may see and change: its caller's own path rules, enforced on every file operation it makes (O1). */
  readonly access: ProgramAccess;
}

/**
 * Path prefixes a program may read and may write. A path under no prefix does
 * not exist for it, or cannot be changed. Inside `protected`, nothing can be
 * changed either, whatever `writable` says (18.4, 30.1).
 */
export interface ProgramAccess {
  readonly readable: readonly WorkspacePath[];
  readonly writable: readonly WorkspacePath[];
  readonly protected: readonly ProtectedZone[];
}

/**
 * The synchronous view of one layer that executors use on the workspace thread
 * (D4): QuickJS host functions, Pyodide's filesystem backend and WASI calls
 * all go through it. Offsets and lengths are in bytes.
 */
export interface SyncFs {
  readonly stat: (path: WorkspacePath) => SyncFsResult<EntryInfo>;
  /** Direct children of a directory, in path order. */
  readonly list: (path: WorkspacePath) => SyncFsResult<readonly EntryInfo[]>;
  /** Reads up to `length` bytes at `offset`; shorter at end of file. */
  readonly read: (path: WorkspacePath, offset: number, length: number) => SyncFsResult<Uint8Array>;
  /** Creates an empty file. Fails with `AlreadyExists` if the path is taken. */
  readonly create: (path: WorkspacePath, mode: number) => SyncFsResult<EntryInfo>;
  /** Writes `data` at `offset`, extending the file with zeros if needed. Returns the new size. */
  readonly write: (path: WorkspacePath, offset: number, data: Uint8Array) => SyncFsResult<number>;
  readonly truncate: (path: WorkspacePath, size: number) => SyncFsResult<number>;
  readonly makeDirectory: (path: WorkspacePath, mode: number) => SyncFsResult<EntryInfo>;
  /** Removes a file or an empty directory. */
  readonly remove: (path: WorkspacePath) => SyncFsResult<true>;
  /**
   * Moves a file or directory, replacing a file or an empty directory of the
   * same kind at `to` in the same step: if it fails, both are as they were.
   */
  readonly rename: (from: WorkspacePath, to: WorkspacePath) => SyncFsResult<true>;
  readonly setMode: (path: WorkspacePath, mode: number) => SyncFsResult<true>;
  /** Makes everything written so far durable. */
  readonly commit: () => void;
}

export type SyncFsResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: FsError };

/** Where a wheel is unpacked: `site-packages`, or the directory for shared libraries (S10). */
export type WheelTarget = 'SitePackages' | 'DynamicLibraries';

/** Where an installed Python package came from (S10). */
export type PackageSource =
  /** The interpreter's lock file, from `pythonWheels.baseUrl`. */
  | { readonly kind: 'Lock'; readonly url: string }
  /** The package index of `pythonWheels.index`. */
  | { readonly kind: 'Index'; readonly url: string }
  /**
   * A checkout in the workspace, installed as editable: `paths` are what it
   * put on `sys.path`, `wrote` the version file it wrote into the checkout.
   */
  | { readonly kind: 'Editable'; readonly directory: WorkspacePath; readonly paths: readonly string[]; readonly wrote: Option<WorkspacePath> };

/** The calling agent's rules for the files an editable install reads and writes (S10). */
export interface PackageFileAccess {
  /** Whether the agent may read the file; the error says why not. */
  readonly read: (path: WorkspacePath) => Result<true, string>;
  /** Whether the agent may write the file; the error says why not. */
  readonly write: (path: WorkspacePath) => Result<true, string>;
  /** The agent's read-only zones, which the workspace enforces as it writes. */
  readonly protected: readonly ProtectedZone[];
}

/** What the workspace answers when asked to unpack a wheel into a layer (S10). */
export type WheelUnpackReply =
  | { readonly kind: 'Installed'; readonly files: number; readonly bytes: number }
  | { readonly kind: 'AlreadyInstalled' }
  /** Nothing of the wheel is left behind. */
  | { readonly kind: 'InstallFailed'; readonly detail: string };

/**
 * A move of the main agent's workspace that the user asked for and the
 * session's shell carried out while the agent was at rest (30.1, 30.4). In
 * each, `before` is the layer the agent had been writing, sealed as the move
 * began, and `sealed` is the layer the agent's new writable `layer` stands on.
 */
export type WorkspaceMove =
  /** A host directory was copied in: `sealed` holds what was imported, the base that `fwa diff` and `fwa export` compare against. */
  | {
      readonly kind: 'Imported';
      readonly id: string;
      /** The host directory, as the user named it. */
      readonly source: string;
      /** The hash of the sorted list of each file's path and content hash. */
      readonly digest: Sha256;
      readonly files: number;
      readonly bytes: number;
      readonly before: LayerId;
      readonly sealed: LayerId;
      readonly layer: LayerId;
    }
  /** An attempted rewind kept the files and history, but the original layer was sealed. */
  | {
      readonly kind: 'RewindAbandoned';
      readonly id: string;
      readonly turn: number;
      readonly detail: string;
      readonly before: LayerId;
      readonly sealed: LayerId;
      readonly layer: LayerId;
    }
  /** An import that a crash, conflict or read failure cut short. */
  | {
      readonly kind: 'ImportAbandoned';
      readonly id: string;
      readonly source: string;
      readonly detail: string;
      readonly before: LayerId;
      readonly sealed: LayerId;
      readonly layer: LayerId;
    }
  /**
   * The session went back to the start of an earlier turn: its files are as
   * they were then, and the events from `fromSeq` (the input that opened
   * that turn) up to this one are no longer part of the conversation.
   */
  | {
      readonly kind: 'Rewound';
      readonly id: string;
      readonly turn: number;
      readonly fromSeq: EventSeq;
      readonly before: LayerId;
      readonly sealed: LayerId;
      readonly layer: LayerId;
    };
