// The workspace's half of `npm_install` (design 7.6). The agent side decides
// which package goes where and fetches each tarball through the egress proxy;
// here a tarball is checked against its integrity again, decompressed, read,
// and written into the project's `node_modules`, through the same synchronous
// filesystem as everything else.
//
// Each package is one filesystem transaction: nothing is committed until its
// files and its record are written, so a process killed part of the way
// through leaves the package absent or whole. An install of many packages is
// many transactions; one interrupted part of the way through has placed some,
// and the next install finds their records and places the rest.
//
// What was placed is recorded beside the project, not in it: under
// `/.agent/npm/<hash of the project directory>/`, one file per package, named
// after its location, and beside them the plan the last install without a
// lock resolved. A record in `node_modules` would be found by programs
// that list it, and could collide with a package's files. Install never runs
// a package's scripts and never writes `node_modules/.bin`.

import { WorkspacePath, hashText, none, some, toBase64 } from '@fwa/core';
import type { FsError, LayerId, SyncFs } from '@fwa/core';
import { encodeJsonBytes, parseJson, parseJsonBytes } from '@fwa/codec';
import { locationParts, packageRecordCodec, readManifest, rememberedPlanCodec, readTar, scriptNeed, strongestDigest } from '@fwa/npm';
import type { FoundLock, NpmRealmFailure, NpmReply, NpmRequest, PackageRecord, PackageSource, TarContents } from '@fwa/npm';

/** The part of the workspace filesystem install uses. */
interface NpmFs {
  readonly view: (layer: LayerId) => SyncFs;
  /** Makes everything written since the last commit durable, together. */
  readonly commit: () => void;
}

/** Where the records of placed packages live, in every layer. */
export const NPM_RECORDS = '/.agent/npm';

const PIECE = 1 << 20;

const failed = (failure: NpmRealmFailure): NpmReply => ({ kind: 'NpmFailed', failure });
const filesystem = (error: FsError): NpmRealmFailure => ({ kind: 'Filesystem', error });

function path(text: string): WorkspacePath | undefined {
  const parsed = WorkspacePath.parse(text);
  return parsed.ok ? parsed.value : undefined;
}

const NPM_RECORDS_PATH: WorkspacePath = (() => {
  const parsed = path(NPM_RECORDS);
  if (parsed === undefined) throw new Error(`${NPM_RECORDS} is not a workspace path`);
  return parsed;
})();

function inside(directory: WorkspacePath, relative: string): WorkspacePath | undefined {
  return path(directory === WorkspacePath.root ? `/${relative}` : `${directory}/${relative}`);
}

function recordsOf(directory: WorkspacePath): WorkspacePath | undefined {
  return path(`${NPM_RECORDS}/${hashText(directory)}`);
}

function planPath(directory: WorkspacePath): WorkspacePath | undefined {
  return path(`${NPM_RECORDS}/${hashText(directory)}.plan.json`);
}

/** A record's file name: the location's folder names joined by `+`, with `%` for a scope's `/`; no package name holds either. */
function recordName(parts: readonly string[]): string {
  return `${parts.join('+').replace(/\//g, '%')}.json`;
}

function recordPath(directory: WorkspacePath, parts: readonly string[]): WorkspacePath | undefined {
  const records = recordsOf(directory);
  return records === undefined ? undefined : path(`${records}/${recordName(parts)}`);
}

function readAll(view: SyncFs, at: WorkspacePath, size: number): Uint8Array | FsError {
  const out = new Uint8Array(size);
  for (let offset = 0; offset < size; ) {
    const piece = view.read(at, offset, Math.min(PIECE, size - offset));
    if (!piece.ok) return piece.error;
    if (piece.value.length === 0) break;
    out.set(piece.value, offset);
    offset += piece.value.length;
  }
  return out;
}

type TextRead = { readonly kind: 'Absent' } | { readonly kind: 'Text'; readonly text: string } | { readonly kind: 'Failed'; readonly failure: NpmRealmFailure };

function readText(view: SyncFs, at: WorkspacePath, limit: number): TextRead {
  const info = view.stat(at);
  if (!info.ok) return info.error.kind === 'NotFound' ? { kind: 'Absent' } : { kind: 'Failed', failure: filesystem(info.error) };
  if (info.value.kind !== 'File') return { kind: 'Absent' };
  if (info.value.size > limit) return { kind: 'Failed', failure: { kind: 'FileTooLarge', path: at, size: info.value.size, limit } };
  const bytes = readAll(view, at, info.value.size);
  if (!(bytes instanceof Uint8Array)) return { kind: 'Failed', failure: filesystem(bytes) };
  return { kind: 'Text', text: new TextDecoder().decode(bytes) };
}

function survey(fs: NpmFs, request: Extract<NpmRequest, { kind: 'Survey' }>): NpmReply {
  const view = fs.view(request.layer);
  const { directory } = request;
  const info = view.stat(directory);
  if (!info.ok || info.value.kind !== 'Directory') return failed({ kind: 'NotADirectory', directory });
  const manifestPath = inside(directory, 'package.json');
  if (manifestPath === undefined) return failed({ kind: 'NotADirectory', directory });
  const manifest = readText(view, manifestPath, request.maxFileBytes);
  if (manifest.kind === 'Failed') return failed(manifest.failure);
  let lock: FoundLock | undefined;
  for (const file of ['npm-shrinkwrap.json', 'package-lock.json'] as const) {
    const at = inside(directory, file);
    if (at === undefined) continue;
    const read = readText(view, at, request.maxFileBytes);
    if (read.kind === 'Failed') return failed(read.failure);
    if (read.kind === 'Text') {
      lock = { file, text: read.text };
      break;
    }
  }
  const installed: PackageRecord[] = [];
  const stale: string[] = [];
  const unreadable: string[] = [];
  const records = recordsOf(directory);
  const listed = records === undefined ? undefined : view.list(records);
  if (listed !== undefined && listed.ok) {
    for (const entry of listed.value) {
      if (entry.kind !== 'File' || !entry.path.endsWith('.json')) continue;
      const bytes = readAll(view, entry.path, entry.size);
      const parsed = bytes instanceof Uint8Array ? parseJsonBytes(packageRecordCodec, bytes) : undefined;
      const parts = parsed?.ok === true ? locationParts(parsed.value.location) : none;
      if (parsed === undefined || !parsed.ok || parts.kind === 'None' || parsed.value.directory !== directory || recordPath(directory, parts.value) !== entry.path) {
        unreadable.push(entry.path);
        continue;
      }
      // A record whose package is gone (removed by hand) is no longer installed; it is given back so it can be taken out.
      const placed = inside(directory, parsed.value.location);
      if (placed !== undefined && view.stat(placed).ok) installed.push(parsed.value);
      else stale.push(parsed.value.location);
    }
  }
  // A plan that cannot be read is no plan: the next install resolves again, and keeps what it resolved in its place.
  const planAt = planPath(directory);
  const planText = planAt === undefined ? undefined : readText(view, planAt, request.maxFileBytes);
  const remembered = planText?.kind === 'Text' ? parseJson(rememberedPlanCodec, planText.text) : undefined;
  return {
    kind: 'Surveyed',
    manifest: manifest.kind === 'Text' ? some(manifest.text) : none,
    lock: lock === undefined ? none : some(lock),
    installed,
    stale,
    unreadable,
    remembered: remembered !== undefined && remembered.ok ? some(remembered.value) : none,
  };
}

/**
 * Removes a directory and all it holds. The records of packages nested in it,
 * at locations of the same project, go with them.
 */
function removeTree(view: SyncFs, directory: WorkspacePath, at: WorkspacePath, relative: string): FsError | undefined {
  const info = view.stat(at);
  if (!info.ok) return info.error.kind === 'NotFound' ? undefined : info.error;
  if (info.value.kind === 'Directory') {
    const listed = view.list(at);
    if (!listed.ok) return listed.error;
    for (const entry of listed.value) {
      const name = entry.path.slice(entry.path.lastIndexOf('/') + 1);
      const failure = removeTree(view, directory, entry.path, `${relative}/${name}`);
      if (failure !== undefined) return failure;
    }
    const parts = locationParts(relative);
    const record = parts.kind === 'Some' ? recordPath(directory, parts.value) : undefined;
    if (record !== undefined) {
      const gone = view.remove(record);
      if (!gone.ok && gone.error.kind !== 'NotFound') return gone.error;
    }
  }
  const removed = view.remove(at);
  return removed.ok || removed.error.kind === 'NotFound' ? undefined : removed.error;
}

const ALGORITHMS = { sha512: 'SHA-512', sha384: 'SHA-384', sha256: 'SHA-256', sha1: 'SHA-1' } as const;

async function integrityHolds(bytes: Uint8Array, integrity: string): Promise<boolean> {
  const digest = strongestDigest(integrity);
  if (digest.kind === 'None') return false;
  const found = new Uint8Array(await crypto.subtle.digest(ALGORITHMS[digest.value.algorithm], new Uint8Array(bytes)));
  return toBase64(found) === digest.value.digest;
}

type Gunzipped = { readonly kind: 'Bytes'; readonly bytes: Uint8Array } | { readonly kind: 'TooLarge' } | { readonly kind: 'Corrupt'; readonly detail: string };

/** Decompresses a gzip stream, never holding more than `limit` bytes of its output. */
async function gunzip(data: Uint8Array, limit: number): Promise<Gunzipped> {
  const reader = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.length;
      if (total > limit) {
        await reader.cancel();
        return { kind: 'TooLarge' };
      }
      parts.push(chunk.value);
    }
  } catch (cause) {
    return { kind: 'Corrupt', detail: cause instanceof Error ? cause.message : 'it is not a gzip stream' };
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return { kind: 'Bytes', bytes: out };
}

async function place(fs: NpmFs, request: Extract<NpmRequest, { kind: 'Place' }>): Promise<NpmReply> {
  const { source } = request;
  const { directory, location } = source;
  const parts = locationParts(location);
  const target = inside(directory, location);
  const recordAt = parts.kind === 'Some' ? recordPath(directory, parts.value) : undefined;
  if (parts.kind === 'None' || target === undefined || recordAt === undefined) return failed({ kind: 'BadLocation', location });
  // Checked before the first write, so a wrong tarball leaves no trace at all.
  if (!(await integrityHolds(request.tarball, source.integrity))) return failed({ kind: 'IntegrityMismatch', location, integrity: source.integrity });
  const unzipped = await gunzip(request.tarball, request.maxUnpackedBytes);
  if (unzipped.kind === 'TooLarge') return failed({ kind: 'UnpackedTooLarge', location, limit: request.maxUnpackedBytes });
  if (unzipped.kind === 'Corrupt') return failed({ kind: 'BadArchive', location, detail: unzipped.detail });
  const read = readTar(unzipped.bytes);
  if (!read.ok) {
    const detail = read.error.kind === 'Truncated' ? 'the archive ends part of the way through an entry' : read.error.kind === 'BadHeader' ? `a header at byte ${read.error.offset}: ${read.error.detail}` : `an entry is named ${read.error.name}, which leaves the package's directory`;
    return failed({ kind: 'BadArchive', location, detail });
  }
  return write(fs, request.layer, source, target, recordAt, read.value);
}

/** The synchronous part of placing a package: nothing else runs on the layer between its first write and its commit. */
function write(fs: NpmFs, layer: LayerId, source: PackageSource, target: WorkspacePath, recordAt: WorkspacePath, contents: TarContents): NpmReply {
  const view = fs.view(layer);
  const { directory, location } = source;
  const directories = new Set<string>();
  const files: { readonly at: WorkspacePath; readonly executable: boolean; readonly content: Uint8Array }[] = [];
  const bad = (name: string): NpmReply => failed({ kind: 'BadArchive', location, detail: `the entry ${name.slice(0, 200)} cannot be a path of the workspace` });
  for (const name of contents.directories) directories.add(name);
  for (const file of contents.files) {
    const at = path(`${target}/${file.path}`);
    if (at === undefined) return bad(file.path);
    for (let slash = file.path.indexOf('/'); slash >= 0; slash = file.path.indexOf('/', slash + 1)) directories.add(file.path.slice(0, slash));
    files.push({ at, executable: file.executable, content: file.content });
  }
  const made: WorkspacePath[] = [];
  for (const name of [...directories].sort()) {
    const at = path(`${target}/${name}`);
    if (at === undefined) return bad(name);
    // A file and a directory of the same name: the archive cannot be written as it is.
    if (contents.files.some((file) => file.path === name)) return bad(name);
    made.push(at);
  }

  // What is at the target already must be an earlier install's, which this one replaces.
  const existing = view.stat(target);
  const replacing = existing.ok;
  if (replacing && !view.stat(recordAt).ok) return failed({ kind: 'NotPlacedHere', path: target });

  const created: WorkspacePath[] = [];
  const undo = (failure: NpmRealmFailure): NpmReply => {
    for (const at of created.reverse()) view.remove(at);
    // What was replaced is gone with its record, so the layer says the package is not installed.
    if (replacing) view.remove(recordAt);
    fs.commit();
    return failed(failure);
  };
  if (replacing) {
    const removed = removeTree(view, directory, target, location);
    if (removed !== undefined) return undo(filesystem(removed));
  }
  const ancestors: WorkspacePath[] = [];
  for (let up = WorkspacePath.parent(target); up !== WorkspacePath.root && !view.stat(up).ok; up = WorkspacePath.parent(up)) ancestors.unshift(up);
  for (const at of [...ancestors, target, ...made]) {
    const done = view.makeDirectory(at, 0o755);
    if (!done.ok) return undo(filesystem(done.error));
    created.push(at);
  }
  let bytes = 0;
  for (const file of files) {
    const done = view.create(file.at, file.executable ? 0o755 : 0o644);
    if (!done.ok) return undo(filesystem(done.error));
    created.push(file.at);
    for (let at = 0; at < file.content.length; at += PIECE) {
      // A copy: the content points into the whole archive, and the filesystem may keep what it is given.
      const written = view.write(file.at, at, file.content.slice(at, at + PIECE));
      if (!written.ok) return undo(filesystem(written.error));
    }
    bytes += file.content.length;
  }

  // Its own package.json says which install scripts it has and which executables it declares; neither is acted on.
  const manifestFile = contents.files.find((file) => file.path === 'package.json');
  const manifestText = manifestFile === undefined ? undefined : decodeUtf8(manifestFile.content);
  const manifest = manifestText === undefined ? undefined : readManifest(manifestText);
  const own = manifest !== undefined && manifest.ok ? manifest.value : undefined;
  const record: PackageRecord = {
    ...source,
    files: files.length,
    bytes,
    scripts: scriptNeed(own, contents.files.some((file) => file.path === 'binding.gyp')),
    bin: own === undefined ? [] : own.bin,
    bundled: bundledLocations(location, contents),
  };
  const records = recordsOf(directory);
  if (records === undefined) return undo({ kind: 'BadLocation', location });
  for (const at of [WorkspacePath.parent(NPM_RECORDS_PATH), NPM_RECORDS_PATH, records]) {
    const done = view.makeDirectory(at, 0o755);
    if (!done.ok && done.error.kind !== 'AlreadyExists') return undo(filesystem(done.error));
  }
  const recorded = writeFile(view, recordAt, encodeJsonBytes(packageRecordCodec, record));
  if (recorded !== undefined) return undo(filesystem(recorded));
  fs.commit();

  return { kind: 'Placed', record, skipped: contents.skipped };
}

/**
 * The packages a tarball holds in its own `node_modules`: each folder there
 * with a `package.json`, as npm finds a bundle once it is unpacked. What is
 * nested in them comes with them.
 */
function bundledLocations(location: string, contents: TarContents): readonly string[] {
  const out = new Set<string>();
  for (const file of contents.files) {
    const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(file.path);
    const folder = match?.[1];
    if (folder === undefined) continue;
    const at = `${location}/node_modules/${folder}`;
    if (locationParts(at).kind === 'Some') out.add(at);
  }
  return [...out].sort();
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function writeFile(view: SyncFs, at: WorkspacePath, bytes: Uint8Array): FsError | undefined {
  const created = view.create(at, 0o644);
  if (!created.ok && created.error.kind !== 'AlreadyExists') return created.error;
  const emptied = view.truncate(at, 0);
  if (!emptied.ok) return emptied.error;
  for (let offset = 0; offset < bytes.length; offset += PIECE) {
    const written = view.write(at, offset, bytes.subarray(offset, offset + PIECE));
    if (!written.ok) return written.error;
  }
  return undefined;
}

function remove(fs: NpmFs, request: Extract<NpmRequest, { kind: 'Remove' }>): NpmReply {
  const view = fs.view(request.layer);
  const { directory, location } = request;
  const parts = locationParts(location);
  const target = inside(directory, location);
  const recordAt = parts.kind === 'Some' ? recordPath(directory, parts.value) : undefined;
  if (parts.kind === 'None' || target === undefined || recordAt === undefined) return failed({ kind: 'BadLocation', location });
  const present = view.stat(target).ok;
  const recorded = view.stat(recordAt).ok;
  if (!recorded) return present ? failed({ kind: 'NotRecorded', location }) : { kind: 'Removed' };
  const removed = removeTree(view, directory, target, location);
  if (removed !== undefined) {
    // Part of the package may be gone: the record goes too, and what is left is no install's.
    view.remove(recordAt);
    fs.commit();
    return failed(filesystem(removed));
  }
  const gone = view.remove(recordAt);
  if (!gone.ok && gone.error.kind !== 'NotFound') return failed(filesystem(gone.error));
  fs.commit();
  return { kind: 'Removed' };
}

function remember(fs: NpmFs, request: Extract<NpmRequest, { kind: 'Remember' }>): NpmReply {
  const view = fs.view(request.layer);
  const at = planPath(request.directory);
  if (at === undefined) return failed({ kind: 'NotADirectory', directory: request.directory });
  for (const directory of [WorkspacePath.parent(NPM_RECORDS_PATH), NPM_RECORDS_PATH]) {
    const done = view.makeDirectory(directory, 0o755);
    if (!done.ok && done.error.kind !== 'AlreadyExists') return failed(filesystem(done.error));
  }
  const written = writeFile(view, at, encodeJsonBytes(rememberedPlanCodec, request.remembered));
  if (written !== undefined) {
    // A plan written in part would not parse; it goes, and the next install resolves again.
    view.remove(at);
    fs.commit();
    return failed(filesystem(written));
  }
  fs.commit();
  return { kind: 'Remembered' };
}

/** Handles one request. Exceptions are bugs; the caller ends the realm on one, which loses what was not committed. */
export async function handleNpm(fs: NpmFs, request: NpmRequest): Promise<NpmReply> {
  switch (request.kind) {
    case 'Survey':
      return survey(fs, request);
    case 'Place':
      return place(fs, request);
    case 'Remove':
      return remove(fs, request);
    case 'Remember':
      return remember(fs, request);
  }
}
