// `git_fetch` and `git_push` (design 5.1, 24.1): git over HTTPS, with no git
// binary and no git library. The tools run on the agent side and talk to the
// remote through the egress proxy; the pack they fetch is unpacked, and the
// commit they push is built, by the workspace realm.
//
// What decides which repositories can be reached is the egress rules, and
// nothing in this file: a rule sees the host, the method and the path of each
// request. The tools add refusals of their own, which no rule could make: a
// remote that carries a credential, any update of a branch that is not a
// fast-forward from the commit the directory came from, and any update of a
// branch that a push from the directory did not create (SECURITY-REVIEW L1):
// every ref update goes in one request, so a rule cannot tell creating
// `agent/x` from moving `main`.

import { WorkspacePath, describeDenial, err, mayReplaceTree, mayWrite, ok, programAccess, programSees, textPayload } from '@fwa/core';
import type { Result, ToolRunOutcome } from '@fwa/core';
import { fields, string } from '@fwa/codec';
import { agentTool, describe } from '../registry/definition.ts';
import type { AgentTool, CallContext } from '../registry/definition.ts';
import { describeRemoteFailure, fetchCommit, formatRemote, parseRemote, receivePackState, sendPack } from './client.ts';
import type { RemoteContext, RemoteFailure } from './client.ts';
import { describeRealmFailure, describeRef, gitRefCodec, refNameProblem } from '@fwa/git';
import type { GitRef, GitReply, GitRequest, Identity, RealmFailure } from '@fwa/git';

/** The settings the git tools run under. All of them come from the configuration. */
export interface GitSettings {
  /** The most bytes of one answer from a remote, and of one pack sent to one. */
  readonly maxPackBytes: number;
  /** How many generations of commits a fetch asks for. The tree written is always that of the newest. */
  readonly fetchDepth: number;
  readonly maxDeltaDepth: number;
  /** The most bytes a fetched pack's objects, and the tree written from them, may hold. */
  readonly maxUnpackedBytes: number;
  /** The most bytes one file of the workspace may hold. */
  readonly maxFileBytes: number;
  /** Who a pushed commit says made it. Never taken from the machine the agent runs on. */
  readonly identity: Identity;
}

export interface GitHost {
  readonly git: {
    readonly settings: GitSettings;
    /** The workspace realm's side of the tools. */
    readonly realm: (request: GitRequest) => Promise<GitReply>;
  };
}

/** A refusal the tools make themselves, before the remote or the realm is asked. */
type OwnFailure =
  | { readonly kind: 'InvalidRemote'; readonly detail: string }
  | { readonly kind: 'InvalidRef'; readonly detail: string }
  | { readonly kind: 'InvalidPath'; readonly detail: string }
  | { readonly kind: 'PathDenied'; readonly detail: string };

type GitFailure = OwnFailure | RemoteFailure | RealmFailure;

function isOwn(failure: GitFailure): failure is OwnFailure {
  return failure.kind === 'InvalidRemote' || failure.kind === 'InvalidRef' || failure.kind === 'InvalidPath' || failure.kind === 'PathDenied';
}

function isRemote(failure: RemoteFailure | RealmFailure): failure is RemoteFailure {
  switch (failure.kind) {
    case 'EgressDenied':
    case 'TransportFailed':
    case 'HttpStatus':
    case 'Redirected':
    case 'ProtocolError':
    case 'RemoteError':
    case 'ResponseTooLarge':
    case 'RefNotFound':
    case 'PushRejected':
      return true;
    default:
      return false;
  }
}

/** A failure, as the model reads it: its kind, then a sentence. `note` is added after the sentence. */
function failure(found: GitFailure, note = ''): ToolRunOutcome {
  const sentence = isOwn(found) ? found.detail : isRemote(found) ? describeRemoteFailure(found) : describeRealmFailure(found);
  return { kind: 'Failed', message: `${found.kind}: ${sentence}${note}` };
}

function unexpected(reply: GitReply): never {
  throw new Error(`git: the workspace answered with ${reply.kind}`);
}

function remoteContext(host: GitHost, call: CallContext): RemoteContext {
  return { fetch: call.fetch, signal: call.signal, maxResponseBytes: host.git.settings.maxPackBytes };
}

/** A directory as the model names it: absolute, or relative to the agent's working directory. */
function directoryOf(input: string, call: CallContext): Result<WorkspacePath, OwnFailure> {
  const resolved = WorkspacePath.resolve(call.parameters.workingDirectory, input);
  return resolved.ok ? ok(resolved.value) : err({ kind: 'InvalidPath', detail: `"${input.slice(0, 200)}" is not a path of the workspace: expected ${resolved.error.expected}` });
}

interface FetchInput {
  readonly remote: string;
  readonly ref: GitRef;
  readonly directory: string;
}

function refProblem(ref: GitRef): string | undefined {
  if (ref.kind === 'Commit') return undefined;
  const problem = refNameProblem(ref.name);
  return problem.kind === 'Some' ? `"${ref.name.slice(0, 80)}" cannot be the name of a ${ref.kind === 'Branch' ? 'branch' : 'tag'}: ${problem.value}` : undefined;
}

const gitFetch = agentTool<FetchInput, GitHost>(
  describe(
    'git_fetch',
    'Mutating',
    [
      'Fetch one commit of a git repository over HTTPS and write its files into a new directory of the workspace.',
      'The remote is https://host/path with no user name, password or token in it: whether a host may be reached, and with which credential, is decided outside the agent, and a URL that carries a credential is refused.',
      'Only the commit\'s files are written: no history and no .git directory. Symbolic links are written as files that hold the link\'s target, and submodules are left as empty directories; the result lists both.',
      'The commit id in the result is git\'s SHA-1 name for what was written. Every object was checked against its name, so the files are the ones the remote named; a SHA-1 name is not proof against a remote that prepared colliding content.',
      'The directory can later be pushed with git_push as long as it is not moved.',
    ].join(' '),
  ),
  fields<FetchInput>(
    { remote: string, ref: gitRefCodec, directory: string },
    {
      remote: 'The repository, such as "https://git.example.org/team/project.git".',
      ref: 'What to fetch: {"kind":"Branch","name":"main"}, {"kind":"Tag","name":"v1.0"}, or {"kind":"Commit","id":"<40 hex digits>"}.',
      directory: 'A workspace path that does not exist yet, absolute or relative to the working directory.',
    },
  ),
  async (input, host, call) => {
    const remote = parseRemote(input.remote);
    if (!remote.ok) return failure({ kind: 'InvalidRemote', detail: remote.error });
    const badRef = refProblem(input.ref);
    if (badRef !== undefined) return failure({ kind: 'InvalidRef', detail: badRef });
    const directory = directoryOf(input.directory, call);
    if (!directory.ok) return failure(directory.error);
    if (!mayWrite(call.parameters, directory.value).ok) return failure({ kind: 'PathDenied', detail: `this role may not write ${directory.value}` });
    // The commit's files are written sight unseen: none of them may land in a read-only zone (18.4, 30.1).
    const tree = mayReplaceTree(call.parameters, directory.value);
    if (!tree.ok) return failure({ kind: 'PathDenied', detail: `a file of the commit could land in a read-only zone beneath ${directory.value}: ${describeDenial(tree.error).replace(/^denied: /, '')}` });
    const settings = host.git.settings;
    const fetched = await fetchCommit(remoteContext(host, call), remote.value, input.ref, settings.fetchDepth);
    if (!fetched.ok) return failure(fetched.error);
    const reply = await host.git.realm({
      kind: 'Checkout',
      layer: call.layer,
      directory: directory.value,
      remote: formatRemote(remote.value),
      ref: input.ref,
      commit: fetched.value.commit,
      pack: fetched.value.pack,
      limits: { maxObjectBytes: settings.maxFileBytes, maxUnpackedBytes: settings.maxUnpackedBytes, maxDeltaDepth: settings.maxDeltaDepth },
    });
    if (reply.kind === 'GitFailed') return failure(reply.failure);
    if (reply.kind !== 'CheckedOut') return unexpected(reply);
    const lines = [`Fetched ${describeRef(input.ref)} of ${formatRemote(remote.value)} into ${directory.value}: commit ${reply.commit}, ${reply.files} files.`];
    if (reply.links.length > 0) lines.push(`Symbolic links, written as files that hold their target: ${reply.links.join(', ')}`);
    if (reply.submodules.length > 0) lines.push(`Submodules, not fetched and left as empty directories: ${reply.submodules.join(', ')}`);
    return { kind: 'Succeeded', content: textPayload(lines.join('\n')) };
  },
);

interface PushInput {
  readonly directory: string;
  readonly branch: string;
  readonly message: string;
}

/**
 * Why a push to a branch of this name is refused. git itself allows a branch called `+main` or
 * `refs/heads/main`; here each is far more likely a request for something else, and making an
 * oddly named branch on the remote in answer would be a quiet surprise.
 */
function branchProblem(branch: string): string | undefined {
  if (branch.startsWith('+')) return 'a leading "+" is how git is asked to force a push, which this tool never does';
  if (branch.startsWith('refs/')) return 'give the branch\'s own name, such as "main", not a full ref name';
  const problem = refNameProblem(branch);
  return problem.kind === 'Some' ? problem.value : undefined;
}

const gitPush = agentTool<PushInput, GitHost>(
  describe(
    'git_push',
    'Mutating',
    [
      'Commit what a directory fetched with git_fetch holds now, as one commit on top of the commit it was fetched at (or last pushed), and push it to a branch of the same repository.',
      'A branch that does not exist yet is created. A branch that exists is updated only if an earlier git_push from this same directory created it and it is exactly at the commit last pushed; the branch that was fetched, or any other made by someone else, is never moved, so push to a new branch name. Anything else is refused: this tool never forces a push, and has no option to.',
      'Files under the directory are committed as they are; empty directories are not part of a commit. The author is set by the operator.',
      'If a push ends without an answer, calling it again with the same branch and message is safe: it sends the same commit, or finds that it arrived.',
    ].join(' '),
  ),
  fields<PushInput>(
    { directory: string, branch: string, message: string },
    { directory: 'The directory given to git_fetch.', branch: 'The branch to push to, such as "agent/fix-typo". Not a full ref name.', message: 'The commit message.' },
  ),
  async (input, host, call) => {
    const problem = branchProblem(input.branch);
    if (problem !== undefined) return failure({ kind: 'InvalidRef', detail: `"${input.branch.slice(0, 80)}" cannot be the name of a branch to push to: ${problem}` });
    // The whole directory is sent, so the role must be allowed to read all of it.
    const directory = directoryOf(input.directory, call);
    if (!directory.ok) return failure(directory.error);
    if (programSees(programAccess(call.parameters), directory.value) !== 'Whole') return failure({ kind: 'PathDenied', detail: `this role may not read all of ${directory.value}` });
    const settings = host.git.settings;
    const origin = await host.git.realm({ kind: 'Origin', layer: call.layer, directory: directory.value });
    if (origin.kind === 'GitFailed') return failure(origin.failure);
    if (origin.kind !== 'OriginFound') return unexpected(origin);
    // The record is read from the workspace, which a program can write to: it is parsed again, and the egress rules decide as for any remote.
    const remote = parseRemote(origin.remote);
    if (!remote.ok) return failure({ kind: 'InvalidRemote', detail: remote.error });
    const context = remoteContext(host, call);
    const state = await receivePackState(context, remote.value, input.branch);
    if (!state.ok) return failure(state.error);
    const prepared = await host.git.realm({
      kind: 'Prepare',
      layer: call.layer,
      directory: directory.value,
      branch: input.branch,
      remoteBranch: state.value.branchAt,
      message: input.message,
      author: settings.identity,
      at: call.at,
      maxPackBytes: settings.maxPackBytes,
      protected: programAccess(call.parameters).protected,
    });
    if (prepared.kind === 'GitFailed') return failure(prepared.failure);
    const where = `branch ${input.branch} of ${formatRemote(remote.value)}`;
    if (prepared.kind === 'AlreadyPushed') return { kind: 'Succeeded', content: textPayload(`Commit ${prepared.commit} is already on ${where}: an earlier push of it arrived. Nothing was sent.`) };
    if (prepared.kind !== 'Prepared') return unexpected(prepared);
    const sent = await sendPack(context, remote.value, state.value, { branch: input.branch, expected: prepared.expected, commit: prepared.commit, pack: prepared.pack });
    if (!sent.ok) {
      const unknown = sent.error.kind === 'TransportFailed' || sent.error.kind === 'ProtocolError' || sent.error.kind === 'ResponseTooLarge' || sent.error.kind === 'HttpStatus';
      return failure(sent.error, unknown ? `. It is not known whether the remote took commit ${prepared.commit}; calling git_push again with the same branch and message is safe` : '');
    }
    const settled = await host.git.realm({ kind: 'Settle', layer: call.layer, directory: directory.value, commit: prepared.commit });
    if (settled.kind === 'GitFailed') return failure(settled.failure);
    if (settled.kind !== 'Settled') return unexpected(settled);
    return { kind: 'Succeeded', content: textPayload(`Pushed commit ${prepared.commit} to ${where} (${prepared.objects} objects).`) };
  },
);

export const gitTools: readonly AgentTool<GitHost>[] = [gitFetch, gitPush];
