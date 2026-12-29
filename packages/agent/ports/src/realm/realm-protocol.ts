// The one message channel between the agent and the workspace realm (section
// 5). Everything the realm says is untrusted input and is parsed with these
// codecs before anything looks at it (19.2).

import type { EntryInfo, EffectId, ExecRequest, ExecutionId, Option, FileChange, FsReply, FsRequest, HostCallResult, LayerId, Payload, ProcessEnd, Sha256, WheelTarget, WheelUnpackReply, WorkspacePath } from '@fwa/core';
import { gitReplyCodec, gitRequestCodec } from '@fwa/git';
import type { GitReply, GitRequest } from '@fwa/git';
import { npmReplyCodec, npmRequestCodec } from '@fwa/npm/protocol';
import type { NpmReply, NpmRequest } from '@fwa/npm/protocol';
import { fields, integer, list, oneOf, optional, payload, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

/** One read-only mount that is to be replaced (design 16). */
export interface MountPlan {
  readonly path: WorkspacePath;
  /** Directories that hold no file. A file's own directories need not be named. */
  readonly directories: readonly WorkspacePath[];
}

/**
 * A run of one file's bytes, starting at `offset`. A file larger than one
 * request may carry comes as several, in order; `end` says whether this is
 * the last of them. A piece that is not the last holds whole chunks.
 */
export interface MountPiece {
  readonly path: WorkspacePath;
  readonly offset: number;
  readonly content: Payload;
  readonly end: 'More' | 'Last';
}

// A native edit packs only changed blocks into a normal staged file.
// Offsets are destinations in the original file, in strictly increasing
// order. Only the block ending at the new size may be short.
export const ENVIRONMENT_BLOCK_BYTES = 256 * 1024;
export interface EnvironmentRanges {
  readonly path: WorkspacePath;
  readonly size: number;
  readonly offsets: readonly number[];
}

// Copy from the pre-command tree. The host resolves the source from
// visible checkout bytes, never from a path supplied by the program.
export interface EnvironmentCopy {
  readonly path: WorkspacePath;
  readonly from: WorkspacePath;
  readonly hash: Sha256;
}

interface Publication {
  readonly batch: string;
  readonly reuse: readonly WorkspacePath[];
  readonly layer: LayerId;
  readonly root: WorkspacePath;
  readonly before: readonly EntryInfo[];
  readonly edits: readonly FsRequest[];
  readonly executables: readonly WorkspacePath[];
}

export type RealmRequestBody =
  | { readonly kind: 'Fs'; readonly request: FsRequest }
  /** Publish a native shell's file changes only against the exact tree it saw. */
  | { readonly kind: 'StageEnvironment'; readonly batch: string; readonly action: 'Begin' | 'Append' | 'Discard'; readonly pieces: readonly MountPiece[] }
  | (Publication & { readonly kind: 'ApplyEnvironment' })
  | (Publication & { readonly kind: 'ApplyEnvironmentRanges'; readonly ranges: readonly EnvironmentRanges[] })
  | (Publication & { readonly kind: 'ApplyEnvironmentCopies'; readonly ranges: readonly EnvironmentRanges[]; readonly copies: readonly EnvironmentCopy[] })
  /**
   * A `Snapshot` or `Rewind` of the working tree the sessions of a named
   * sandbox share (section 28), done so the tree keeps its layer id. Sent by
   * the sandbox process alone, in place of the `Fs` request a session made.
   */
  | { readonly kind: 'SharedTree'; readonly request: FsRequest }
  /** Finish an import on the shared tree under the broker's member-scoped key. */
  | { readonly kind: 'FinishSharedImport'; readonly tree: LayerId; readonly id: string; readonly action: 'Publish' | 'Discard' }
  /** Read the committed outcome of a shared rewind without executing it. */
  | { readonly kind: 'LookupSharedRewind'; readonly key: EffectId }
  /** `prelude` is the script that defines the program's `tools` object (section 10). */
  | { readonly kind: 'Exec'; readonly request: ExecRequest; readonly prelude: string }
  /** `order` is the result's place among those returned to this run; the realm gives them to the program in that order (T6). */
  | { readonly kind: 'HostReturn'; readonly execution: ExecutionId; readonly index: number; readonly order: number; readonly result: HostCallResult }
  | { readonly kind: 'Kill'; readonly execution: ExecutionId }
  /** Unpack a downloaded wheel into the layer's `site-packages`, or into its directory of shared libraries (S10). */
  | { readonly kind: 'InstallWheel'; readonly layer: LayerId; readonly fileName: string; readonly sha256: Sha256; readonly target: WheelTarget; readonly wheel: Payload; readonly record: string }
  /** The file side of the git tools: unpack a fetched pack, or build the commit a push sends (24.1). */
  | { readonly kind: 'Git'; readonly request: GitRequest }
  /** The file side of `npm_install`: what a project holds, and placing or removing one package (7.6). */
  | { readonly kind: 'Npm'; readonly request: NpmRequest }
  /**
   * The three requests that replace what the base layer holds at its read-only
   * mounts (design 16, X2). Sent by the host when it opens a session, never for
   * an agent: none is a filesystem request, so no effect of the core can become
   * one. `StageMounts` starts a replacement and names the mounts; `StageFiles`
   * brings content, at most `MOUNT_PIECE_BYTES` in one request, to where no
   * layer shows it; `CommitMounts` puts all of it in place at once.
   */
  | { readonly kind: 'StageMounts'; readonly mounts: readonly MountPlan[] }
  | { readonly kind: 'StageFiles'; readonly pieces: readonly MountPiece[] }
  | { readonly kind: 'CommitMounts' }
  /** Which paths at or under these mounts a layer above the base holds, at most `limit` of them (X2). Also the host's alone. */
  | { readonly kind: 'MountOverlays'; readonly mounts: readonly WorkspacePath[]; readonly limit: number };

export interface RealmRequest {
  readonly id: number;
  readonly body: RealmRequestBody;
  /**
   * The W3C traceparent of the span the request is made in (OB2), when it is
   * made in one. The named sandbox's process continues it; the realm, which
   * writes no signals of its own, passes it over.
   */
  readonly trace: Option<string>;
}

export type ProcessValue = { readonly kind: 'NoValue' } | { readonly kind: 'Returned'; readonly json: string };

export type RealmMessageBody =
  /** Sent once after containment (S6). The original root identifies the
   * workspace. A depth merge can give the current base a different id. */
  | { readonly kind: 'Ready'; readonly root: LayerId; readonly base: Option<LayerId>; readonly database: 'Created' | 'Opened' }
  | { readonly kind: 'FsDone'; readonly reply: FsReply }
  | { readonly kind: 'SharedImportDone'; readonly sealed: Option<LayerId> }
  | { readonly kind: 'SharedRewindStatus'; readonly undone: Option<{ readonly paths: readonly WorkspacePath[]; readonly total: number }> }
  /** The answer to `SharedTree`: the reply, and the paths a rewind changed back (at most some of them, and how many). */
  | { readonly kind: 'SharedTreeDone'; readonly reply: FsReply; readonly undone: { readonly paths: readonly WorkspacePath[]; readonly total: number } }
  /** The program has started to run; until now it waited its turn. Its time limit counts from here. Not a final answer. */
  | { readonly kind: 'Started' }
  /** A running program asks for a tool call. Not a final answer to its request. */
  | { readonly kind: 'HostCall'; readonly index: number; readonly tool: string; readonly args: Payload }
  | {
      readonly kind: 'ProcessDone';
      readonly end: ProcessEnd;
      readonly stdout: Payload;
      readonly stderr: Payload;
      readonly value: ProcessValue;
      readonly changes: readonly FileChange[];
    }
  | { readonly kind: 'Done' }
  | { readonly kind: 'Overlays'; readonly paths: readonly WorkspacePath[] }
  | { readonly kind: 'WheelDone'; readonly reply: WheelUnpackReply }
  | { readonly kind: 'GitDone'; readonly reply: GitReply }
  | { readonly kind: 'NpmDone'; readonly reply: NpmReply }
  /** The realm could not do what was asked, or refused to start. */
  | { readonly kind: 'Fault'; readonly detail: string };

export interface RealmMessage {
  /** The id of the request this answers; 0 for `Ready`. */
  readonly id: number;
  readonly body: RealmMessageBody;
}

const ranges = list(fields<EnvironmentRanges>({ path: wire.workspacePath, size: integer, offsets: list(integer) }));
const publication = { batch: string, reuse: list(wire.workspacePath), layer: wire.layerId, root: wire.workspacePath, before: list(wire.entryInfo), edits: list(wire.fsRequest), executables: list(wire.workspacePath) };

export const realmRequest: Codec<RealmRequest> = fields<RealmRequest>({
  id: integer,
  body: tagged<RealmRequestBody, 'kind'>('kind', {
    Fs: { request: wire.fsRequest },
    StageEnvironment: { batch: string, action: oneOf(['Begin', 'Append', 'Discard']), pieces: list(fields<MountPiece>({ path: wire.workspacePath, offset: integer, content: payload, end: oneOf(['More', 'Last']) })) },
    ApplyEnvironment: publication,
    ApplyEnvironmentRanges: { ...publication, ranges },
    ApplyEnvironmentCopies: { ...publication, ranges, copies: list(fields<EnvironmentCopy>({ path: wire.workspacePath, from: wire.workspacePath, hash: wire.sha256 })) },
    FinishSharedImport: { tree: wire.layerId, id: string, action: oneOf(['Publish', 'Discard']) },
    LookupSharedRewind: { key: wire.effectId },
    SharedTree: { request: wire.fsRequest },
    Exec: { request: wire.execRequest, prelude: string },
    HostReturn: { execution: wire.effectId, index: integer, order: integer, result: wire.hostCallResult },
    Kill: { execution: wire.effectId },
    InstallWheel: { layer: wire.layerId, fileName: string, sha256: wire.sha256, target: oneOf(['SitePackages', 'DynamicLibraries']), wheel: payload, record: string },
    Git: { request: gitRequestCodec },
    Npm: { request: npmRequestCodec },
    StageMounts: { mounts: list(fields<MountPlan>({ path: wire.workspacePath, directories: list(wire.workspacePath) })) },
    StageFiles: { pieces: list(fields<MountPiece>({ path: wire.workspacePath, offset: integer, content: payload, end: oneOf(['More', 'Last']) })) },
    CommitMounts: {},
    MountOverlays: { mounts: list(wire.workspacePath), limit: integer },
  }),
  trace: optional(string),
});

export const realmMessage: Codec<RealmMessage> = fields<RealmMessage>({
  id: integer,
  body: tagged<RealmMessageBody, 'kind'>('kind', {
    Ready: { root: wire.layerId, base: optional(wire.layerId), database: oneOf(['Created', 'Opened']) },
    FsDone: { reply: wire.fsReply },
    SharedImportDone: { sealed: optional(wire.layerId) },
    SharedRewindStatus: { undone: optional(fields({ paths: list(wire.workspacePath), total: integer })) },
    SharedTreeDone: { reply: wire.fsReply, undone: fields({ paths: list(wire.workspacePath), total: integer }) },
    Started: {},
    HostCall: { index: integer, tool: string, args: payload },
    ProcessDone: {
      end: wire.processEnd,
      stdout: payload,
      stderr: payload,
      value: tagged<ProcessValue, 'kind'>('kind', { NoValue: {}, Returned: { json: string } }),
      changes: list(wire.fileChange),
    },
    Done: {},
    Overlays: { paths: list(wire.workspacePath) },
    WheelDone: { reply: tagged<WheelUnpackReply, 'kind'>('kind', { Installed: { files: integer, bytes: integer }, AlreadyInstalled: {}, InstallFailed: { detail: string } }) },
    GitDone: { reply: gitReplyCodec },
    NpmDone: { reply: npmReplyCodec },
    Fault: { detail: string },
  }),
});

// Validate the sequence as well as each message's shape. A queued program
// may be cancelled before Started. A running one can make many host calls.
export type ReplyPhase = RealmRequestBody['kind'] | 'Running';

const expected: Record<RealmRequestBody['kind'], RealmMessageBody['kind']> = {
  FinishSharedImport: 'SharedImportDone',
  LookupSharedRewind: 'SharedRewindStatus',
  StageEnvironment: 'FsDone', ApplyEnvironment: 'FsDone', ApplyEnvironmentRanges: 'FsDone', ApplyEnvironmentCopies: 'FsDone', Fs: 'FsDone', SharedTree: 'SharedTreeDone', Exec: 'ProcessDone', HostReturn: 'Done', Kill: 'Done',
  InstallWheel: 'WheelDone', Git: 'GitDone', Npm: 'NpmDone', StageMounts: 'Done', StageFiles: 'Done',
  CommitMounts: 'Done', MountOverlays: 'Overlays',
};

export function realmReply(phase: ReplyPhase, body: RealmMessageBody): 'Invalid' | 'More' | 'Final' {
  if (body.kind === 'Fault') return 'Final';
  if (body.kind === 'Started') return phase === 'Exec' ? 'More' : 'Invalid';
  if (body.kind === 'HostCall') return phase === 'Running' ? 'More' : 'Invalid';
  if (phase === 'Running') return body.kind === 'ProcessDone' ? 'Final' : 'Invalid';
  if (phase === 'Exec' && body.kind === 'ProcessDone' && body.end.kind !== 'Killed') return 'Invalid';
  return body.kind === expected[phase] ? 'Final' : 'Invalid';
}
