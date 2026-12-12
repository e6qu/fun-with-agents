// Versions and version ranges as npm reads them (semver 2.0.0, and the range
// syntax of node-semver): enough to choose, from the versions a registry
// lists, the one a project's `package.json` asks for when it has no lock file.
//
// Written here rather than taken from the `semver` package: the part npm's
// resolution needs is small, it must be pure (no `process`, no host globals),
// and a dependency on the agent side would have to be vetted and pinned for a
// few hundred lines of parsing. The tests compare it with node-semver's own
// published cases.
//
// What is supported: `||`, hyphen ranges, x-ranges (`1.x`, `1.2.*`, `*`, ``),
// tilde and caret, the comparators `<`, `<=`, `>`, `>=`, `=`, a leading `v` or
// `=` on a version, build metadata (ignored), and the rule that a prerelease
// version satisfies a range only when a comparator of the same set names a
// prerelease of the same `major.minor.patch`. Not supported: node-semver's
// "loose" forms beyond a leading `v`, and `includePrerelease`.

import { err, none, ok, some } from '@fwa/core';
import type { Option, Result } from '@fwa/core';

export interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Each identifier is a number when it is all digits. */
  readonly prerelease: readonly (string | number)[];
  /** The version as the registry spells it. */
  readonly text: string;
}

type Operator = '<' | '<=' | '>' | '>=' | '=';

interface Comparator {
  readonly operator: Operator;
  readonly version: Version;
}

/** Any of its sets, each all of its comparators. An empty set matches every version that is not a prerelease. */
export interface Range {
  readonly sets: readonly (readonly Comparator[])[];
}

const NUMBER = /^(0|[1-9]\d*)$/;
const IDENTIFIER = /^[0-9A-Za-z-]+$/;
const MAX_SAFE = 9007199254740991;

function numeric(text: string): Option<number> {
  if (!NUMBER.test(text)) return none;
  const value = Number(text);
  return value <= MAX_SAFE ? some(value) : none;
}

function prereleaseOf(text: string): Option<readonly (string | number)[]> {
  const out: (string | number)[] = [];
  for (const part of text.split('.')) {
    if (!IDENTIFIER.test(part)) return none;
    if (/^\d+$/.test(part)) {
      // A numeric identifier has no leading zeros (semver 9).
      const value = numeric(part);
      if (value.kind === 'None') return none;
      out.push(value.value);
    } else {
      out.push(part);
    }
  }
  return some(out);
}

/** A full version, `1.2.3`, `1.2.3-beta.1` or `1.2.3+build`, with a leading `v` or `=` allowed. */
export function parseVersion(input: string): Option<Version> {
  const text = input.trim().replace(/^[=v]+/, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(text);
  if (match === null) return none;
  const major = numeric(match[1] ?? '');
  const minor = numeric(match[2] ?? '');
  const patch = numeric(match[3] ?? '');
  if (major.kind === 'None' || minor.kind === 'None' || patch.kind === 'None') return none;
  const pre = match[4] === undefined ? some([]) : prereleaseOf(match[4]);
  if (pre.kind === 'None') return none;
  if (match[5] !== undefined && match[5].split('.').some((part) => part === '')) return none;
  return some({ major: major.value, minor: minor.value, patch: patch.value, prerelease: pre.value, text: input.trim() });
}

function compareIdentifiers(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a === b ? 0 : a < b ? -1 : 1;
  // A numeric identifier is lower than an alphanumeric one (semver 11.4.3).
  if (typeof a === 'number') return -1;
  if (typeof b === 'number') return 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/** Below zero when `a` comes first, above when `b` does; build metadata is not compared. */
export function compareVersions(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  // A version with a prerelease comes before the same version without one.
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return b.prerelease.length - a.prerelease.length;
  for (let i = 0; ; i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined && y === undefined) return 0;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const order = compareIdentifiers(x, y);
    if (order !== 0) return order;
  }
}

function version(major: number, minor: number, patch: number, prerelease: readonly (string | number)[]): Version {
  const pre = prerelease.length === 0 ? '' : `-${prerelease.join('.')}`;
  return { major, minor, patch, prerelease, text: `${major}.${minor}.${patch}${pre}` };
}

/** The `-0` that makes an upper bound exclude the prereleases of the version it names. */
const LOWEST: readonly (string | number)[] = [0];

/** A version as a range writes it: parts may be missing or wild (`x`, `X`, `*`). */
interface Partial {
  readonly major: Option<number>;
  readonly minor: Option<number>;
  readonly patch: Option<number>;
  readonly prerelease: readonly (string | number)[];
}

function partial(input: string): Option<Partial> {
  const text = input.replace(/^[=v]+/, '');
  if (text === '') return some({ major: none, minor: none, patch: none, prerelease: [] });
  const match = /^([0-9]+|[xX*])(?:\.([0-9]+|[xX*])(?:\.([0-9]+|[xX*])(?:-([^+]+))?)?)?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (match === null) return none;
  const part = (value: string | undefined): Option<Option<number>> => {
    if (value === undefined || value === 'x' || value === 'X' || value === '*') return some(none);
    const parsed = numeric(value);
    return parsed.kind === 'None' ? none : some(parsed);
  };
  const major = part(match[1]);
  const minor = part(match[2]);
  const patch = part(match[3]);
  if (major.kind === 'None' || minor.kind === 'None' || patch.kind === 'None') return none;
  // Once a part is wild, every part after it must be too: node-semver refuses `1.x.2`.
  const wildMajor = major.value.kind === 'None';
  const wildMinor = wildMajor || minor.value.kind === 'None';
  if ((wildMajor && minor.value.kind === 'Some') || (wildMinor && patch.value.kind === 'Some')) return none;
  const pre = match[4] === undefined ? some([]) : prereleaseOf(match[4]);
  if (pre.kind === 'None') return none;
  return some({
    major: major.value,
    minor: wildMajor ? none : minor.value,
    patch: wildMinor ? none : patch.value,
    prerelease: wildMinor || patch.value.kind === 'None' ? [] : pre.value,
  });
}

const atLeast = (v: Version): Comparator => ({ operator: '>=', version: v });
const below = (v: Version): Comparator => ({ operator: '<', version: v });
const NOTHING: readonly Comparator[] = [below(version(0, 0, 0, LOWEST))];

function value(option: Option<number>): number {
  return option.kind === 'Some' ? option.value : 0;
}

/** What a version with no operator means: exactly it, or every version its wild parts allow. */
function plain(p: Partial): readonly Comparator[] {
  if (p.major.kind === 'None') return [];
  const major = p.major.value;
  if (p.minor.kind === 'None') return [atLeast(version(major, 0, 0, [])), below(version(major + 1, 0, 0, LOWEST))];
  const minor = p.minor.value;
  if (p.patch.kind === 'None') return [atLeast(version(major, minor, 0, [])), below(version(major, minor + 1, 0, LOWEST))];
  return [{ operator: '=', version: version(major, minor, p.patch.value, p.prerelease) }];
}

function tilde(p: Partial): readonly Comparator[] {
  if (p.major.kind === 'None' || p.minor.kind === 'None') return plain(p);
  return [atLeast(version(p.major.value, p.minor.value, value(p.patch), p.prerelease)), below(version(p.major.value, p.minor.value + 1, 0, LOWEST))];
}

function caret(p: Partial): readonly Comparator[] {
  if (p.major.kind === 'None') return [];
  const major = p.major.value;
  const minor = value(p.minor);
  const patch = value(p.patch);
  const from = atLeast(version(major, minor, patch, p.prerelease));
  if (major > 0 || p.minor.kind === 'None') return [from, below(version(major + 1, 0, 0, LOWEST))];
  if (minor > 0 || p.patch.kind === 'None') return [from, below(version(0, minor + 1, 0, LOWEST))];
  return [from, below(version(0, 0, patch + 1, LOWEST))];
}

function compared(operator: Operator, p: Partial): readonly Comparator[] {
  if (operator === '=') return plain(p);
  if (p.major.kind === 'None') return operator === '<' || operator === '>' ? NOTHING : [];
  const major = p.major.value;
  if (p.minor.kind === 'Some' && p.patch.kind === 'Some') return [{ operator, version: version(major, p.minor.value, p.patch.value, p.prerelease) }];
  const minor = value(p.minor);
  switch (operator) {
    // `>1` is `>=2.0.0`; `>1.2` is `>=1.3.0`.
    case '>':
      return [atLeast(p.minor.kind === 'None' ? version(major + 1, 0, 0, []) : version(major, minor + 1, 0, []))];
    case '>=':
      return [atLeast(version(major, minor, 0, []))];
    case '<':
      return [below(version(major, minor, 0, LOWEST))];
    // `<=1` is `<2.0.0-0`; `<=1.2` is `<1.3.0-0`.
    case '<=':
      return [below(p.minor.kind === 'None' ? version(major + 1, 0, 0, LOWEST) : version(major, minor + 1, 0, LOWEST))];
  }
}

function simple(token: string): Option<readonly Comparator[]> {
  const match = /^(~>|~|\^|<=|>=|<|>|=)?(.*)$/.exec(token);
  const operator = match?.[1] ?? '';
  const p = partial(match?.[2] ?? '');
  if (p.kind === 'None') return none;
  switch (operator) {
    case '':
      return some(plain(p.value));
    case '~':
    case '~>':
      return some(tilde(p.value));
    case '^':
      return some(caret(p.value));
    case '<':
    case '<=':
    case '>':
    case '>=':
    case '=':
      return some(compared(operator, p.value));
    default:
      return none;
  }
}

function hyphen(fromText: string, toText: string): Option<readonly Comparator[]> {
  const from = partial(fromText);
  const to = partial(toText);
  if (from.kind === 'None' || to.kind === 'None') return none;
  const lower: readonly Comparator[] = from.value.major.kind === 'None' ? [] : [atLeast(version(value(from.value.major), value(from.value.minor), value(from.value.patch), from.value.prerelease))];
  const t = to.value;
  let upper: readonly Comparator[];
  if (t.major.kind === 'None') upper = [];
  else if (t.minor.kind === 'None') upper = [below(version(t.major.value + 1, 0, 0, LOWEST))];
  else if (t.patch.kind === 'None') upper = [below(version(t.major.value, t.minor.value + 1, 0, LOWEST))];
  else upper = [{ operator: '<=', version: version(t.major.value, t.minor.value, t.patch.value, t.prerelease) }];
  return some([...lower, ...upper]);
}

function comparatorSet(text: string): Option<readonly Comparator[]> {
  const trimmed = text.trim();
  const range = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
  if (range !== null) return hyphen(range[1] ?? '', range[2] ?? '');
  // An operator may stand apart from its version: `>= 1.2.3`.
  const joined = trimmed.replace(/(~>|~|\^|<=|>=|<|>|=)\s+/g, '$1');
  const out: Comparator[] = [];
  for (const token of joined.split(/\s+/)) {
    if (token === '') continue;
    const parsed = simple(token);
    if (parsed.kind === 'None') return none;
    out.push(...parsed.value);
  }
  return some(out);
}

/** A range, or why it is not one. */
export function parseRange(text: string): Result<Range, string> {
  if (text.length > 1024) return err('it is longer than 1024 characters');
  const sets: (readonly Comparator[])[] = [];
  for (const part of text.split('||')) {
    const set = comparatorSet(part);
    if (set.kind === 'None') return err(`"${part.trim().slice(0, 80)}" is not a version range`);
    sets.push(set.value);
  }
  return ok({ sets });
}

function holds(comparator: Comparator, v: Version): boolean {
  const order = compareVersions(v, comparator.version);
  switch (comparator.operator) {
    case '<':
      return order < 0;
    case '<=':
      return order <= 0;
    case '>':
      return order > 0;
    case '>=':
      return order >= 0;
    case '=':
      return order === 0;
  }
}

function setHolds(set: readonly Comparator[], v: Version): boolean {
  if (!set.every((comparator) => holds(comparator, v))) return false;
  if (v.prerelease.length === 0) return true;
  // A prerelease is allowed only when the set names one of the same release.
  return set.some((c) => c.version.prerelease.length > 0 && c.version.major === v.major && c.version.minor === v.minor && c.version.patch === v.patch);
}

export function satisfies(v: Version, range: Range): boolean {
  return range.sets.some((set) => setHolds(set, v));
}

/** The highest of `versions` the range allows. */
export function maxSatisfying(versions: readonly Version[], range: Range): Option<Version> {
  let best: Option<Version> = none;
  for (const v of versions) {
    if (!satisfies(v, range)) continue;
    if (best.kind === 'None' || compareVersions(v, best.value) > 0) best = some(v);
  }
  return best;
}
