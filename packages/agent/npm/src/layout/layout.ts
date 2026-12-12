// Names and places in `node_modules`. A package's place is its "location", as
// npm's lock files spell it: `node_modules/a`, `node_modules/@s/b`, or, for a
// version nested under the package that needs it, `node_modules/a/node_modules/b`.
// Node finds a package by looking for `node_modules/<name>` in the importing
// file's directory and then in each directory above it; npm's layout puts each
// package as high as it can be without hiding a different version from a
// package that needs it.

import { none, some, toBase64 } from '@fwa/core';
import type { Option } from '@fwa/core';

const PART = /^[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;

/** A package name npm would publish or install: `name` or `@scope/name`, at most 214 characters. */
export function isPackageName(name: string): boolean {
  if (name.length === 0 || name.length > 214) return false;
  const parts = name.split('/');
  if (parts.length === 1) return PART.test(name) && name !== 'node_modules' && name !== 'favicon.ico';
  if (parts.length !== 2) return false;
  const [scope = '', bare = ''] = parts;
  return scope.startsWith('@') && PART.test(scope.slice(1)) && PART.test(bare);
}

/** The folder names along a location, outermost first, or none when it is not a location. */
export function locationParts(location: string): Option<readonly string[]> {
  const parts = location.split('/');
  const out: string[] = [];
  let at = 0;
  while (at < parts.length) {
    if (parts[at] !== 'node_modules') return none;
    const first = parts[at + 1];
    if (first === undefined) return none;
    if (first.startsWith('@')) {
      const second = parts[at + 2];
      if (second === undefined) return none;
      out.push(`${first}/${second}`);
      at += 3;
    } else {
      out.push(first);
      at += 2;
    }
  }
  if (out.length === 0 || !out.every(isPackageName)) return none;
  return some(out);
}

export function locationOf(parts: readonly string[]): string {
  return parts.map((part) => `node_modules/${part}`).join('/');
}

/** The location a location is nested in, if any. */
export function parentLocation(location: string): Option<string> {
  const parts = locationParts(location);
  if (parts.kind === 'None' || parts.value.length < 2) return none;
  return some(locationOf(parts.value.slice(0, -1)));
}

/** How many packages deep a location is: 1 for `node_modules/a`. */
export function depthOf(location: string): number {
  const parts = locationParts(location);
  return parts.kind === 'Some' ? parts.value.length : 0;
}

/** Whether `inner` is `outer` itself or inside it. */
export function isWithin(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(`${outer}/`);
}

/** Shallowest first, then in path order: the order in which packages can be placed. */
export function compareLocations(a: string, b: string): number {
  const depth = depthOf(a) - depthOf(b);
  if (depth !== 0) return depth;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The registry's file name for a version's tarball, `<name without scope>-<version>.tgz`. */
export function tarballFileName(name: string, version: string): string {
  return `${name.replace(/^@[^/]+\//, '')}-${version}.tgz`;
}

/**
 * Where to fetch a tarball from: the configured registry, at the path every
 * npm registry uses, `<name>/-/<file>.tgz`. A lock file or a packument names a
 * URL on some registry; what matters of it is the file name, as the content is
 * checked against the integrity the lock or packument gives. A URL that is not
 * a registry's tarball (a git host, a file, a tarball anywhere else) has no
 * place here, and none is returned.
 */
export function registryTarball(registry: string, name: string, version: string, named: Option<string>): Option<string> {
  if (named.kind === 'None') return some(`${registry}${name}/-/${tarballFileName(name, version)}`);
  const match = /^https?:\/\/[^/?#]+\/([^?#]*)$/.exec(named.value);
  if (match === null) return none;
  const path = match[1] ?? '';
  for (const spelled of [name, name.replace('/', '%2f'), name.replace('/', '%2F')]) {
    const marker = `${spelled}/-/`;
    const at = path.lastIndexOf(marker);
    if (at < 0 || (at > 0 && path[at - 1] !== '/')) continue;
    const file = path.slice(at + marker.length);
    if (/^[A-Za-z0-9._~-]+\.tgz$/.test(file)) return some(`${registry}${name}/-/${file}`);
  }
  return none;
}

/** A packument's `shasum` (hex SHA-1) as an integrity string, or none when it is not one. */
export function shasumIntegrity(hex: string): Option<string> {
  if (!/^[0-9a-fA-F]{40}$/.test(hex)) return none;
  const bytes = new Uint8Array(20);
  for (let i = 0; i < 20; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return some(`sha1-${toBase64(bytes)}`);
}

export type IntegrityAlgorithm = 'sha512' | 'sha384' | 'sha256' | 'sha1';

export interface IntegrityDigest {
  readonly algorithm: IntegrityAlgorithm;
  /** Base64, as the integrity string gives it. */
  readonly digest: string;
}

const STRENGTH: readonly IntegrityAlgorithm[] = ['sha512', 'sha384', 'sha256', 'sha1'];

/**
 * The strongest digest of an integrity string (Subresource Integrity: one or
 * more `<algorithm>-<base64>`, separated by spaces), or none when it names no
 * algorithm this reads. Content must match it.
 */
export function strongestDigest(integrity: string): Option<IntegrityDigest> {
  const found = new Map<IntegrityAlgorithm, string>();
  for (const token of integrity.trim().split(/\s+/)) {
    const match = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/]+={0,2})(\?.*)?$/.exec(token);
    if (match === null) continue;
    const algorithm = STRENGTH.find((name) => name === match[1]);
    if (algorithm !== undefined && !found.has(algorithm)) found.set(algorithm, match[2] ?? '');
  }
  for (const algorithm of STRENGTH) {
    const digest = found.get(algorithm);
    if (digest !== undefined) return some({ algorithm, digest });
  }
  return none;
}
