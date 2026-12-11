// The agent-side half of package installation (S10): resolve what was asked
// for, with what it depends on, against the interpreter's lock file and, for
// what that does not have, a package index; download each wheel through the
// egress proxy, check its hash, and hand it to the workspace to unpack. A
// checkout in the workspace can be installed as editable. Nothing here is
// decided by a model beyond the requirements and the directories.
//
// Resolution is greedy: each package gets the first version that satisfies
// the first requirement that names it, a lock file package when one does, and
// a later requirement that version does not satisfy is an error, not a reason
// to look again. Nothing is unpacked until everything has been resolved and
// downloaded.

import { Count, Sha256, WorkspacePath, describeFsError, err, hashBytes, none, ok, some, textPayload, utf8Decode } from '@fwa/core';
import type { LayerId, Option, PackageFileAccess, PackageSource, Result, WheelTarget } from '@fwa/core';
import { EgressDeniedError, EgressTransportError } from '@fwa/egress';
import {
  PYODIDE_MARKERS,
  PYODIDE_PINS,
  SIMPLE_JSON,
  WHEEL_MARKER_DIRECTORY,
  WORKSPACE_MOUNT,
  applies,
  chooseWheel,
  describeNoCandidate,
  editableWheel,
  extractZipEntry,
  formatVersion,
  normalizePackageName,
  parseCoreMetadata,
  parseProjectPage,
  parseRequirement,
  parseSpecifierSet,
  parseVersion,
  parseWheelName,
  readEditableProject,
  readZipDirectory,
  satisfies,
  versionFileText,
  versionFromControl,
  versionInFile,
} from '@fwa/python/install';
import type { CoreMetadata, EditableProject, LockPackage, PyodideLock, Requirement, Version } from '@fwa/python/install';
import type { InstalledPackage, PackageInstallRequest, PackageInstaller, Workspace } from '@fwa/ports';
import type { PackageIndex } from '../config/config.ts';

/** A compiled package built into a deployment, as the lock file names its wheel (7.2). */
export interface BundledWheel {
  readonly name: string;
  readonly version: string;
  readonly fileName: string;
}

/**
 * Where a host gets compiled Python packages from (7.2): installed at run
 * time like any other, or, where the platform compiles nothing at run time
 * (Cloudflare), only the ones built into the deployment.
 */
export type CompiledPackages = { readonly kind: 'AtRunTime' } | { readonly kind: 'Bundled'; readonly wheels: readonly BundledWheel[] };

/** Whether a wheel holds compiled code: its platform tag is not `any`. */
export function isCompiledWheel(fileName: string): boolean {
  return !fileName.endsWith('-any.whl');
}

export interface WheelInstallerOptions {
  /** Reads the interpreter's lock file for each installation; it throws if the file no longer parses. */
  readonly lock: () => Promise<PyodideLock>;
  readonly compiled: CompiledPackages;
  /** Where the lock file's wheels are served from, ending with "/"; a wheel's address is this followed by its file name. */
  readonly baseUrl: string;
  /** Where pure-Python wheels of packages the lock file does not have come from, if anywhere. */
  readonly index: PackageIndex;
  readonly workspace: Workspace;
  /** Where installed packages live, inside every layer. */
  readonly sitePackages: WorkspacePath;
  /** The directory a Python program sees as `/workspace` (workingDirectory); an editable checkout must be inside it. */
  readonly workspaceMount: WorkspacePath;
}

/** A package chosen for this install. */
interface Planned {
  readonly key: string;
  readonly name: string;
  readonly version: Version;
  readonly fileName: string;
  readonly sha256: Sha256;
  readonly target: WheelTarget;
  readonly source: PackageSource;
  /** The wheel to unpack; none when it is already in the layer. */
  readonly wheel: Option<Uint8Array>;
  /** Its own requirements; for a lock file package, its dependencies there as well. */
  readonly metadata: CoreMetadata | undefined;
  readonly lockDepends: readonly string[];
  /** Who asked for it first, for messages. */
  readonly requiredBy: string;
  readonly extras: Set<string>;
  readonly dependsOn: Set<string>;
  /** For an editable install: the version file to write into the checkout, and its text. */
  readonly versionFile: Option<{ readonly path: WorkspacePath; readonly text: string }>;
}

/** What the layer has installed, by its records. */
interface Installed {
  readonly fileName: string;
  readonly version: Version | undefined;
}

interface Wanted {
  readonly requirement: Requirement;
  /** The normalised name of the package that needs it; none when it was asked for. */
  readonly by: string | undefined;
}

const ONE: Count = (() => {
  const one = 1;
  if (Count.is(one)) return one;
  throw new Error('one is not a count');
})();

const PYTHON: Version = (() => {
  const parsed = parseVersion(PYODIDE_PINS.python);
  if (!parsed.ok) throw new Error(`the pinned Python version does not parse: ${parsed.error}`);
  return parsed.value;
})();

function describeFetchError(name: string, cause: unknown): Result<never, string> {
  if (cause instanceof EgressDeniedError || cause instanceof EgressTransportError) return err(`${name}: ${cause.message}`);
  throw cause;
}

async function fetchBytes(name: string, url: string, fetch: typeof globalThis.fetch, headers: Record<string, string>): Promise<Result<{ readonly status: number; readonly bytes: Uint8Array }, string>> {
  try {
    const response = await fetch(url, { method: 'GET', headers });
    if (!response.ok) {
      await response.body?.cancel();
      return ok({ status: response.status, bytes: new Uint8Array() });
    }
    return ok({ status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) });
  } catch (cause) {
    return describeFetchError(name, cause);
  }
}

async function download(name: string, url: string, sha256: Sha256, from: string, fetch: typeof globalThis.fetch): Promise<Result<Uint8Array, string>> {
  const fetched = await fetchBytes(name, url, fetch, {});
  if (!fetched.ok) return fetched;
  if (fetched.value.status !== 200) return err(`${name}: ${url} answered ${fetched.value.status}`);
  const found = hashBytes(fetched.value.bytes);
  // Checked here as well as where it is unpacked: a wrong wheel never crosses into the sandbox process.
  if (found !== sha256) return err(`${name}: the downloaded wheel's hash is ${found}, and ${from} says ${sha256}`);
  return ok(fetched.value.bytes);
}

/** The `METADATA` of a wheel: the one `.dist-info/METADATA` at its top, or none when it has none. */
async function wheelMetadata(name: string, wheel: Uint8Array): Promise<Result<CoreMetadata | undefined, string>> {
  const directory = readZipDirectory(wheel);
  if (!directory.ok) return err(`${name}: the wheel is not a readable archive (${directory.error.kind})`);
  const entries = directory.value.filter((entry) => /^[^/]+\.dist-info\/METADATA$/.test(entry.name));
  const [entry] = entries;
  if (entries.length > 1) return err(`${name}: the wheel has ${entries.length} .dist-info/METADATA files, and should have one`);
  if (entry === undefined) return ok(undefined);
  const pieces: Uint8Array[] = [];
  const extracted = await extractZipEntry<never>(wheel, entry, (piece) => {
    pieces.push(piece.slice());
    return ok(true);
  });
  if (!extracted.ok) return err(`${name}: the wheel's METADATA cannot be read (${extracted.error.kind})`);
  const bytes = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let at = 0;
  for (const piece of pieces) {
    bytes.set(piece, at);
    at += piece.length;
  }
  return metadataOf(name, bytes);
}

function metadataOf(name: string, bytes: Uint8Array): Result<CoreMetadata, string> {
  const text = utf8Decode(bytes);
  if (text.kind !== 'Text') return err(`${name}: its METADATA is not UTF-8`);
  const parsed = parseCoreMetadata(text.text);
  return parsed.ok ? parsed : err(`${name}: ${parsed.error}`);
}

function recordText(name: string, version: string, sha256: Sha256, source: PackageSource): string {
  const where = source.kind === 'Editable' ? `editable ${source.directory}` : `${source.kind === 'Lock' ? 'lock' : 'index'} ${source.url}`;
  return `name: ${name}\nversion: ${version}\nsha256: ${sha256}\nsource: ${where}\n`;
}

/** Where an installed wheel came from, by its record: an empty one is an install from the lock file from before records said so. */
function sourceOfRecord(record: string, fileName: string, baseUrl: string): Result<PackageSource, string> {
  if (record === '') return ok({ kind: 'Lock', url: `${baseUrl}${fileName}` });
  const line = /^source: (lock|index|editable) (.+)$/m.exec(record);
  if (line === null) return err(`the record of ${fileName} in this layer does not say where it came from`);
  const [, kind = '', where = ''] = line;
  if (kind === 'lock') return ok({ kind: 'Lock', url: where });
  if (kind === 'index') return ok({ kind: 'Index', url: where });
  const directory = WorkspacePath.parse(where);
  if (!directory.ok) return err(`the record of ${fileName} names a checkout that is not a path: ${where}`);
  return ok({ kind: 'Editable', directory: directory.value, paths: [], wrote: none });
}

function joinPath(directory: WorkspacePath, relative: string): Result<WorkspacePath, string> {
  if (relative === '') return ok(directory);
  const resolved = WorkspacePath.resolve(directory, relative);
  return resolved.ok ? ok(resolved.value) : err(`${relative} is not a path inside ${directory}`);
}

export function createWheelInstaller(options: WheelInstallerOptions): PackageInstaller {
  const { lock, workspace, sitePackages } = options;
  // The configuration is checked for this (pythonWheels); an address without it is a caller's mistake.
  if (!options.baseUrl.endsWith('/')) throw new Error(`the wheels' base address must end with "/": ${options.baseUrl}`);
  const index = options.index;
  if (index.kind === 'Simple' && (!index.url.endsWith('/') || !index.filesUrl.endsWith('/'))) throw new Error(`the package index's addresses must end with "/": ${index.url}, ${index.filesUrl}`);
  const baseUrl = options.baseUrl;

  /** Where a program sees a path of the workspace, if it sees it at all. */
  const seenAs = (path: WorkspacePath): Result<string, string> => {
    const mount = options.workspaceMount;
    if (!WorkspacePath.within(path, mount)) return err(`${path} is outside ${mount}, which a Python program sees as ${WORKSPACE_MOUNT}, so an editable install there would not be found`);
    return ok(`${WORKSPACE_MOUNT}${mount === WorkspacePath.root ? path : path.slice(mount.length)}`.replace(/\/$/, ''));
  };

  const markers = (): Result<WorkspacePath, string> => {
    const path = WorkspacePath.resolve(sitePackages, WHEEL_MARKER_DIRECTORY);
    return path.ok ? ok(path.value) : err('the directory of install records is not a path');
  };

  const readFile = async (layer: LayerId, path: WorkspacePath): Promise<Result<Option<Uint8Array>, string>> => {
    const reply = await workspace.fs({ kind: 'Read', layer, path, range: { kind: 'Whole' } });
    if (reply.kind === 'ReadDone') return ok(some(reply.content.bytes));
    if (reply.kind === 'FsFailed' && reply.error.kind === 'NotFound') return ok(none);
    return err(`${path}: ${reply.kind === 'FsFailed' ? describeFsError(reply.error) : `unexpected reply ${reply.kind}`}`);
  };

  const readText = async (layer: LayerId, path: WorkspacePath): Promise<Result<Option<string>, string>> => {
    const read = await readFile(layer, path);
    if (!read.ok || read.value.kind === 'None') return read.ok ? ok(none) : read;
    const text = utf8Decode(read.value.value);
    return text.kind === 'Text' ? ok(some(text.text)) : err(`${path} is not UTF-8 text`);
  };

  /** The records in the layer: each installed wheel's file name, and its version where the name is a wheel's. */
  const installedIn = async (layer: LayerId): Promise<Result<{ readonly byKey: Map<string, Installed>; readonly files: Set<string> }, string>> => {
    const directory = markers();
    if (!directory.ok) return directory;
    const reply = await workspace.fs({ kind: 'List', layer, path: directory.value, depth: ONE });
    const byKey = new Map<string, Installed>();
    const files = new Set<string>();
    if (reply.kind === 'FsFailed' && reply.error.kind === 'NotFound') return ok({ byKey, files });
    if (reply.kind !== 'Listed') return err(`${directory.value}: ${reply.kind === 'FsFailed' ? describeFsError(reply.error) : `unexpected reply ${reply.kind}`}`);
    for (const entry of reply.entries) {
      const fileName = WorkspacePath.base(entry.path);
      if (entry.kind !== 'File' || fileName.endsWith('.partial')) continue;
      files.add(fileName);
      const wheel = parseWheelName(fileName);
      if (!wheel.ok) continue;
      const version = parseVersion(wheel.value.version.replace(/_/g, '-'));
      byKey.set(wheel.value.key, { fileName, version: version.ok ? version.value : undefined });
    }
    return ok({ byKey, files });
  };

  /** The requirements of a checkout's `pyproject.toml`, the wheel that installs it as editable, and the version file it gets. */
  const planEditable = async (
    request: PackageInstallRequest,
    directory: WorkspacePath,
    extras: readonly string[],
  ): Promise<Result<{ readonly project: EditableProject; readonly planned: Omit<Planned, 'requiredBy' | 'extras' | 'dependsOn'> }, string>> => {
    const where = (relative: string): Result<WorkspacePath, string> => joinPath(directory, relative);
    const readChecked = async (path: WorkspacePath): Promise<Result<Option<string>, string>> => {
      const allowed = request.access.read(path);
      if (!allowed.ok) return err(`${directory}: ${allowed.error}`);
      return readText(request.layer, path);
    };
    const pyprojectPath = where('pyproject.toml');
    if (!pyprojectPath.ok) return pyprojectPath;
    const pyproject = await readChecked(pyprojectPath.value);
    if (!pyproject.ok) return pyproject;
    if (pyproject.value.kind === 'None') return err(`${directory} has no pyproject.toml; an editable install reads the project's name, version and dependencies from it`);
    const project = readEditableProject(pyproject.value.value);
    if (!project.ok) return err(`${directory}: ${project.error}`);
    const name = project.value.name;
    const requiresPython = project.value.requiresPython;
    if (requiresPython !== undefined) {
      const set = parseSpecifierSet(requiresPython);
      if (!set.ok) return err(`${name}: requires-python "${requiresPython}" does not parse: ${set.error}`);
      if (!satisfies(set.value, PYTHON, true)) return err(`${name} requires Python ${requiresPython}, and this interpreter is ${PYODIDE_PINS.python}`);
    }

    // Its version, and the commit it is at, as its build backend would find them.
    let version: string;
    let commit: string | undefined;
    const source = project.value.version;
    if (source.kind === 'Static') version = source.version;
    else if (source.kind === 'VersionControl') {
      const origin = await workspace.git({ kind: 'Origin', layer: request.layer, directory });
      // A checkout git_fetch did not write has no record of its commit: the backend's fallback stands.
      commit = origin.kind === 'OriginFound' ? origin.commit : undefined;
      version = versionFromControl(source, commit);
    } else {
      let found: string | undefined;
      for (const candidate of source.paths) {
        const path = where(candidate);
        if (!path.ok) return path;
        const text = await readChecked(path.value);
        if (!text.ok) return text;
        if (text.value.kind === 'None') continue;
        const read = versionInFile(text.value.value, source.form);
        if (!read.ok) return err(`${name}: its version is read from ${path.value}, and ${read.error}`);
        found = read.value;
        break;
      }
      if (found === undefined) return err(`${name}: its version is read from a file, and none of ${source.paths.join(', ')} is in ${directory}`);
      version = found;
    }

    // The directories that hold its packages go on sys.path.
    let roots = project.value.roots;
    if (roots === undefined) {
      const src = where('src');
      if (!src.ok) return src;
      const statted = await workspace.fs({ kind: 'Stat', layer: request.layer, path: src.value });
      roots = statted.kind === 'Statted' && statted.info.kind === 'Directory' ? ['src'] : [''];
    }
    const paths: string[] = [];
    for (const root of roots) {
      const path = where(root);
      if (!path.ok) return path;
      const seen = seenAs(path.value);
      if (!seen.ok) return seen;
      paths.push(seen.value);
    }

    let versionFile: Option<{ readonly path: WorkspacePath; readonly text: string }> = none;
    if (project.value.versionFile !== undefined) {
      const path = where(project.value.versionFile.path);
      if (!path.ok) return path;
      const allowed = request.access.write(path.value);
      if (!allowed.ok) return err(`${name}: its build writes ${path.value}, and ${allowed.error}`);
      versionFile = some({ path: path.value, text: versionFileText(project.value.versionFile, version, commit) });
    }

    const checkout = seenAs(directory);
    if (!checkout.ok) return checkout;
    const wheel = editableWheel(project.value, version, paths, checkout.value);
    if (!wheel.ok) return wheel;
    const parsedVersion = parseVersion(wheel.value.version);
    if (!parsedVersion.ok) return err(`${name}: ${parsedVersion.error}`);
    const sha256 = hashBytes(wheel.value.bytes);
    const metadata = await wheelMetadata(name, wheel.value.bytes);
    if (!metadata.ok) return metadata;
    if (metadata.value === undefined) throw new Error('an editable wheel was made without its METADATA');
    for (const extra of extras) {
      if (!project.value.extras.has(extra) && ![...project.value.extras.keys()].some((known) => normalizePackageName(known) === extra)) return err(`${name} has no extra called ${extra}`);
    }
    return ok({
      project: project.value,
      planned: {
        key: normalizePackageName(name),
        name,
        version: parsedVersion.value,
        fileName: wheel.value.fileName,
        sha256,
        target: 'SitePackages',
        source: { kind: 'Editable', directory, paths, wrote: versionFile.kind === 'Some' ? some(versionFile.value.path) : none },
        wheel: some(wheel.value.bytes),
        metadata: metadata.value,
        lockDepends: [],
        versionFile,
      },
    });
  };

  const install = async (request: PackageInstallRequest): Promise<Result<readonly InstalledPackage[], string>> => {
    const { layer, fetch } = request;
    const lockFile = await lock();
    const layerState = await installedIn(layer);
    if (!layerState.ok) return layerState;
    const { byKey: installedByKey, files: installedFiles } = layerState.value;

    const plan = new Map<string, Planned>();
    const order: string[] = [];
    const queue: Wanted[] = [];

    for (const text of request.requirements) {
      const parsed = parseRequirement(text);
      if (!parsed.ok) return err(parsed.error);
      queue.push({ requirement: parsed.value, by: undefined });
    }
    for (const asked of request.editable) {
      const editable = await planEditable(request, asked.directory, asked.extras);
      if (!editable.ok) return editable;
      const planned = editable.value.planned;
      if (plan.has(planned.key)) return err(`${planned.name} is asked for twice`);
      const installed = installedByKey.get(planned.key);
      if (installed !== undefined && installed.fileName !== planned.fileName) {
        return err(`${planned.name}: ${installed.fileName} is already installed in this layer; install does not replace an installed package`);
      }
      // Already installed, it is not unpacked again, and its version file is not written again.
      const fresh = installed === undefined;
      const source = fresh || planned.source.kind !== 'Editable' ? planned.source : { ...planned.source, wrote: none };
      plan.set(planned.key, { ...planned, source, wheel: fresh ? planned.wheel : none, versionFile: fresh ? planned.versionFile : none, requiredBy: 'the request', extras: new Set(), dependsOn: new Set() });
      order.push(planned.key);
      if (request.dependencies) {
        const queued = enqueueFrom(planned.key, asked.extras);
        if (!queued.ok) return queued;
      }
    }

    /** Puts the requirements of a planned package that apply here, for `extras`, on the queue. */
    function enqueueFrom(key: string, extras: readonly string[]): Result<true, string> {
      const planned = plan.get(key);
      if (planned === undefined) return ok(true);
      const fresh = extras.filter((extra) => !planned.extras.has(extra));
      const first = planned.extras.size === 0 && !planned.extras.has('');
      if (!first && fresh.length === 0) return ok(true);
      if (first) {
        planned.extras.add('');
        for (const dependency of planned.lockDepends) {
          const requirement = parseRequirement(dependency);
          if (!requirement.ok) return err(`${planned.name}: the lock file lists a dependency that is not a name: ${dependency}`);
          queue.push({ requirement: requirement.value, by: key });
        }
      }
      for (const extra of fresh) planned.extras.add(extra);
      for (const line of planned.metadata?.requiresDist ?? []) {
        const requirement = parseRequirement(line);
        if (!requirement.ok) return err(`${planned.name}: ${requirement.error}`);
        const applied = applies(requirement.value, PYODIDE_MARKERS, fresh);
        if (!applied.ok) return err(`${planned.name}: the marker of "${line}" cannot be evaluated: ${applied.error}`);
        if (applied.value === 'No' || (applied.value === 'Base' && !first)) continue;
        // A lock file package's own requirements were settled when the lock file was made; of its base ones, only those the lock file has are taken.
        if (planned.source.kind === 'Lock' && applied.value === 'Base' && !lockFile.packages.has(requirement.value.key)) continue;
        queue.push({ requirement: requirement.value, by: key });
      }
      return ok(true);
    }

    const lockSource = (entry: LockPackage): PackageSource => ({ kind: 'Lock', url: `${baseUrl}${entry.fileName}` });

    /** Why a host that compiles no WebAssembly at run time cannot install this wheel, if it cannot (7.2, V10). */
    const notBundled = (key: string, fileName: string, target: LockPackage['target']): string | undefined => {
      const compiled = options.compiled;
      if (compiled.kind !== 'Bundled') return undefined;
      if (target === 'DynamicLibraries') return `package_not_bundled: ${key} is a shared library, and on this host a library must be built into the deployment; packages that need it cannot be installed`;
      if (!isCompiledWheel(fileName) || compiled.wheels.some((wheel) => wheel.fileName === fileName)) return undefined;
      const built = compiled.wheels.length === 0 ? 'none' : compiled.wheels.map((wheel) => `${wheel.name} ${wheel.version}`).join(', ');
      return `package_not_bundled: ${key} is a compiled package, and on this host a compiled package must be built into the deployment, which it was not (it has: ${built})`;
    };

    const choose = async (wanted: Wanted): Promise<Result<Planned, string>> => {
      const { requirement, by } = wanted;
      const requiredBy = by === undefined ? 'the request' : by;
      const who = by === undefined ? '' : `${by} needs ${requirement.text}, and `;
      const entry = lockFile.packages.get(requirement.key);
      const installed = installedByKey.get(requirement.key) ?? (entry !== undefined && installedFiles.has(entry.fileName) ? { fileName: entry.fileName, version: undefined } : undefined);
      if (installed !== undefined) {
        const lockVersion = entry !== undefined && entry.fileName === installed.fileName ? parseVersion(entry.version) : undefined;
        const version = installed.version ?? (lockVersion?.ok ? lockVersion.value : undefined);
        if (version === undefined) return err(`${requirement.key}: the version of ${installed.fileName}, installed in this layer, cannot be read`);
        if (!satisfies(requirement.specifiers, version, true)) {
          return err(`${who}${installed.fileName} is installed in this layer, which is not ${requirement.text}; install does not replace an installed package`);
        }
        const markerPath = WorkspacePath.resolve(sitePackages, `${WHEEL_MARKER_DIRECTORY}/${installed.fileName}`);
        if (!markerPath.ok) return err(`${requirement.key}: its record's name cannot be a path`);
        const record = await readText(layer, markerPath.value);
        if (!record.ok) return record;
        const source = sourceOfRecord(record.value.kind === 'Some' ? record.value.value : '', installed.fileName, baseUrl);
        if (!source.ok) return source;
        const wheelName = parseWheelName(installed.fileName);
        let metadata: CoreMetadata | undefined;
        if (wheelName.ok) {
          const metadataPath = WorkspacePath.resolve(sitePackages, `${wheelName.value.distribution}-${wheelName.value.version}.dist-info/METADATA`);
          if (!metadataPath.ok) return err(`${requirement.key}: its metadata's name cannot be a path`);
          const read = await readFile(layer, metadataPath.value);
          if (!read.ok) return read;
          if (read.value.kind === 'Some') {
            const parsed = metadataOf(requirement.key, read.value.value);
            if (!parsed.ok) return parsed;
            metadata = parsed.value;
          }
        }
        const fromLock = entry !== undefined && entry.fileName === installed.fileName;
        const recorded = Sha256.parse(/^sha256: (\S+)$/m.exec(record.value.kind === 'Some' ? record.value.value : '')?.[1] ?? '');
        let sha256: Sha256;
        if (recorded.ok) sha256 = recorded.value;
        else if (fromLock) sha256 = entry.sha256;
        else return err(`${requirement.key}: the record of ${installed.fileName} in this layer gives no sha256`);
        return ok({
          key: requirement.key,
          name: metadata?.name ?? entry?.name ?? requirement.name,
          version,
          fileName: installed.fileName,
          sha256,
          target: entry?.target ?? 'SitePackages',
          source: source.value,
          wheel: none,
          metadata,
          lockDepends: fromLock ? entry.depends : [],
          requiredBy,
          extras: new Set(),
          dependsOn: new Set(),
          versionFile: none,
        });
      }

      if (entry !== undefined) {
        const lockVersion = parseVersion(entry.version);
        if (lockVersion.ok && satisfies(requirement.specifiers, lockVersion.value, true)) {
          // Refused before it is fetched: the host could not load it.
          const refusal = notBundled(requirement.key, entry.fileName, entry.target);
          if (refusal !== undefined) return err(refusal);
          const wheel = await download(entry.name, `${baseUrl}${entry.fileName}`, entry.sha256, 'the lock file', fetch);
          if (!wheel.ok) return wheel;
          // A shared library's archive has no metadata, and the lock file's list of what a package needs stands where its wheel has none.
          const metadata = await wheelMetadata(entry.name, wheel.value);
          if (!metadata.ok) return metadata;
          return ok({
            key: requirement.key,
            name: entry.name,
            version: lockVersion.value,
            fileName: entry.fileName,
            sha256: entry.sha256,
            target: entry.target,
            source: lockSource(entry),
            wheel: some(wheel.value),
            metadata: metadata.value,
            lockDepends: entry.depends,
            requiredBy,
            extras: new Set(),
            dependsOn: new Set(),
            versionFile: none,
          });
        }
        if (index.kind === 'None') return err(`${who}this interpreter's package list has ${entry.name} ${entry.version} only, and no package index is configured (pythonWheels.index is None)`);
      }

      if (index.kind === 'None') {
        return err(`index_not_configured: ${who}${requirement.key} is not in this interpreter's package list, and no package index is configured (pythonWheels.index is None), so nothing else can be installed`);
      }
      const pageUrl = `${index.url}${requirement.key}/`;
      const fetched = await fetchBytes(requirement.key, pageUrl, fetch, { Accept: SIMPLE_JSON });
      if (!fetched.ok) return fetched;
      if (fetched.value.status === 404) return err(`${who}the package index has no project called ${requirement.key}`);
      if (fetched.value.status !== 200) return err(`${requirement.key}: ${pageUrl} answered ${fetched.value.status}`);
      const pageText = utf8Decode(fetched.value.bytes);
      if (pageText.kind !== 'Text') return err(`${requirement.key}: the package index's page is not UTF-8`);
      const page = parseProjectPage(pageText.text);
      if (!page.ok) return err(`${requirement.key}: the package index's page is not the simple API in JSON (PEP 691): ${page.error.path}: expected ${page.error.expected}`);
      const chosen = chooseWheel(page.value, requirement.specifiers, { python: PYTHON });
      if (!chosen.ok) return err(`${who}${describeNoCandidate(requirement.name, requirement.specifiers, chosen.error)}`);
      const candidate = chosen.value;
      let fileUrl: URL;
      try {
        fileUrl = new URL(candidate.file.url, pageUrl);
      } catch {
        return err(`${requirement.key}: the package index gives ${candidate.file.url} as the address of ${candidate.file.fileName}, which is not an address`);
      }
      fileUrl.hash = '';
      if (!fileUrl.href.startsWith(index.filesUrl)) {
        return err(`${requirement.key}: the package index keeps ${candidate.file.fileName} at ${fileUrl.href}, outside its files address (pythonWheels.index.filesUrl is ${index.filesUrl})`);
      }
      const wheel = await download(requirement.key, fileUrl.href, candidate.sha256, 'the package index', fetch);
      if (!wheel.ok) return wheel;
      const read = await wheelMetadata(requirement.key, wheel.value);
      if (!read.ok) return read;
      if (read.value === undefined) return err(`${requirement.key}: ${candidate.file.fileName} has no .dist-info/METADATA, so it is not a wheel`);
      const metadata = ok(read.value);
      const metadataVersion = parseVersion(metadata.value.version);
      if (normalizePackageName(metadata.value.name) !== requirement.key || !metadataVersion.ok || formatVersion(metadataVersion.value) !== formatVersion(candidate.version)) {
        return err(`${requirement.key}: ${candidate.file.fileName} says it is ${metadata.value.name} ${metadata.value.version}`);
      }
      return ok({
        key: requirement.key,
        name: metadata.value.name,
        version: candidate.version,
        fileName: candidate.file.fileName,
        sha256: candidate.sha256,
        target: 'SitePackages',
        source: { kind: 'Index', url: fileUrl.href },
        wheel: some(wheel.value),
        metadata: metadata.value,
        lockDepends: [],
        requiredBy,
        extras: new Set(),
        dependsOn: new Set(),
        versionFile: none,
      });
    };

    for (let wanted = queue.shift(); wanted !== undefined; wanted = queue.shift()) {
      const { requirement, by } = wanted;
      // A requirement asked for directly is evaluated with no extra; one a package needs was evaluated when it was queued.
      if (by === undefined && requirement.marker !== undefined) {
        const applied = applies(requirement, PYODIDE_MARKERS, []);
        if (!applied.ok) return err(`${requirement.text}: ${applied.error}`);
        if (applied.value === 'No') continue;
      }
      if (by !== undefined) plan.get(by)?.dependsOn.add(requirement.key);
      let planned = plan.get(requirement.key);
      if (planned === undefined) {
        const chosen = await choose(wanted);
        if (!chosen.ok) return chosen;
        planned = chosen.value;
        plan.set(planned.key, planned);
        if (by === undefined) order.push(planned.key);
      } else if (!satisfies(requirement.specifiers, planned.version, true)) {
        const who = by === undefined ? 'the request asks for' : `${by} needs`;
        return err(`${who} ${requirement.text}, and ${planned.name} ${planned.version.text} was already chosen for ${planned.requiredBy}; install does not look for another version`);
      } else if (by === undefined) {
        order.push(planned.key);
      }
      if (request.dependencies) {
        const queued = enqueueFrom(planned.key, requirement.extras);
        if (!queued.ok) return queued;
      }
    }

    // Each package after what it depends on, in the order they were asked for.
    const sorted: Planned[] = [];
    const visited = new Set<string>();
    const visit = (key: string): void => {
      if (visited.has(key)) return;
      visited.add(key);
      const planned = plan.get(key);
      if (planned === undefined) return;
      for (const dependency of [...planned.dependsOn].sort()) visit(dependency);
      sorted.push(planned);
    };
    for (const key of order) visit(key);

    // Refused before anything is unpacked: a package is installed whole or not at all.
    for (const planned of sorted) {
      const refusal = planned.wheel.kind === 'Some' ? notBundled(planned.key, planned.fileName, planned.target) : undefined;
      if (refusal !== undefined) return err(refusal);
    }

    const reports: InstalledPackage[] = [];
    for (const planned of sorted) {
      const report = { name: planned.source.kind === 'Lock' ? planned.key : planned.name, version: planned.version.text, source: planned.source, fileName: planned.fileName, sha256: planned.sha256 };
      if (planned.wheel.kind === 'None') {
        reports.push({ ...report, state: 'AlreadyInstalled' });
        continue;
      }
      const reply = await workspace.installWheel({
        layer,
        fileName: planned.fileName,
        sha256: planned.sha256,
        target: planned.target,
        wheel: planned.wheel.value,
        record: recordText(planned.name, planned.version.text, planned.sha256, planned.source),
      });
      if (reply.kind === 'InstallFailed') return err(`${report.name}: ${reply.detail}`);
      if (planned.versionFile.kind === 'Some') {
        const file = planned.versionFile.value;
        // Written as the project's build backend writes it when it builds: the checkout is the agent's, so its rules and read-only zones apply.
        const written = await workspace.fs({ kind: 'Write', layer, path: file.path, content: textPayload(file.text), mode: 'CreateOrOverwrite', protected: request.access.protected, guard: { kind: 'Unguarded' } });
        if (written.kind !== 'Written') return err(`${report.name}: its version file ${file.path} could not be written: ${written.kind === 'FsFailed' ? describeFsError(written.error) : written.kind}`);
      }
      reports.push({ ...report, state: reply.kind });
    }
    return ok(reports);
  };
  return { install };
}

