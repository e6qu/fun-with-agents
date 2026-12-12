// A package index's project page in the JSON form of the simple repository
// API (PEP 691), and the choice of the wheel `install` takes from it: the
// newest version that satisfies the requirement and has a pure-Python wheel
// for this interpreter. Pure.

import { err, ok } from '@fwa/core';
import type { Result, Sha256 } from '@fwa/core';
import type { IndexFile, ProjectPage } from './codec.ts';
import { isPureWheel, parseWheelName } from './distribution.ts';
import type { WheelName } from './distribution.ts';
import { allowsPrereleases, compareVersions, formatSpecifierSet, isPrerelease, parseSpecifierSet, parseVersion, satisfies } from './pep440.ts';
import type { SpecifierSet, Version } from './pep440.ts';

export { parseProjectPage } from './codec.ts';
export type { IndexFile, ProjectPage } from './codec.ts';

/** The media type to ask an index for, so that it answers in JSON (PEP 691). */
export const SIMPLE_JSON = 'application/vnd.pypi.simple.v1+json';

export interface Candidate {
  readonly file: IndexFile;
  readonly wheel: WheelName;
  readonly version: Version;
  readonly sha256: Sha256;
}

/** Why no wheel was chosen; each names what the index does have, so the agent can tell what to ask for. */
export type NoCandidate =
  | { readonly kind: 'NoFiles' }
  | { readonly kind: 'NoMatchingVersion'; readonly newest: string | undefined }
  /** Versions match, but none of them has a pure-Python wheel: only source distributions or compiled wheels. */
  | { readonly kind: 'NoPureWheel'; readonly versions: readonly string[]; readonly files: readonly string[] }
  /** The wheel chosen has no sha256 on the index, so it cannot be checked. */
  | { readonly kind: 'NoHash'; readonly fileName: string };

export interface ChoiceContext {
  /** The interpreter's version, for `requires-python`. */
  readonly python: Version;
}

function versionOfFile(fileName: string): Version | undefined {
  const wheel = parseWheelName(fileName);
  if (wheel.ok) {
    const parsed = parseVersion(wheel.value.version.replace(/_/g, '-'));
    return parsed.ok ? parsed.value : undefined;
  }
  // A source distribution: {name}-{version}.tar.gz or .zip; the version is after the last hyphen.
  const sdist = /-([^-]+)\.(?:tar\.gz|zip|tar\.bz2)$/.exec(fileName);
  if (sdist === null) return undefined;
  const parsed = parseVersion(sdist[1] ?? '');
  return parsed.ok ? parsed.value : undefined;
}

function supportsPython(file: IndexFile, python: Version): boolean {
  if (file.requiresPython === undefined) return true;
  const set = parseSpecifierSet(file.requiresPython);
  // A requires-python the index gives that does not parse says nothing this program can check: the file is passed over.
  return set.ok && satisfies(set.value, python, true);
}

/**
 * The wheel to install for `specifiers`: of the versions that satisfy them,
 * the newest with a pure-Python wheel this interpreter can run. A yanked file
 * is taken only when the specifiers pin its version exactly (PEP 592), and a
 * pre-release only when they name one or nothing else matches (PEP 440).
 */
export function chooseWheel(page: ProjectPage, specifiers: SpecifierSet, context: ChoiceContext): Result<Candidate, NoCandidate> {
  if (page.files.length === 0) return err({ kind: 'NoFiles' });
  const minor = context.python.release[1] ?? 0;
  const pinned = specifiers.some((specifier) => specifier.operator === '==' || specifier.operator === '===');
  const usable = page.files.filter((file) => (!file.yanked || pinned) && supportsPython(file, context.python));
  const versioned = usable.flatMap((file) => {
    const version = versionOfFile(file.fileName);
    return version === undefined ? [] : [{ file, version }];
  });
  const matching = (prereleases: boolean): typeof versioned => versioned.filter((entry) => satisfies(specifiers, entry.version, prereleases));
  let candidates = matching(allowsPrereleases(specifiers));
  if (candidates.length === 0) candidates = matching(true);
  if (candidates.length === 0) {
    const newest = [...versioned].sort((a, b) => compareVersions(b.version, a.version))[0];
    return err({ kind: 'NoMatchingVersion', newest: newest?.version.text });
  }
  const pure = candidates.flatMap((entry) => {
    const wheel = parseWheelName(entry.file.fileName);
    return wheel.ok && isPureWheel(wheel.value, minor) ? [{ ...entry, wheel: wheel.value }] : [];
  });
  // Newest first; among files of one version, the order of their names, so the choice depends only on the page.
  pure.sort((a, b) => compareVersions(b.version, a.version) || (a.file.fileName < b.file.fileName ? -1 : a.file.fileName > b.file.fileName ? 1 : 0));
  // With a final release that has a pure wheel, a pre-release is not taken over it.
  const best = pure.find((entry) => !isPrerelease(entry.version)) ?? pure[0];
  if (best === undefined) {
    const versions = [...new Set(candidates.sort((a, b) => compareVersions(b.version, a.version)).map((entry) => entry.version.text))];
    return err({ kind: 'NoPureWheel', versions: versions.slice(0, 3), files: candidates.slice(0, 4).map((entry) => entry.file.fileName) });
  }
  if (best.file.sha256 === undefined) return err({ kind: 'NoHash', fileName: best.file.fileName });
  return ok({ file: best.file, wheel: best.wheel, version: best.version, sha256: best.file.sha256 });
}

export function describeNoCandidate(name: string, specifiers: SpecifierSet, reason: NoCandidate): string {
  const wanted = specifiers.length === 0 ? name : `${name}${formatSpecifierSet(specifiers)}`;
  switch (reason.kind) {
    case 'NoFiles':
      return `the package index has no files for ${name}`;
    case 'NoMatchingVersion':
      return `the package index has no version of ${wanted} that runs on this interpreter${reason.newest === undefined ? '' : ` (its newest is ${reason.newest})`}`;
    case 'NoPureWheel':
      return `${wanted} has no pure-Python wheel on the package index (${reason.versions.join(', ')} have only ${reason.files.join(', ')}); install takes pure-Python wheels and builds no source distribution`;
    case 'NoHash':
      return `the package index gives no sha256 for ${reason.fileName}, so it cannot be checked`;
  }
}
