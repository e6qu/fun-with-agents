// Versions and version specifiers of Python packages (PEP 440), as `install`
// needs them to choose a wheel from a package index and to check a
// requirement against the version the lock has. Pure: parsing, ordering and
// matching, following the rules of `packaging`, the reference implementation.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';

export type PreKind = 'a' | 'b' | 'rc';

export interface Version {
  /** The text as given, for messages. */
  readonly text: string;
  readonly epoch: number;
  readonly release: readonly number[];
  readonly pre: { readonly kind: PreKind; readonly number: number } | undefined;
  readonly post: number | undefined;
  readonly dev: number | undefined;
  /** The local label's segments, after a `+`: numbers where they are digits. */
  readonly local: readonly (number | string)[];
}

const VERSION =
  /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d+)?)?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d+)?)?(?:[-_.]?(dev)[-_.]?(\d+)?)?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/;

function preKind(label: string): PreKind {
  if (label === 'a' || label === 'alpha') return 'a';
  if (label === 'b' || label === 'beta') return 'b';
  return 'rc';
}

/** Parses a version in any of the spellings PEP 440 normalises. */
export function parseVersion(text: string): Result<Version, string> {
  const match = VERSION.exec(text.trim().toLowerCase());
  if (match === null) return err(`"${text}" is not a version`);
  const [, epoch, release, preLabel, preNumber, postImplicit, postLabel, postNumber, devLabel, devNumber, local] = match;
  const number = (digits: string | undefined): number => (digits === undefined ? 0 : Number(digits));
  const version: Version = {
    text,
    epoch: number(epoch),
    release: (release ?? '0').split('.').map(Number),
    pre: preLabel === undefined ? undefined : { kind: preKind(preLabel), number: number(preNumber) },
    post: postImplicit !== undefined ? Number(postImplicit) : postLabel !== undefined ? number(postNumber) : undefined,
    dev: devLabel === undefined ? undefined : number(devNumber),
    local: local === undefined ? [] : local.split(/[-_.]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
  };
  const numbers = [version.epoch, ...version.release, version.pre?.number ?? 0, version.post ?? 0, version.dev ?? 0, ...version.local.filter((part) => typeof part === 'number')];
  if (!numbers.every(Number.isSafeInteger)) return err(`"${text}" has a number too large to compare exactly`);
  return ok(version);
}

/** The normal form of a version (PEP 440's canonical spelling). */
export function formatVersion(version: Version): string {
  const parts = [version.epoch === 0 ? '' : `${version.epoch}!`, version.release.join('.')];
  if (version.pre !== undefined) parts.push(`${version.pre.kind}${version.pre.number}`);
  if (version.post !== undefined) parts.push(`.post${version.post}`);
  if (version.dev !== undefined) parts.push(`.dev${version.dev}`);
  if (version.local.length > 0) parts.push(`+${version.local.join('.')}`);
  return parts.join('');
}

export function isPrerelease(version: Version): boolean {
  return version.pre !== undefined || version.dev !== undefined;
}

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareReleases(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const order = compareNumbers(a[index] ?? 0, b[index] ?? 0);
    if (order !== 0) return order;
  }
  return 0;
}

const PRE_ORDER: { readonly [kind in PreKind]: number } = { a: 0, b: 1, rc: 2 };

/** Where a version's pre-release part sorts: a development release of a final comes before its pre-releases. */
function preKey(version: Version): readonly number[] {
  if (version.pre === undefined && version.post === undefined && version.dev !== undefined) return [-Infinity];
  if (version.pre === undefined) return [Infinity];
  return [PRE_ORDER[version.pre.kind], version.pre.number];
}

function compareKeys(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const order = compareNumbers(a[index] ?? -Infinity, b[index] ?? -Infinity);
    if (order !== 0) return order;
  }
  return 0;
}

function compareLocal(a: readonly (number | string)[], b: readonly (number | string)[]): number {
  if (a.length === 0 || b.length === 0) return compareNumbers(a.length, b.length);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    // A number sorts after any text.
    if (typeof x === 'number' && typeof y === 'number') {
      const order = compareNumbers(x, y);
      if (order !== 0) return order;
    } else if (typeof x === 'number' || typeof y === 'number') {
      return typeof x === 'number' ? 1 : -1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** Orders two versions: negative, zero or positive. */
export function compareVersions(a: Version, b: Version): number {
  return (
    compareNumbers(a.epoch, b.epoch) ||
    compareReleases(a.release, b.release) ||
    compareKeys(preKey(a), preKey(b)) ||
    compareNumbers(a.post ?? -Infinity, b.post ?? -Infinity) ||
    compareNumbers(a.dev ?? Infinity, b.dev ?? Infinity) ||
    compareLocal(a.local, b.local)
  );
}

function withoutLocal(version: Version): Version {
  return version.local.length === 0 ? version : { ...version, local: [] };
}

function baseOf(version: Version): Version {
  return { ...version, pre: undefined, post: undefined, dev: undefined, local: [] };
}

// --- specifiers ---------------------------------------------------------------------------------------------

export type Operator = '~=' | '==' | '!=' | '<=' | '>=' | '<' | '>' | '===';

export type Specifier =
  | { readonly operator: '==' | '!='; readonly kind: 'Prefix'; readonly epoch: number; readonly prefix: readonly number[]; readonly text: string }
  | { readonly operator: Exclude<Operator, '==='>; readonly kind: 'Version'; readonly version: Version; readonly text: string }
  | { readonly operator: '==='; readonly kind: 'Arbitrary'; readonly value: string; readonly text: string };

/** A comma-separated list of specifiers, all of which must hold. Empty: any version. */
export type SpecifierSet = readonly Specifier[];

const OPERATORS: readonly Operator[] = ['~=', '==', '!=', '<=', '>=', '<', '>', '==='];

const SPECIFIER = /^(~=|===|==|!=|<=|>=|<|>)\s*(.+)$/;

export function parseSpecifier(text: string): Result<Specifier, string> {
  const trimmed = text.trim();
  const match = SPECIFIER.exec(trimmed);
  if (match === null) return err(`"${text}" is not a version specifier`);
  const operator = OPERATORS.find((candidate) => candidate === match[1]);
  const value = (match[2] ?? '').trim();
  if (operator === undefined) return err(`"${text}" is not a version specifier`);
  if (operator === '===') return ok({ operator, kind: 'Arbitrary', value, text: trimmed });
  if (value.endsWith('.*')) {
    if (operator !== '==' && operator !== '!=') return err(`"${text}": only == and != take a version ending in .*`);
    const prefix = /^(?:(\d+)!)?(\d+(?:\.\d+)*)\.\*$/.exec(value);
    if (prefix === null) return err(`"${text}" is not a version prefix`);
    const epoch = Number(prefix[1] ?? '0');
    const numbers = (prefix[2] ?? '').split('.').map(Number);
    if (![epoch, ...numbers].every(Number.isSafeInteger)) return err(`"${text}" has a number too large to compare exactly`);
    return ok({ operator, kind: 'Prefix', epoch, prefix: numbers, text: trimmed });
  }
  const version = parseVersion(value);
  if (!version.ok) return err(`"${text}": ${version.error}`);
  if (operator === '~=' && version.value.release.length < 2) return err(`"${text}": ~= needs a version of at least two parts`);
  if (version.value.local.length > 0 && operator !== '==' && operator !== '!=') return err(`"${text}": only == and != take a local version`);
  return ok({ operator, kind: 'Version', version: version.value, text: trimmed });
}

export function parseSpecifierSet(text: string): Result<SpecifierSet, string> {
  if (text.trim() === '') return ok([]);
  const out: Specifier[] = [];
  for (const part of text.split(',')) {
    const parsed = parseSpecifier(part);
    if (!parsed.ok) return parsed;
    out.push(parsed.value);
  }
  return ok(out);
}

export function formatSpecifierSet(set: SpecifierSet): string {
  return set.map((specifier) => specifier.text.replace(/\s+/g, '')).join(',');
}

function prefixMatches(version: Version, epoch: number, prefix: readonly number[]): boolean {
  if (version.epoch !== epoch) return false;
  return prefix.every((part, index) => (version.release[index] ?? 0) === part);
}

/** Whether `version` satisfies one specifier, pre-releases aside. */
export function specifierContains(specifier: Specifier, version: Version): boolean {
  switch (specifier.kind) {
    case 'Arbitrary':
      return version.text.trim().toLowerCase() === specifier.value.toLowerCase();
    case 'Prefix': {
      const matches = prefixMatches(version, specifier.epoch, specifier.prefix);
      return specifier.operator === '==' ? matches : !matches;
    }
    case 'Version': {
      const wanted = specifier.version;
      // A local label is compared only when the specifier has one.
      const candidate = wanted.local.length === 0 ? withoutLocal(version) : version;
      const order = compareVersions(candidate, wanted);
      switch (specifier.operator) {
        case '==':
          return order === 0;
        case '!=':
          return order !== 0;
        case '<=':
          return compareVersions(withoutLocal(version), wanted) <= 0;
        case '>=':
          return compareVersions(withoutLocal(version), wanted) >= 0;
        case '<':
          if (!(compareVersions(version, wanted) < 0)) return false;
          // <3.1 does not take a pre-release of 3.1 unless it names one.
          return isPrerelease(wanted) || !isPrerelease(version) || compareVersions(baseOf(version), baseOf(wanted)) !== 0;
        case '>':
          if (!(compareVersions(version, wanted) > 0)) return false;
          // >3.1 does not take a post-release of 3.1 unless it names one, nor 3.1 with a local label.
          if (wanted.post === undefined && version.post !== undefined && compareVersions(baseOf(version), baseOf(wanted)) === 0) return false;
          return version.local.length === 0 || compareVersions(baseOf(version), baseOf(wanted)) !== 0;
        case '~=': {
          const prefix = wanted.release.slice(0, -1);
          return compareVersions(withoutLocal(version), wanted) >= 0 && prefixMatches(version, wanted.epoch, prefix);
        }
      }
    }
  }
}

/** Whether a specifier set names a pre-release, which lets pre-releases match it (PEP 440). */
export function allowsPrereleases(set: SpecifierSet): boolean {
  return set.some((specifier) => specifier.kind === 'Version' && specifier.operator !== '!=' && specifier.operator !== '<' && specifier.operator !== '>' && isPrerelease(specifier.version));
}

/**
 * Whether `version` satisfies every specifier of `set`. A pre-release
 * satisfies it only when `prereleases` says so.
 */
export function satisfies(set: SpecifierSet, version: Version, prereleases: boolean): boolean {
  if (isPrerelease(version) && !prereleases) return false;
  return set.every((specifier) => specifierContains(specifier, version));
}
