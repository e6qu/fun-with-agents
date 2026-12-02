// Keeps a workspace's read-only mounts those of the build that runs (design 16,
// X2). A session can outlive the build that created it, so every open looks at
// `/self` before any agent does:
//
//   - nothing there: the workspace is new, and the build's mounts are installed;
//   - the running build's manifest, and in `/self` and `/tools` exactly what
//     that build puts there: nothing to do;
//   - the running build's manifest, and anything else: a fault that stops the
//     open (X2);
//   - another build's manifest: `/self` and `/tools` are replaced.
//
// Installing stages the content where no layer shows it, a bounded piece in
// each request, puts it in place in one transaction in the workspace, and then
// writes one event in the session's `self` log. Killed before that
// transaction, the mounts are the old ones and the next open replaces them;
// killed between it and the event, the mounts are the new ones and the next
// open, finding them unrecorded, writes the event.
//
// The same on every host: nothing here touches a file, a process or the network.

import { ActorId, Count, WorkspacePath, concatBytes, hashBytes, hashText, none, octetPayload, some, utf8Decode } from '@fwa/core';
import type { Identity, LayerId, Millis, Option, Sha256 } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import type { Observer, RealmClient } from '@fwa/runtime';
import type { MountPiece, Store, StoredEvent } from '@fwa/ports';
import { SELF_EVENT_VERSION, checkMount, mountDigest, replacedBuild, selfEventCodec } from '@fwa/self';
import type { BuildRef, DocumentFile, MountCheck, MountEntry, Replaced, SelfInstalled, SelfManifest, SourceFile } from '@fwa/self';
import { MOUNT_PIECE_BYTES, chunkLengths, contentHash, hashContent, sameChunking } from '@fwa/workspace-core';
import type { Chunking } from '@fwa/workspace-core';

function workspacePath(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (parsed.ok) return parsed.value;
  throw new Error(`not a workspace path: ${text}`);
}

const SELF = workspacePath('/self');
const MANIFEST = workspacePath('/self/manifest.json');
/** Made empty: the live views of design 16 are answered by the `self` tools, not written here. */
const RUNTIME = workspacePath('/self/runtime');
const TOOLS = workspacePath('/tools');

function logName(text: string): ActorId {
  const parsed = ActorId.parse(text);
  if (parsed.ok) return parsed.value;
  throw new Error(`not a log name: ${text}`);
}

/** The session's log of what its workspace's mounts were given. No conversation has this name. */
export const SELF_LOG = logName('self');

/** What the running build puts in a workspace's read-only mounts. */
export interface BuildContent {
  readonly manifest: SelfManifest;
  /** The manifest as its codec encodes it. Given beside the manifest so that it is encoded once for each open. */
  readonly manifestJson: string;
  readonly documents: readonly DocumentFile[];
  readonly sources: readonly SourceFile[];
  /** The `/tools` stubs, each at its absolute path. */
  readonly stubs: readonly { readonly path: string; readonly text: string }[];
}

/** A file a mount is to hold: its text, and the SHA-256 of that text. */
interface MountFile {
  readonly path: WorkspacePath;
  readonly text: string;
  readonly sha256: Sha256;
}

/**
 * The files of `/self` beside the manifest. The manifest already holds the
 * hash of every one of them, so none is hashed again: this runs on every open.
 */
function describedFiles(content: BuildContent): MountFile[] {
  const documents = new Map(content.manifest.documents.map((document) => [document.name, document.hash]));
  const sources = new Map(content.manifest.source.files.map((source) => [source.path, source.hash]));
  const hashed = (hashes: ReadonlyMap<string, Sha256>, name: string): Sha256 => {
    const hash = hashes.get(name);
    if (hash === undefined) throw new Error(`the manifest does not describe ${name}, which the build would put in ${SELF}`);
    return hash;
  };
  return [
    ...content.documents.map((document): MountFile => ({ path: workspacePath(`${SELF}/docs/${document.name}`), text: document.text, sha256: hashed(documents, document.name) })),
    ...content.sources.map((source): MountFile => ({ path: workspacePath(`${SELF}/src/${source.path}`), text: source.text, sha256: hashed(sources, source.path) })),
  ];
}

/** The hash a workspace that cuts content this way gives a file that holds this text: the hash of its chunks' hashes. */
function workspaceHash(chunking: Chunking, entry: MountFile): Sha256 {
  if (entry.text === '') return contentHash([]);
  // A character is at most three bytes of UTF-8 for each unit of the string, and nothing up to the least chunk is cut, so this text is one chunk.
  if (entry.text.length * 3 <= chunking.minBytes) return contentHash([entry.sha256]);
  const bytes = new TextEncoder().encode(entry.text);
  // Most source files are one chunk all the same: then that chunk's hash is the one the manifest gives.
  if (chunkLengths(chunking, bytes).length === 1) return contentHash([entry.sha256]);
  return hashContent(chunking, bytes);
}

interface ExpectedFile {
  readonly path: WorkspacePath;
  /** The hash the workspace gives it. */
  readonly hash: Sha256;
}

/** What a listing of a mount shows when it holds exactly these files, and these directories with nothing in them. */
function expectedEntries(mount: WorkspacePath, empty: readonly WorkspacePath[], files: readonly ExpectedFile[]): MountEntry[] {
  const directories = new Set<WorkspacePath>(empty);
  for (const entry of files) {
    if (entry.path === mount || !WorkspacePath.within(entry.path, mount)) throw new Error(`${entry.path} is not inside ${mount}`);
    for (let parent = WorkspacePath.parent(entry.path); parent !== mount; parent = WorkspacePath.parent(parent)) directories.add(parent);
  }
  return [...[...directories].map((path): MountEntry => ({ kind: 'Directory', path })), ...files.map((entry): MountEntry => ({ kind: 'File', path: entry.path, hash: entry.hash }))];
}

/**
 * Gives the realm these files in requests of at most `MOUNT_PIECE_BYTES` of
 * content each: several small files together, a large one over several. What
 * crosses at once is bounded, whatever the mounts hold in all.
 */
async function stageFiles(workspace: RealmClient, files: readonly { readonly path: WorkspacePath; readonly text: string }[]): Promise<void> {
  let batch: MountPiece[] = [];
  let room = MOUNT_PIECE_BYTES;
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const pieces = batch;
    batch = [];
    room = MOUNT_PIECE_BYTES;
    await workspace.stageFiles(pieces);
  };
  for (const file of files) {
    const bytes = new TextEncoder().encode(file.text);
    let offset = 0;
    // What does not fit beside the files already gathered goes in requests of its own.
    if (bytes.length > room) {
      await flush();
      for (; bytes.length - offset > MOUNT_PIECE_BYTES; offset += MOUNT_PIECE_BYTES) {
        await workspace.stageFiles([{ path: file.path, offset, content: octetPayload(bytes.subarray(offset, offset + MOUNT_PIECE_BYTES)), end: 'More' }]);
      }
    }
    batch.push({ path: file.path, offset, content: octetPayload(bytes.subarray(offset)), end: 'Last' });
    room -= bytes.length - offset;
  }
  await flush();
}

function wholeTree(): Count {
  const depth = Number.MAX_SAFE_INTEGER;
  if (Count.is(depth)) return depth;
  throw new Error('no depth for a whole listing');
}

export interface SelfMountDeps {
  readonly workspace: RealmClient;
  /** The layer every other is built on. */
  readonly root: LayerId;
  readonly store: Store;
  readonly now: () => Millis;
  /** Told when another build's mounts are replaced: an operator should see that a session changed builds. */
  readonly log: Observer;
}

/** Everything beneath a mount, each file with the hash of its content. No file is read for it. */
async function listMount(deps: SelfMountDeps, mount: WorkspacePath): Promise<MountEntry[]> {
  const reply = await deps.workspace.fs({ kind: 'List', layer: deps.root, path: mount, depth: wholeTree() });
  if (reply.kind === 'Listed') {
    return reply.entries.map((entry): MountEntry => (entry.content.kind === 'FileContent' ? { kind: 'File', path: entry.path, hash: entry.content.hash } : { kind: 'Directory', path: entry.path }));
  }
  // No such directory, or a file by that name: either way nothing is beneath it.
  if (reply.kind === 'FsFailed' && (reply.error.kind === 'NotFound' || reply.error.kind === 'NotADirectory')) return [];
  throw new Error(`could not list ${mount}: ${reply.kind === 'FsFailed' ? reply.error.kind : reply.kind}`);
}

/** Which build wrote the manifest that is there now. It is read a bounded piece at a time, as it is written. */
async function storedManifest(deps: SelfMountDeps): Promise<Replaced> {
  const parts: Uint8Array[] = [];
  for (let offset = 0; ; offset += MOUNT_PIECE_BYTES) {
    const reply = await deps.workspace.fs({ kind: 'Read', layer: deps.root, path: MANIFEST, range: { kind: 'Bytes', offset, length: MOUNT_PIECE_BYTES } });
    if (reply.kind !== 'ReadDone') return { kind: 'UnreadableManifest' };
    parts.push(reply.content.bytes);
    if (offset + reply.content.bytes.length >= reply.info.size) break;
  }
  const decoded = utf8Decode(concatBytes(parts));
  return decoded.kind === 'Text' ? replacedBuild(decoded.text) : { kind: 'UnreadableManifest' };
}

function parseEvent(stored: StoredEvent): SelfInstalled {
  const parsed = parseJson(selfEventCodec, stored.body);
  if (!parsed.ok) throw new Error(`log of ${SELF_LOG}: event ${stored.seq} does not parse at ${parsed.error.path}`);
  return parsed.value;
}

/** Every build whose mounts this session's workspace was given, oldest first. */
export function readSelfLog(store: Store): readonly SelfInstalled[] {
  return store.readEvents(SELF_LOG, 0, Number.MAX_SAFE_INTEGER).map(parseEvent);
}

function lastInstalled(store: Store): Option<SelfInstalled> {
  const last = store.lastSeq(SELF_LOG);
  if (last.kind === 'None') return none;
  const [stored] = store.readEvents(SELF_LOG, last.value, last.value);
  if (stored === undefined) throw new Error(`log of ${SELF_LOG}: event ${last.value} is missing`);
  return some(parseEvent(stored));
}

function record(deps: SelfMountDeps, build: BuildRef, replaced: Replaced): void {
  const { store } = deps;
  store.transaction(() => {
    const last = store.lastSeq(SELF_LOG);
    const event: SelfInstalled = { kind: 'self_installed', seq: last.kind === 'Some' ? last.value + 1 : 0, at: deps.now(), build, replaced };
    store.appendEvents(SELF_LOG, [{ seq: event.seq, at: event.at, kind: event.kind, version: SELF_EVENT_VERSION, body: selfEventCodec.encode(event) }]);
  });
}

/** A build as an operator is told of it. Two builds of one commit differ in their source when the tree was changed. */
function describeBuild(identity: Identity, source: Sha256): string {
  return `${identity.version} at commit ${identity.commit.slice(0, 12)} with source ${source.slice(0, 12)} on ${identity.host}`;
}

function describeReplaced(replaced: Replaced): string {
  switch (replaced.kind) {
    case 'Nothing':
      return 'nothing';
    case 'Build':
      return `build ${describeBuild(replaced.identity, replaced.source)}`;
    case 'UnreadableManifest':
      return 'a build whose manifest cannot be read';
    case 'Unknown':
      return 'an unrecorded build';
  }
}

/** How many paths a refusal names. */
const SHOWN = 5;

function shown(what: readonly string[]): string {
  return `${what.slice(0, SHOWN).join(', ')}${what.length > SHOWN ? ' and more' : ''}`;
}

function describeAltered(check: Extract<MountCheck, { readonly kind: 'Altered' }>): string {
  return shown(check.differences.map((difference) => `${difference.path} (${difference.kind.toLowerCase()})`));
}

export type MountsSettled =
  | { readonly kind: 'Intact' }
  | { readonly kind: 'Installed'; readonly replaced: Replaced };

interface MountFiles {
  readonly files: readonly MountFile[];
  readonly stubs: readonly MountFile[];
  readonly expected: readonly MountEntry[];
}

/** What the mounts are checked against. It needs no workspace, so it is hashed while the realm starts (3.8). */
export interface ExpectedMounts {
  /** How the workspace cuts content into chunks (6.2): the hash it gives a file depends on it. */
  readonly chunking: Chunking;
  readonly last: Option<SelfInstalled>;
  readonly recorded: boolean;
  readonly build: Omit<BuildRef, 'chunking' | 'mounts'>;
  readonly manifestText: () => string;
  readonly mountFiles: () => MountFiles;
}

export function expectedMounts(store: Store, chunking: Chunking, content: BuildContent): ExpectedMounts {
  const key = hashBytes(new TextEncoder().encode(content.manifestJson));
  const last = lastInstalled(store);
  // The hash on record is of the file as the workspace cut it then. A record made before chunks were cut by
  // their content, or under other chunking, is not taken at its word: the workspace now gives the same bytes
  // another hash (6.2).
  const recorded =
    last.kind === 'Some' && last.value.build.manifest === key && last.value.build.chunking.kind === 'Some' && sameChunking(last.value.build.chunking.value, chunking);

  // The manifest as `/self/manifest.json` holds it: indented, so it can be read a part at a time. Indented it is
  // several megabytes, and making and hashing that is most of what an open would spend here. So when the last
  // installation on record is of this build, the record is asked what hash the workspace gave the file.
  let indented: Option<string> = none;
  const manifestText = (): string => {
    if (indented.kind === 'Some') return indented.value;
    const text = JSON.stringify(JSON.parse(content.manifestJson), null, 2);
    indented = some(text);
    return text;
  };
  const stored = recorded ? last.value.build.stored : hashContent(chunking, new TextEncoder().encode(manifestText()));
  const build = { identity: content.manifest.identity, source: content.manifest.source.hash, manifest: key, stored };
  let made: Option<MountFiles> = none;
  const mountFiles = (): MountFiles => {
    if (made.kind === 'Some') return made.value;
    const files = describedFiles(content);
    // The stubs are made from what the manifest says of the tools, so the same manifest means the same stubs.
    const stubs = content.stubs.map((stub): MountFile => ({ path: workspacePath(stub.path), text: stub.text, sha256: hashText(stub.text) }));
    const hashed = (entry: MountFile): ExpectedFile => ({ path: entry.path, hash: workspaceHash(chunking, entry) });
    const expected = [...expectedEntries(SELF, [RUNTIME], [{ path: MANIFEST, hash: stored }, ...files.map(hashed)]), ...expectedEntries(TOOLS, [], stubs.map(hashed))];
    const value = { files, stubs, expected };
    made = some(value);
    return value;
  };
  // A record of this build that holds the digest of its mounts may spare the hashing of each file (below); without
  // one, each file is hashed now.
  if (!(recorded && last.value.build.mounts.kind === 'Some')) mountFiles();
  return { chunking, last, recorded, build, manifestText, mountFiles };
}

/**
 * Makes the workspace's read-only mounts the running build's, or throws when
 * `/self` claims to be the running build's and is not (X2). `whenNew` makes
 * what a new workspace needs beside its mounts; it runs when nothing was
 * installed yet, which is also how a creation that was killed is finished.
 */
export async function settleBuildMounts(deps: SelfMountDeps, mounts: ExpectedMounts, whenNew: () => Promise<void>): Promise<MountsSettled> {
  const { chunking, last, recorded, manifestText } = mounts;
  const stored = mounts.build.stored;
  const running = describeBuild(mounts.build.identity, mounts.build.source);

  // The mounts are read through the base layer, so first: no other layer may hold anything there.
  const overlaid = await deps.workspace.mountOverlays([SELF, TOOLS], SHOWN + 1);
  if (overlaid.length > 0) {
    throw new Error(
      `a layer of the workspace holds ${shown(overlaid)} on a read-only mount, where only the build's own content belongs. ` +
        'The session is not opened (X2). The workspace was changed by something other than this program.',
    );
  }
  const found = [...(await listMount(deps, SELF)), ...(await listMount(deps, TOOLS))];
  // The last record is of this build cut this way, and holds the digest of the mounts it installed. The manifest
  // hashes every other file, so the same manifest and chunking give the same mounts: when the listing has that
  // digest, and the manifest the hash on record, the mounts are what was installed and checked then, and no
  // file's hash is worked out again. Anything else is checked file by file below.
  if (recorded && last.kind === 'Some' && last.value.build.mounts.kind === 'Some') {
    const listedManifest = found.find((entry) => entry.path === MANIFEST);
    if (listedManifest?.kind === 'File' && listedManifest.hash === stored && mountDigest(found) === last.value.build.mounts.value) return { kind: 'Intact' };
  }
  const { files, stubs, expected } = mounts.mountFiles();
  const check = checkMount(MANIFEST, expected, found);
  const build: BuildRef = { ...mounts.build, chunking: some(chunking), mounts: some(mountDigest(expected)) };

  if (check.kind === 'Altered') {
    throw new Error(
      `${SELF} holds the manifest of the running build (${running}), but ${SELF} and ${TOOLS} do not hold what that build puts there: ${describeAltered(check)}. ` +
        'The session is not opened (X2). The workspace was changed by something other than this program.',
    );
  }
  if (check.kind === 'Intact') {
    if (recorded) return { kind: 'Intact' };
    // The mounts were installed and the process died before it could say so. What they replaced is what the log
    // last knew, and a log with nothing in it knows nothing.
    const replaced: Replaced = last.kind === 'Some' ? { kind: 'Build', identity: last.value.build.identity, source: last.value.build.source } : { kind: 'Unknown' };
    record(deps, build, replaced);
    return { kind: 'Installed', replaced };
  }

  // A record's word was taken for the hash and the file does not have it. If the record is wrong, installing
  // would not help: the next open would find the same difference and install again, every time.
  if (recorded && hashContent(chunking, new TextEncoder().encode(manifestText())) !== stored) {
    throw new Error(`log of ${SELF_LOG}: the last event gives ${stored} as the hash of ${MANIFEST} for the running build (${running}), which is not the hash of that build's manifest`);
  }
  const replaced: Replaced = check.kind === 'NoManifest' ? { kind: 'Nothing' } : await storedManifest(deps);
  if (check.kind === 'NoManifest') await whenNew();
  else deps.log.warn(`self: replacing /self and /tools of ${describeReplaced(replaced)} with those of build ${running}`);
  // Staged where no layer shows it, a bounded piece in each request, then put in place at once: killed before
  // the last of these, the workspace has the mounts it had.
  await deps.workspace.stageMounts([
    { path: SELF, directories: [RUNTIME] },
    { path: TOOLS, directories: [] },
  ]);
  await stageFiles(deps.workspace, [{ path: MANIFEST, text: manifestText() }, ...files, ...stubs]);
  await deps.workspace.commitMounts();
  if (check.kind === 'OtherBuild') deps.log.warn(`self: /self and /tools now hold build ${running}`);
  record(deps, build, replaced);
  return { kind: 'Installed', replaced };
}
