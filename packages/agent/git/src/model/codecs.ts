// Codecs for what crosses between the git tools and the realm, and for the
// record a fetched directory keeps. Both are read back from places a sandbox
// can write to, so they are parsed like any other input (19.2).

import { boolean, brandedText, bytes, fields, integer, list, oneOf, optional, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { ObjectId } from '../objects/objects.ts';
import type { Identity, ObjectType } from '../objects/objects.ts';
import type { GitRef, GitReply, GitRequest, OriginRecord, PendingPush, RealmFailure, Snapshot, TreeFile } from './model.ts';
import type { PackLimits } from '../pack/pack.ts';

export const objectIdCodec: Codec<ObjectId> = brandedText(ObjectId);

export const gitRefCodec: Codec<GitRef> = tagged<GitRef, 'kind'>('kind', {
  Branch: { name: string },
  Tag: { name: string },
  Commit: { id: objectIdCodec },
});

export const identityCodec: Codec<Identity> = fields<Identity>({ name: string, email: string });

const treeFile: Codec<TreeFile> = tagged<TreeFile, 'kind'>('kind', {
  File: { path: string, mode: oneOf(['Regular', 'Executable', 'Link']), id: objectIdCodec, content: wire.sha256 },
  Submodule: { path: string, id: objectIdCodec },
});

const snapshot: Codec<Snapshot> = fields<Snapshot>({ commit: objectIdCodec, tree: objectIdCodec, files: list(treeFile), trees: list(objectIdCodec) });

const pendingPush: Codec<PendingPush> = fields<PendingPush>({ branch: string, message: string, author: identityCodec, seconds: integer, snapshot, creates: boolean });

export const originRecordCodec: Codec<OriginRecord> = fields<OriginRecord>({
  directory: wire.workspacePath,
  remote: string,
  ref: gitRefCodec,
  base: snapshot,
  pending: optional(pendingPush),
  created: list(string),
});

const packLimits: Codec<PackLimits> = fields<PackLimits>({ maxObjectBytes: integer, maxUnpackedBytes: integer, maxDeltaDepth: integer });

export const gitRequestCodec: Codec<GitRequest> = tagged<GitRequest, 'kind'>('kind', {
  Checkout: { layer: wire.layerId, directory: wire.workspacePath, remote: string, ref: gitRefCodec, commit: objectIdCodec, pack: bytes, limits: packLimits },
  Origin: { layer: wire.layerId, directory: wire.workspacePath },
  Prepare: {
    layer: wire.layerId,
    directory: wire.workspacePath,
    branch: string,
    remoteBranch: optional(objectIdCodec),
    message: string,
    author: identityCodec,
    at: wire.millis,
    maxPackBytes: integer,
    protected: list(wire.protectedZone),
  },
  Settle: { layer: wire.layerId, directory: wire.workspacePath, commit: objectIdCodec },
});

const objectType: Codec<ObjectType> = oneOf(['commit', 'tree', 'blob', 'tag']);

const realmFailure: Codec<RealmFailure> = tagged<RealmFailure, 'kind'>('kind', {
  MalformedPack: { detail: string },
  PackChecksumMismatch: {},
  ObjectTooLarge: { size: integer, limit: integer },
  UnpackedTooLarge: { limit: integer },
  DeltaInvalid: { detail: string },
  DeltaTooDeep: { limit: integer },
  DeltaBaseMissing: {},
  MalformedTree: { detail: string },
  UnsafeName: { name: string, reason: string },
  UnknownMode: { mode: string },
  ObjectMissing: { id: objectIdCodec, neededAs: string },
  WrongObjectType: { id: objectIdCodec, expected: objectType, found: objectType },
  MalformedCommit: { detail: string },
  PathNotUsable: { path: string, detail: string },
  DirectoryExists: { directory: wire.workspacePath },
  Filesystem: { error: wire.fsError },
  NotFetched: { directory: wire.workspacePath },
  RecordUnreadable: { detail: string },
  NonFastForward: { branch: string, remoteAt: objectIdCodec, base: objectIdCodec },
  BranchNotCreatedHere: { branch: string, remoteAt: objectIdCodec },
  NothingToCommit: {},
  SubmoduleChanged: { path: string },
  UnsafePath: { path: string, reason: string },
  InvalidMessage: { detail: string },
  PackTooLarge: { limit: integer },
  NothingPending: { commit: objectIdCodec },
});

export const gitReplyCodec: Codec<GitReply> = tagged<GitReply, 'kind'>('kind', {
  CheckedOut: { commit: objectIdCodec, tree: objectIdCodec, files: integer, bytes: integer, links: list(string), submodules: list(string) },
  OriginFound: { remote: string, ref: gitRefCodec, commit: objectIdCodec },
  Prepared: { commit: objectIdCodec, expected: optional(objectIdCodec), pack: bytes, objects: integer },
  AlreadyPushed: { commit: objectIdCodec },
  Settled: {},
  GitFailed: { failure: realmFailure },
});
