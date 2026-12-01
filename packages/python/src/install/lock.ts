// `pyodide-lock.json`: the list of wheels a Pyodide release provides, with
// their hashes and dependencies. This module parses it into a hand-written
// domain type and resolves a set of requested packages to the wheels to fetch.
// Both are pure. Downloading belongs to the host-side `install` tool (S10).
//
// The wire shape is private to this file (principle 7).

import { boolean, brandedText, fields, list, oneOf, optional, parseJson, parseError, string } from '@fwa/codec';
import type { Codec, ParseError } from '@fwa/codec';
import { err, ok, Sha256 } from '@fwa/core';
import type { Option, Result } from '@fwa/core';

// --- domain ------------------------------------------------------------------

export type LockPackageKind = 'Package' | 'SharedLibrary' | 'CpythonModule' | 'StaticLibrary';

/** Where a wheel is unpacked: `site-packages`, or the directory for shared libraries. */
export type WheelTarget = 'SitePackages' | 'DynamicLibraries';

export interface LockPackage {
  /** The name as the project spells it. */
  readonly name: string;
  readonly version: string;
  /** The wheel's file name, relative to the release's wheel directory. */
  readonly fileName: string;
  readonly sha256: Sha256;
  readonly kind: LockPackageKind;
  readonly target: WheelTarget;
  /** Normalised names of the packages this one needs. */
  readonly depends: readonly string[];
  /** The module names the package provides. */
  readonly imports: readonly string[];
}

export interface LockInfo {
  readonly abiVersion: string;
  readonly arch: string;
  readonly platform: string;
  readonly python: string;
}

export interface PyodideLock {
  readonly info: LockInfo;
  /** Keyed by normalised package name. */
  readonly packages: ReadonlyMap<string, LockPackage>;
}

/** Normalises a package name the way package indexes do: lower case, runs of `-`, `_`, `.` as one `-`. */
export function normalizePackageName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

// --- wire --------------------------------------------------------------------

type WirePackageType = 'package' | 'shared_library' | 'cpython_module' | 'static_library';
type WireInstallDir = 'site' | 'dynlib';

/** A field this program carries no meaning for: accepted, whatever it holds, and dropped. */
type Uninterpreted = 'Uninterpreted';

const uninterpreted: Codec<Uninterpreted> = {
  shape: { kind: 'Unknown' },
  read: () => ok('Uninterpreted'),
  encode: () => '{}',
};

interface WirePackage {
  readonly name: string;
  readonly version: string;
  readonly file_name: string;
  readonly sha256: Sha256;
  readonly package_type: WirePackageType;
  readonly install_dir: WireInstallDir;
  readonly depends: readonly string[];
  readonly imports: readonly string[];
  readonly unvendored_tests: Option<boolean>;
  readonly tool: Option<Uninterpreted>;
}

const wirePackage: Codec<WirePackage> = fields<WirePackage>({
  name: string,
  version: string,
  file_name: string,
  sha256: brandedText(Sha256),
  package_type: oneOf(['package', 'shared_library', 'cpython_module', 'static_library']),
  install_dir: oneOf(['site', 'dynlib']),
  depends: list(string),
  imports: list(string),
  unvendored_tests: optional(boolean),
  tool: optional(uninterpreted),
});

interface WireInfo {
  readonly abi_version: string;
  readonly arch: string;
  readonly platform: string;
  readonly python: string;
  readonly version: Option<string>;
}

const wireInfo: Codec<WireInfo> = fields<WireInfo>({
  abi_version: string,
  arch: string,
  platform: string,
  python: string,
  version: optional(string),
});

function isStructure(input: unknown): input is { readonly [key: string]: unknown } {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

/** A structure whose keys are data: here, package names. */
function mapOf<T>(item: Codec<T>): Codec<ReadonlyMap<string, T>> {
  return {
    shape: { kind: 'Unknown' },
    read: (input, path) => {
      if (!isStructure(input)) return err(parseError(path, 'a structure', input));
      const out = new Map<string, T>();
      for (const key of Object.keys(input)) {
        const parsed = item.read(input[key], `${path}.${key}`);
        if (!parsed.ok) return parsed;
        out.set(key, parsed.value);
      }
      return ok(out);
    },
    encode: (value) => `{${[...value].map(([key, entry]) => `${JSON.stringify(key)}:${item.encode(entry)}`).join(',')}}`,
  };
}

interface WireLock {
  readonly info: WireInfo;
  readonly packages: ReadonlyMap<string, WirePackage>;
  readonly tool: Option<Uninterpreted>;
}

const wireLock: Codec<WireLock> = fields<WireLock>({
  info: wireInfo,
  packages: mapOf(wirePackage),
  tool: optional(uninterpreted),
});

const KINDS: { readonly [wire in WirePackageType]: LockPackageKind } = {
  package: 'Package',
  shared_library: 'SharedLibrary',
  cpython_module: 'CpythonModule',
  static_library: 'StaticLibrary',
};

const TARGETS: { readonly [wire in WireInstallDir]: WheelTarget } = {
  site: 'SitePackages',
  dynlib: 'DynamicLibraries',
};

/** A wheel is fetched by joining its file name to the release's directory, so it must be a bare file name. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** Parses the text of `pyodide-lock.json`. */
export function parsePyodideLock(text: string): Result<PyodideLock, ParseError> {
  const wire = parseJson(wireLock, text);
  if (!wire.ok) return wire;
  const packages = new Map<string, LockPackage>();
  for (const [key, entry] of wire.value.packages) {
    const path = `$.packages.${key}`;
    if (key !== normalizePackageName(key)) return err(parseError(path, 'a normalised package name as the key', key));
    if (!FILE_NAME.test(entry.file_name)) {
      return err(parseError(`${path}.file_name`, 'a bare file name', entry.file_name));
    }
    packages.set(key, {
      name: entry.name,
      version: entry.version,
      fileName: entry.file_name,
      sha256: entry.sha256,
      kind: KINDS[entry.package_type],
      target: TARGETS[entry.install_dir],
      depends: entry.depends.map(normalizePackageName),
      imports: entry.imports,
    });
  }
  const info = wire.value.info;
  return ok({
    info: { abiVersion: info.abi_version, arch: info.arch, platform: info.platform, python: info.python },
    packages,
  });
}

// --- resolution --------------------------------------------------------------

/** One wheel to fetch, verify and unpack. */
export interface WheelPin {
  /** The normalised package name. */
  readonly name: string;
  readonly version: string;
  readonly fileName: string;
  readonly sha256: Sha256;
  readonly target: WheelTarget;
}

export type WheelResolveError = {
  readonly kind: 'UnknownPackage';
  readonly name: string;
  /** The package that listed it as a dependency, or none if it was requested directly. */
  readonly requiredBy: Option<string>;
};

/**
 * The wheels needed for `requested`, with everything they depend on. Each
 * wheel appears once, after the wheels it depends on, and the order depends
 * only on the arguments.
 */
export function resolveWheels(
  lock: PyodideLock,
  requested: readonly string[],
): Result<readonly WheelPin[], WheelResolveError> {
  const out: WheelPin[] = [];
  const seen = new Set<string>();

  const visit = (name: string, requiredBy: Option<string>): Result<true, WheelResolveError> => {
    if (seen.has(name)) return ok(true);
    const entry = lock.packages.get(name);
    if (entry === undefined) return err({ kind: 'UnknownPackage', name, requiredBy });
    seen.add(name);
    for (const dependency of entry.depends) {
      const visited = visit(dependency, { kind: 'Some', value: name });
      if (!visited.ok) return visited;
    }
    out.push({ name, version: entry.version, fileName: entry.fileName, sha256: entry.sha256, target: entry.target });
    return ok(true);
  };

  for (const name of requested) {
    const visited = visit(normalizePackageName(name), { kind: 'None' });
    if (!visited.ok) return visited;
  }
  return ok(out);
}
