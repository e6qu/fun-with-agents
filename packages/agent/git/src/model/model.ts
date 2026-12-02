// What the git tools and the workspace realm say to each other, what a fetched
// directory's record holds, and the decision a push rests on.

import { describeFsError, err, none, ok, some } from '@fwa/core';
import type { FsError, LayerId, Millis, Option, ProtectedZone, Result, Sha256, WorkspacePath } from '@fwa/core';
import type { Identity, ObjectId, ObjectType, TreeError } from '../objects/objects.ts';
import type { PackFailure, PackLimits } from '../pack/pack.ts';

/** Which commit of a remote to fetch. A tag that names a tag object is followed to its commit. */
export type GitRef = { readonly kind: 'Branch'; readonly name: string } | { readonly kind: 'Tag'; readonly name: string } | { readonly kind: 'Commit'; readonly id: ObjectId };

export function describeRef(ref: GitRef): string {
  switch (ref.kind) {
    case 'Branch':
      return `branch ${ref.name}`;
    case 'Tag':
      return `tag ${ref.name}`;
    case 'Commit':
      return `commit ${ref.id}`;
  }
}

/**
 * Why git would refuse this as the name of a branch or tag, if it would. The
 * rules are those of `git check-ref-format`, with one more: no leading dash.
 */
export function refNameProblem(name: string): Option<string> {
  if (name === '' || name.length > 200) return some('it is empty or longer than 200 characters');
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return some('it contains a space, a control character or one of ~ ^ : ? * [ \\');
  if (name.startsWith('-')) return some('it starts with a dash');
  if (name === '@' || name.includes('@{')) return some('it is "@" or contains "@{"');
  if (name.includes('..')) return some('it contains ".."');
  if (name.endsWith('.')) return some('it ends with a dot');
  for (const part of name.split('/')) {
    if (part === '') return some('it has an empty component');
    if (part.startsWith('.')) return some('a component starts with a dot');
    if (part.endsWith('.lock')) return some('a component ends with ".lock"');
  }
  return none;
}

// --- a fetched directory's record ---------------------------------------------------

export type FileMode = 'Regular' | 'Executable' | 'Link';

/** One thing in a tree, with its path relative to the fetched directory. */
export type TreeFile =
  /** `content` is the workspace's own hash of the file, so an unchanged file is known without reading it. */
  | { readonly kind: 'File'; readonly path: string; readonly mode: FileMode; readonly id: ObjectId; readonly content: Sha256 }
  | { readonly kind: 'Submodule'; readonly path: string; readonly id: ObjectId };

/** A commit, with every object its tree is made of. */
export interface Snapshot {
  readonly commit: ObjectId;
  readonly tree: ObjectId;
  readonly files: readonly TreeFile[];
  /** The ids of the tree objects, the root's among them. */
  readonly trees: readonly ObjectId[];
}

/** A commit that was made and handed to be pushed, and is not known to have arrived. */
export interface PendingPush {
  readonly branch: string;
  readonly message: string;
  readonly author: Identity;
  /** The commit's time, in seconds since the Unix epoch: with the rest, it gives the same commit again. */
  readonly seconds: number;
  readonly snapshot: Snapshot;
  /** The branch did not exist when the push was prepared: if it arrives, this directory created the branch. */
  readonly creates: boolean;
}

/** What is recorded for a fetched directory: where it came from and what the remote has. */
export interface OriginRecord {
  readonly directory: WorkspacePath;
  /** The remote as `https://host/path`. */
  readonly remote: string;
  readonly ref: GitRef;
  /** The commit the directory was fetched at, or the last one pushed from it. */
  readonly base: Snapshot;
  readonly pending: Option<PendingPush>;
  /** The branches a push from this directory created. Only these are ever moved (SECURITY-REVIEW L1). */
  readonly created: readonly string[];
}

// --- requests to the realm ------------------------------------------------------------

export type GitRequest =
  /** Check `pack`, and write the tree of `commit` into `directory`, which must not exist. */
  | {
      readonly kind: 'Checkout';
      readonly layer: LayerId;
      readonly directory: WorkspacePath;
      readonly remote: string;
      readonly ref: GitRef;
      readonly commit: ObjectId;
      readonly pack: Uint8Array;
      readonly limits: PackLimits;
    }
  | { readonly kind: 'Origin'; readonly layer: LayerId; readonly directory: WorkspacePath }
  /**
   * Make the commit to push, or find that there is none to make. `remoteBranch`
   * is where the remote says the branch is now. A commit that would change a
   * file in one of the `protected` zones is not made (18.4, 30.1): the
   * filesystem refuses such a change, and this is the backstop.
   */
  | {
      readonly kind: 'Prepare';
      readonly layer: LayerId;
      readonly directory: WorkspacePath;
      readonly branch: string;
      readonly remoteBranch: Option<ObjectId>;
      readonly message: string;
      readonly author: Identity;
      readonly at: Millis;
      readonly maxPackBytes: number;
      readonly protected: readonly ProtectedZone[];
    }
  /** The remote took `commit`: it is what the directory is based on from now on. */
  | { readonly kind: 'Settle'; readonly layer: LayerId; readonly directory: WorkspacePath; readonly commit: ObjectId };

export type GitReply =
  | {
      readonly kind: 'CheckedOut';
      readonly commit: ObjectId;
      readonly tree: ObjectId;
      readonly files: number;
      readonly bytes: number;
      /** Symbolic links, written as files that hold the link's target. */
      readonly links: readonly string[];
      /** Submodules, left as empty directories. */
      readonly submodules: readonly string[];
    }
  | { readonly kind: 'OriginFound'; readonly remote: string; readonly ref: GitRef; readonly commit: ObjectId }
  | {
      readonly kind: 'Prepared';
      readonly commit: ObjectId;
      /** What the branch must still be when the remote updates it; none when the push creates the branch. */
      readonly expected: Option<ObjectId>;
      readonly pack: Uint8Array;
      readonly objects: number;
    }
  /** An earlier push of this same content arrived: there is nothing to send. */
  | { readonly kind: 'AlreadyPushed'; readonly commit: ObjectId }
  | { readonly kind: 'Settled' }
  | { readonly kind: 'GitFailed'; readonly failure: RealmFailure };

/** What the realm can refuse a request with. */
export type RealmFailure =
  | PackFailure
  | TreeError
  /** No object of the pack has this id: it was left out, or its content does not hash to the name it was asked for by. */
  | { readonly kind: 'ObjectMissing'; readonly id: ObjectId; readonly neededAs: string }
  | { readonly kind: 'WrongObjectType'; readonly id: ObjectId; readonly expected: ObjectType; readonly found: ObjectType }
  | { readonly kind: 'MalformedCommit'; readonly detail: string }
  /** A path of the tree cannot be a path of the workspace. `path` is printable. */
  | { readonly kind: 'PathNotUsable'; readonly path: string; readonly detail: string }
  | { readonly kind: 'DirectoryExists'; readonly directory: WorkspacePath }
  | { readonly kind: 'Filesystem'; readonly error: FsError }
  /** The directory was not fetched with this tool, or was moved since. */
  | { readonly kind: 'NotFetched'; readonly directory: WorkspacePath }
  | { readonly kind: 'RecordUnreadable'; readonly detail: string }
  /** The branch is somewhere other than the commit the directory is based on. Nothing is ever forced. */
  | { readonly kind: 'NonFastForward'; readonly branch: string; readonly remoteAt: ObjectId; readonly base: ObjectId }
  /** The branch exists and no push from this directory created it. A branch someone else made is never moved. */
  | { readonly kind: 'BranchNotCreatedHere'; readonly branch: string; readonly remoteAt: ObjectId }
  | { readonly kind: 'NothingToCommit' }
  | { readonly kind: 'SubmoduleChanged'; readonly path: string }
  | { readonly kind: 'UnsafePath'; readonly path: string; readonly reason: string }
  | { readonly kind: 'InvalidMessage'; readonly detail: string }
  | { readonly kind: 'PackTooLarge'; readonly limit: number }
  | { readonly kind: 'NothingPending'; readonly commit: ObjectId };

export function describeRealmFailure(failure: RealmFailure): string {
  switch (failure.kind) {
    case 'MalformedPack':
      return `the pack is malformed: ${failure.detail}`;
    case 'PackChecksumMismatch':
      return 'the pack does not match its own checksum';
    case 'ObjectTooLarge':
      return `the pack holds an object of ${failure.size} bytes, and the limit for one file is ${failure.limit}`;
    case 'UnpackedTooLarge':
      return `the pack unpacks to more than the limit of ${failure.limit} bytes`;
    case 'DeltaInvalid':
      return `the pack holds a delta that cannot be applied: ${failure.detail}`;
    case 'DeltaTooDeep':
      return `the pack holds a chain of more than ${failure.limit} deltas`;
    case 'DeltaBaseMissing':
      return 'the pack holds a delta whose base is not in it';
    case 'MalformedTree':
      return `a tree is malformed: ${failure.detail}`;
    case 'UnsafeName':
      return `a tree holds the name "${failure.name}", which is refused: ${failure.reason}`;
    case 'UnknownMode':
      return `a tree holds an entry of unknown mode ${failure.mode}`;
    case 'ObjectMissing':
      return `no object in the pack has the id ${failure.id} (needed as ${failure.neededAs})`;
    case 'WrongObjectType':
      return `${failure.id} is a ${failure.found}, and a ${failure.expected} was expected`;
    case 'MalformedCommit':
      return `the commit is malformed: ${failure.detail}`;
    case 'PathNotUsable':
      return `the tree holds "${failure.path}", which cannot be a path here: ${failure.detail}`;
    case 'DirectoryExists':
      return `${failure.directory} already exists; a fetch writes only into a directory that does not`;
    case 'Filesystem':
      return describeFsError(failure.error);
    case 'NotFetched':
      return `${failure.directory} was not fetched with git_fetch, or was moved since`;
    case 'RecordUnreadable':
      return `the record of where the directory came from cannot be read: ${failure.detail}`;
    case 'NonFastForward':
      return `the branch ${failure.branch} is at ${failure.remoteAt} on the remote, and this directory is based on ${failure.base}; pushing would not be a fast-forward, and nothing is ever forced`;
    case 'BranchNotCreatedHere':
      return `the branch ${failure.branch} exists on the remote (at ${failure.remoteAt}) and no push from this directory created it; git_push moves only a branch it created, so push to a new branch name`;
    case 'NothingToCommit':
      return 'the directory holds exactly what the commit it is based on holds';
    case 'SubmoduleChanged':
      return `${failure.path} is a submodule and now has content; a submodule can be left as it is or removed`;
    case 'UnsafePath':
      return `"${failure.path}" cannot be committed: ${failure.reason}`;
    case 'InvalidMessage':
      return failure.detail;
    case 'PackTooLarge':
      return `the objects to push make a pack of more than the limit of ${failure.limit} bytes`;
    case 'NothingPending':
      return `no push of ${failure.commit} was prepared`;
  }
}

// --- the push decision -----------------------------------------------------------------

export type PushPlan =
  /** The remote already has what the directory holds: the pending push is now known to have arrived, and `base` is its commit. */
  | { readonly kind: 'AlreadyPushed'; readonly base: Snapshot; readonly created: readonly string[] }
  /**
   * Make a commit on `parent`; `expected` is the old value to send for the
   * branch, none when the push creates it. `reuse` is the commit made for this
   * same push before. `created` counts a pending push that is now known to have
   * arrived.
   */
  | { readonly kind: 'Commit'; readonly parent: Snapshot; readonly expected: Option<ObjectId>; readonly reuse: Option<PendingPush>; readonly created: readonly string[] };

/** The branches a directory has created once `pending` is known to have arrived. */
export function createdAfter(record: OriginRecord, pending: PendingPush): readonly string[] {
  return pending.creates && !record.created.includes(pending.branch) ? [...record.created, pending.branch] : record.created;
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return a.name === b.name && a.email === b.email;
}

/**
 * Decides what a push does, from where the remote's branch is and what the
 * directory holds now. The update it allows is a fast-forward by construction:
 * the branch is absent, or it is exactly at the commit the new one is made on.
 * There is no way to ask for anything else. A branch that exists is moved only
 * if a push from this directory created it (SECURITY-REVIEW L1): git's HTTP
 * protocol sends every ref update in one request, so the egress rules cannot
 * tell creating a branch from moving `main`, and this is where they are told
 * apart.
 *
 * A push whose answer was lost left a pending commit. If the branch is now at
 * that commit, the push arrived, and the commit becomes the base. If it is
 * not, and nothing about the push has changed, the same commit is sent again,
 * so a push that is repeated makes one commit however many times it is tried.
 */
export function planPush(
  record: OriginRecord,
  push: { readonly branch: string; readonly message: string; readonly author: Identity; readonly remoteBranch: Option<ObjectId>; readonly tree: ObjectId },
): Result<PushPlan, RealmFailure> {
  const pending = record.pending;
  const arrived = pending.kind === 'Some' && pending.value.branch === push.branch && push.remoteBranch.kind === 'Some' && push.remoteBranch.value === pending.value.snapshot.commit;
  const base = arrived ? pending.value.snapshot : record.base;
  const created = arrived ? createdAfter(record, pending.value) : record.created;
  if (push.remoteBranch.kind === 'Some' && !created.includes(push.branch)) {
    return err({ kind: 'BranchNotCreatedHere', branch: push.branch, remoteAt: push.remoteBranch.value });
  }
  if (push.remoteBranch.kind === 'Some' && push.remoteBranch.value !== base.commit) {
    return err({ kind: 'NonFastForward', branch: push.branch, remoteAt: push.remoteBranch.value, base: base.commit });
  }
  if (push.tree === base.tree) {
    return arrived ? ok({ kind: 'AlreadyPushed', base, created }) : err({ kind: 'NothingToCommit' });
  }
  const same =
    !arrived &&
    pending.kind === 'Some' &&
    pending.value.branch === push.branch &&
    pending.value.message === push.message &&
    sameIdentity(pending.value.author, push.author) &&
    pending.value.snapshot.tree === push.tree;
  return ok({ kind: 'Commit', parent: base, expected: push.remoteBranch, reuse: same ? pending : none, created });
}
