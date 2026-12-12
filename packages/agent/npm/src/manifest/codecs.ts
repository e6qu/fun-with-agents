// Reading `package.json`, lock files and packuments. Unlike the codecs of this
// program's own formats, these readers are lenient about what they do not
// use: the files are npm's and the registry's, they carry many fields, and a
// field install does not read must not make it fail. A field install does
// read must have the type npm gives it, or reading fails and says where.
//
// The wire shapes are private to this file (principle 7).

import { parseError, parseJson } from '@fwa/codec';
import type { Codec, ParseError } from '@fwa/codec';
import { err, none, ok, some } from '@fwa/core';
import type { Option, Result } from '@fwa/core';
import { parseVersion } from '../semver/semver.ts';
import type { DependencySpec, Lock, LockEntry, LockRoot, Manifest, Packument, PublishedVersion, Script } from './model.ts';

type Structure = { readonly [key: string]: unknown };

/** Any JSON value, looked at by the readers below. */
const anything: Codec<unknown> = {
  shape: { kind: 'Unknown' },
  read: (input) => ok(input),
  encode: (value) => JSON.stringify(value) ?? 'null',
};

function isStructure(input: unknown): input is Structure {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function structure(input: unknown, path: string): Result<Structure, ParseError> {
  return isStructure(input) ? ok(input) : err(parseError(path, 'a structure', input));
}

function optionalText(from: Structure, key: string, path: string): Result<Option<string>, ParseError> {
  const value = from[key];
  if (value === undefined || value === null) return ok(none);
  return typeof value === 'string' ? ok(some(value)) : err(parseError(`${path}.${key}`, 'text', value));
}

function flag(from: Structure, key: string, path: string): Result<boolean, ParseError> {
  const value = from[key];
  if (value === undefined || value === null) return ok(false);
  return typeof value === 'boolean' ? ok(value) : err(parseError(`${path}.${key}`, 'true or false', value));
}

/** A structure of text values, such as `dependencies`, in its own order. */
function specs(from: Structure, key: string, path: string): Result<readonly DependencySpec[], ParseError> {
  const value = from[key];
  if (value === undefined || value === null) return ok([]);
  const found = structure(value, `${path}.${key}`);
  if (!found.ok) return found;
  const out: DependencySpec[] = [];
  for (const name of Object.keys(found.value)) {
    const spec = found.value[name];
    if (typeof spec !== 'string') return err(parseError(`${path}.${key}.${name}`, 'text', spec));
    out.push({ name, spec });
  }
  return ok(out);
}

/** `os` and `cpu`: a list of text, or one text. */
function platforms(from: Structure, key: string, path: string): Result<readonly string[], ParseError> {
  const value = from[key];
  if (value === undefined || value === null) return ok([]);
  if (typeof value === 'string') return ok([value]);
  if (!Array.isArray(value)) return err(parseError(`${path}.${key}`, 'a list of text', value));
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return err(parseError(`${path}.${key}`, 'a list of text', value));
    out.push(item);
  }
  return ok(out);
}

function optionalPeers(from: Structure): readonly string[] {
  const meta = from['peerDependenciesMeta'];
  if (!isStructure(meta)) return [];
  return Object.keys(meta).filter((name) => {
    const entry = meta[name];
    return isStructure(entry) && entry['optional'] === true;
  });
}

/** `bin`: one executable named after the package, or a structure of them. */
function binNames(from: Structure, name: Option<string>): readonly string[] {
  const bin = from['bin'];
  if (typeof bin === 'string') return name.kind === 'Some' ? [name.value.replace(/^@[^/]+\//, '')] : ['(unnamed)'];
  if (isStructure(bin)) return Object.keys(bin);
  return [];
}

function scripts(from: Structure): readonly Script[] {
  const value = from['scripts'];
  if (!isStructure(value)) return [];
  const out: Script[] = [];
  for (const name of Object.keys(value)) {
    const command = value[name];
    if (typeof command === 'string') out.push({ name, command });
  }
  return out;
}

function readManifestValue(input: unknown): Result<Manifest, ParseError> {
  const path = '$';
  const root = structure(input, path);
  if (!root.ok) return root;
  const from = root.value;
  const name = optionalText(from, 'name', path);
  if (!name.ok) return name;
  const version = optionalText(from, 'version', path);
  if (!version.ok) return version;
  const dependencies = specs(from, 'dependencies', path);
  if (!dependencies.ok) return dependencies;
  const devDependencies = specs(from, 'devDependencies', path);
  if (!devDependencies.ok) return devDependencies;
  const optionalDependencies = specs(from, 'optionalDependencies', path);
  if (!optionalDependencies.ok) return optionalDependencies;
  const peerDependencies = specs(from, 'peerDependencies', path);
  if (!peerDependencies.ok) return peerDependencies;
  return ok({
    name: name.value,
    version: version.value,
    dependencies: dependencies.value,
    devDependencies: devDependencies.value,
    optionalDependencies: optionalDependencies.value,
    peerDependencies: peerDependencies.value,
    optionalPeers: optionalPeers(from),
    scripts: scripts(from),
    gypfile: from['gypfile'] === true,
    bin: binNames(from, name.value),
    workspaces: from['workspaces'] !== undefined,
  });
}

/** A `package.json`. */
export function readManifest(text: string): Result<Manifest, ParseError> {
  const raw = parseJson(anything, text);
  return raw.ok ? readManifestValue(raw.value) : raw;
}

function readLockRoot(from: Structure, path: string): Result<LockRoot, ParseError> {
  const dependencies = specs(from, 'dependencies', path);
  if (!dependencies.ok) return dependencies;
  const devDependencies = specs(from, 'devDependencies', path);
  if (!devDependencies.ok) return devDependencies;
  const optionalDependencies = specs(from, 'optionalDependencies', path);
  if (!optionalDependencies.ok) return optionalDependencies;
  const peerDependencies = specs(from, 'peerDependencies', path);
  if (!peerDependencies.ok) return peerDependencies;
  return ok({ dependencies: dependencies.value, devDependencies: devDependencies.value, optionalDependencies: optionalDependencies.value, peerDependencies: peerDependencies.value });
}

function readLockEntry(location: string, input: unknown, path: string): Result<LockEntry, ParseError> {
  const found = structure(input, path);
  if (!found.ok) return found;
  const from = found.value;
  const name = optionalText(from, 'name', path);
  if (!name.ok) return name;
  const version = optionalText(from, 'version', path);
  if (!version.ok) return version;
  const resolved = optionalText(from, 'resolved', path);
  if (!resolved.ok) return resolved;
  const integrity = optionalText(from, 'integrity', path);
  if (!integrity.ok) return integrity;
  const os = platforms(from, 'os', path);
  if (!os.ok) return os;
  const cpu = platforms(from, 'cpu', path);
  if (!cpu.ok) return cpu;
  const flags: boolean[] = [];
  for (const key of ['link', 'dev', 'optional', 'devOptional', 'inBundle', 'hasInstallScript']) {
    const value = flag(from, key, path);
    if (!value.ok) return value;
    flags.push(value.value);
  }
  const [link = false, dev = false, optional = false, devOptional = false, inBundle = false, hasInstallScript = false] = flags;
  return ok({ location, name: name.value, version: version.value, resolved: resolved.value, integrity: integrity.value, link, dev, optional, devOptional, inBundle, os: os.value, cpu: cpu.value, hasInstallScript });
}

/** A `package-lock.json` or `npm-shrinkwrap.json`. Only its `packages` are read; version 1, which has none, is refused by the planner. */
export function readLock(text: string): Result<Lock, ParseError> {
  const raw = parseJson(anything, text);
  if (!raw.ok) return raw;
  const path = '$';
  const root = structure(raw.value, path);
  if (!root.ok) return root;
  const version = root.value['lockfileVersion'];
  if (typeof version !== 'number' || !Number.isInteger(version)) return err(parseError(`${path}.lockfileVersion`, 'a whole number', version));
  const packages = root.value['packages'];
  if (packages === undefined) return ok({ lockfileVersion: version, root: none, entries: [] });
  const found = structure(packages, `${path}.packages`);
  if (!found.ok) return found;
  let lockRoot: Option<LockRoot> = none;
  const entries: LockEntry[] = [];
  for (const location of Object.keys(found.value)) {
    const where = `${path}.packages["${location}"]`;
    if (location === '') {
      const own = structure(found.value[location], where);
      if (!own.ok) return own;
      const read = readLockRoot(own.value, where);
      if (!read.ok) return read;
      lockRoot = some(read.value);
      continue;
    }
    const entry = readLockEntry(location, found.value[location], where);
    if (!entry.ok) return entry;
    entries.push(entry.value);
  }
  return ok({ lockfileVersion: version, root: lockRoot, entries });
}

function readPublished(input: unknown, path: string): Result<Option<PublishedVersion>, ParseError> {
  const found = structure(input, path);
  if (!found.ok) return found;
  const from = found.value;
  const versionText = optionalText(from, 'version', path);
  if (!versionText.ok) return versionText;
  const version = versionText.value.kind === 'Some' ? parseVersion(versionText.value.value) : none;
  if (version.kind === 'None') return ok(none);
  const dependencies = specs(from, 'dependencies', path);
  if (!dependencies.ok) return dependencies;
  const optionalDependencies = specs(from, 'optionalDependencies', path);
  if (!optionalDependencies.ok) return optionalDependencies;
  const peerDependencies = specs(from, 'peerDependencies', path);
  if (!peerDependencies.ok) return peerDependencies;
  const dist = structure(from['dist'], `${path}.dist`);
  if (!dist.ok) return dist;
  const tarball = dist.value['tarball'];
  if (typeof tarball !== 'string') return err(parseError(`${path}.dist.tarball`, 'text', tarball));
  const integrity = optionalText(dist.value, 'integrity', `${path}.dist`);
  if (!integrity.ok) return integrity;
  const shasum = optionalText(dist.value, 'shasum', `${path}.dist`);
  if (!shasum.ok) return shasum;
  const os = platforms(from, 'os', path);
  if (!os.ok) return os;
  const cpu = platforms(from, 'cpu', path);
  if (!cpu.ok) return cpu;
  return ok(
    some({
      version: version.value,
      dependencies: dependencies.value,
      optionalDependencies: optionalDependencies.value,
      peerDependencies: peerDependencies.value,
      optionalPeers: optionalPeers(from),
      tarball,
      integrity: integrity.value,
      shasum: shasum.value,
      os: os.value,
      cpu: cpu.value,
      hasInstallScript: from['hasInstallScript'] === true,
      // `deprecated` holds the reason; an empty one is how a deprecation is taken back.
      deprecated: typeof from['deprecated'] === 'string' && from['deprecated'] !== '',
      bundled: bundled(from, [...dependencies.value, ...optionalDependencies.value]),
    }),
  );
}

/**
 * The names `bundleDependencies` (or its older spelling, `bundledDependencies`)
 * lists; `true` means every dependency. Anything else bundles nothing.
 */
function bundled(from: Structure, dependencies: readonly DependencySpec[]): readonly string[] {
  const value = from['bundleDependencies'] ?? from['bundledDependencies'];
  if (value === true) return dependencies.map((d) => d.name);
  return Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : [];
}

/**
 * A packument, full or abbreviated (`application/vnd.npm.install-v1+json`).
 * Versions that cannot be read are left out of it.
 */
export function readPackument(text: string): Result<Packument, ParseError> {
  const raw = parseJson(anything, text);
  if (!raw.ok) return raw;
  const path = '$';
  const root = structure(raw.value, path);
  if (!root.ok) return root;
  const name = root.value['name'];
  if (typeof name !== 'string') return err(parseError(`${path}.name`, 'text', name));
  const tags = new Map<string, string>();
  const distTags = root.value['dist-tags'];
  if (isStructure(distTags)) {
    for (const tag of Object.keys(distTags)) {
      const value = distTags[tag];
      if (typeof value === 'string') tags.set(tag, value);
    }
  }
  const versions = structure(root.value['versions'] ?? {}, `${path}.versions`);
  if (!versions.ok) return versions;
  const out: PublishedVersion[] = [];
  for (const key of Object.keys(versions.value)) {
    // A version the registry describes in a shape install cannot use (some very old ones list
    // dependencies as a list) is left out, like one whose number is not a semantic version.
    const read = readPublished(versions.value[key], `${path}.versions["${key}"]`);
    if (read.ok && read.value.kind === 'Some') out.push(read.value.value);
  }
  return ok({ name, distTags: tags, versions: out });
}
