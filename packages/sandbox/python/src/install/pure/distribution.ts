// What a wheel says about itself: its file name (the distribution, version
// and compatibility tags, PEP 427 and 425) and its `METADATA` file (the core
// metadata, in email-header form). Pure.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import { normalizePackageName } from './names.ts';

export interface WheelName {
  /** The distribution as the file spells it: runs of other characters are `_`. */
  readonly distribution: string;
  /** Normalised, as package indexes key it. */
  readonly key: string;
  readonly version: string;
  readonly python: readonly string[];
  readonly abi: readonly string[];
  readonly platform: readonly string[];
}

/** Parses `{distribution}-{version}(-{build})?-{python}-{abi}-{platform}.whl`. */
export function parseWheelName(fileName: string): Result<WheelName, string> {
  if (!fileName.endsWith('.whl')) return err(`${fileName} is not a wheel`);
  const parts = fileName.slice(0, -'.whl'.length).split('-');
  if (parts.length !== 5 && parts.length !== 6) return err(`${fileName} is not a wheel file name`);
  const [distribution = '', version = ''] = parts;
  const [python = '', abi = '', platform = ''] = parts.slice(-3);
  if (parts.length === 6 && !/^\d/.test(parts[2] ?? '')) return err(`${fileName}: a build tag must start with a digit`);
  return ok({ distribution, key: normalizePackageName(distribution), version, python: python.split('.'), abi: abi.split('.'), platform: platform.split('.') });
}

/**
 * Whether a wheel is pure Python for this interpreter: any platform, no ABI,
 * and Python 3, or a Python 3 release no newer than `minor` (3.`minor`).
 */
export function isPureWheel(name: WheelName, minor: number): boolean {
  if (!name.platform.includes('any') || !name.abi.includes('none')) return false;
  return name.python.some((tag) => {
    if (tag === 'py3') return true;
    const match = /^py3(\d+)$/.exec(tag);
    return match !== null && Number(match[1]) <= minor;
  });
}

/** The fields of a wheel's `METADATA` that `install` reads. */
export interface CoreMetadata {
  readonly name: string;
  readonly version: string;
  /** Each `Requires-Dist` line, as written. */
  readonly requiresDist: readonly string[];
}

/**
 * Reads the header part of a `METADATA` file: everything before the first
 * blank line. A line that starts with white space continues the one before.
 */
export function parseCoreMetadata(text: string): Result<CoreMetadata, string> {
  const headers: { readonly key: string; value: string }[] = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line === '') break;
    if (/^[ \t]/.test(line)) {
      const last = headers[headers.length - 1];
      if (last === undefined) return err('METADATA starts with a continued line');
      last.value = `${last.value} ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) return err(`METADATA has a line that is not a header: ${line.slice(0, 80)}`);
    headers.push({ key: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() });
  }
  const one = (key: string): Result<string, string> => {
    const found = headers.filter((header) => header.key === key);
    const [first] = found;
    if (first === undefined || found.length > 1) return err(`METADATA must have one ${key} header, and has ${found.length}`);
    return ok(first.value);
  };
  const name = one('name');
  if (!name.ok) return name;
  const version = one('version');
  if (!version.ok) return version;
  return ok({ name: name.value, version: version.value, requiresDist: headers.filter((header) => header.key === 'requires-dist').map((header) => header.value) });
}

/** The directory of a wheel's metadata, `{distribution}-{version}.dist-info`, as its file name gives them. */
export function distInfoDirectory(name: WheelName): string {
  return `${name.distribution}-${name.version}.dist-info`;
}
