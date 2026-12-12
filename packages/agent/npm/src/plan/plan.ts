// Which package goes where. Two ways in, as npm has:
//
//   - with a lock file (`package-lock.json` or `npm-shrinkwrap.json`, versions
//     2 and 3), the lock decides: every entry under `node_modules/` is placed
//     where the lock puts it, at the version and integrity it names;
//   - without one, the project's ranges are resolved against the registry's
//     packuments, and the tree is laid out as npm lays it out: each package
//     as high in `node_modules` as it can go, nested under the package that
//     needs it only when a different version already holds the higher place.
//
// Both give a plan: the packages to place, and the ones left out with the
// reason. Nothing here fetches; resolving asks its caller for the packuments
// it lacks and is run again with them.

import { err, hashText, none, ok, some } from '@fwa/core';
import type { Option, Result } from '@fwa/core';
import { maxSatisfying, parseRange, parseVersion, satisfies } from '../semver/semver.ts';
import type { Range, Version } from '../semver/semver.ts';
import type { DependencySpec, Lock, LockEntry, LockRoot, Manifest, Packument, PublishedVersion } from '../manifest/model.ts';
import { compareLocations, depthOf, isPackageName, isWithin, locationOf, locationParts, registryTarball, shasumIntegrity } from '../layout/layout.ts';

/** One package to put in place. */
export interface Placement {
  readonly location: string;
  /** The package's own name; the folder's may differ (an alias). */
  readonly name: string;
  readonly version: string;
  /** Under the configured registry. */
  readonly tarball: string;
  /** What the tarball must hash to, as an integrity string. */
  readonly integrity: string;
  /** Whether the lock or the registry says it has install scripts (they are never run). */
  readonly hasInstallScript: boolean;
  /** Whether it is built for some operating systems or processors only. */
  readonly platformSpecific: boolean;
}

/** A package left out, and why. */
export type Skip =
  /** Optional, and built for some platforms only: npm leaves it out where it does not fit, and nothing native runs in the sandbox. */
  | { readonly kind: 'PlatformOptional'; readonly location: string; readonly name: string }
  /** Its source is not the registry: a git repository, a file or folder, or a tarball elsewhere. */
  | { readonly kind: 'NotFromRegistry'; readonly location: string; readonly name: string; readonly source: string }
  /** Asked for with a kind of specifier install does not fetch (`workspace:`, `file:`, git, a URL). */
  | { readonly kind: 'UnsupportedSpec'; readonly by: string; readonly name: string; readonly spec: string }
  /** An optional dependency with no version to install. */
  | { readonly kind: 'OptionalUnavailable'; readonly by: string; readonly name: string; readonly reason: string }
  /** Inside a package that was left out. */
  | { readonly kind: 'InsideSkipped'; readonly location: string; readonly outer: string }
  /** Needed only by packages that were left out. */
  | { readonly kind: 'OnlyForSkipped'; readonly location: string; readonly name: string };

export interface Plan {
  /** In the order they can be placed: shallowest first. */
  readonly placements: readonly Placement[];
  readonly skipped: readonly Skip[];
}

export type PlanFailure =
  | { readonly kind: 'LockVersion'; readonly version: number }
  /** The lock was written for different dependencies than `package.json` now lists. */
  | { readonly kind: 'StaleLock'; readonly differences: readonly string[] }
  /** Entries that link to a folder of the project (npm workspaces, `file:` folders). */
  | { readonly kind: 'Linked'; readonly locations: readonly string[] }
  | { readonly kind: 'BadEntry'; readonly location: string; readonly detail: string }
  | { readonly kind: 'NoMatchingVersion'; readonly by: string; readonly name: string; readonly spec: string; readonly latest: Option<string> }
  | { readonly kind: 'UnknownPackage'; readonly by: string; readonly name: string }
  | { readonly kind: 'Conflict'; readonly by: string; readonly name: string; readonly detail: string }
  | { readonly kind: 'TooManyPackages'; readonly limit: number };

export function describePlanFailure(failure: PlanFailure): string {
  switch (failure.kind) {
    case 'LockVersion':
      return `the lock file is version ${failure.version}; only versions 2 and 3 (written by npm 7 and later) are read. Run without it, or bring a newer lock`;
    case 'StaleLock':
      return `package.json and the lock file disagree: ${failure.differences.slice(0, 10).join('; ')}${failure.differences.length > 10 ? `; and ${failure.differences.length - 10} more` : ''}. The lock must be brought up to date, or removed so the registry decides`;
    case 'Linked':
      return `the lock links ${failure.locations.slice(0, 5).join(', ')}${failure.locations.length > 5 ? ` and ${failure.locations.length - 5} more` : ''} to folders of the project (npm workspaces or file: dependencies), which install does not do`;
    case 'BadEntry':
      return `the lock's entry ${failure.location}: ${failure.detail}`;
    case 'NoMatchingVersion':
      return `no published version of ${failure.name} matches "${failure.spec}" (asked for by ${failure.by})${failure.latest.kind === 'Some' ? `; the latest is ${failure.latest.value}` : ''}`;
    case 'UnknownPackage':
      return `the registry has no package ${failure.name} (asked for by ${failure.by})`;
    case 'Conflict':
      return `${failure.by} needs ${failure.name}: ${failure.detail}`;
    case 'TooManyPackages':
      return `the project needs more than ${failure.limit} packages, the most one install may place`;
  }
}

export type Wanted =
  | { readonly kind: 'Range'; readonly name: string; readonly range: Range; readonly spec: string }
  | { readonly kind: 'Tag'; readonly name: string; readonly tag: string }
  | { readonly kind: 'Unsupported' };

/** What a dependency's specifier asks the registry for: a range, a tag, an alias of either; or nothing install fetches. */
export function wantedOf(spec: string): Wanted {
  let name = '';
  let rest = spec.trim();
  if (rest.startsWith('npm:')) {
    const alias = /^npm:((?:@[^/@]+\/)?[^/@]+)(?:@(.*))?$/.exec(rest);
    if (alias === null || !isPackageName(alias[1] ?? '')) return { kind: 'Unsupported' };
    name = alias[1] ?? '';
    rest = (alias[2] ?? '').trim();
  }
  // A folder, a link, a workspace, git, a URL, or GitHub's `owner/repository`.
  if (/^(workspace|file|link|git|git\+[a-z]+|github|gitlab|bitbucket|gist|https?):/.test(rest) || /^[^@][^\s]*\//.test(rest) || rest.startsWith('.') || rest.startsWith('/') || rest.startsWith('~/')) {
    return { kind: 'Unsupported' };
  }
  const range = parseRange(rest);
  if (range.ok) return { kind: 'Range', name, range: range.value, spec: rest === '' ? '*' : rest };
  if (/^[A-Za-z][A-Za-z0-9._-]*$/.test(rest)) return { kind: 'Tag', name, tag: rest };
  return { kind: 'Unsupported' };
}

/** The version a dependency gets from a packument: the `latest` tag's when it fits, else the highest that fits, not deprecated if there is one. */
export function chooseVersion(packument: Packument, wanted: Wanted): Option<PublishedVersion> {
  if (wanted.kind === 'Unsupported') return none;
  if (wanted.kind === 'Tag') {
    const tagged = packument.distTags.get(wanted.tag);
    return tagged === undefined ? none : find(packument, tagged);
  }
  const latestText = packument.distTags.get('latest');
  const latest = latestText === undefined ? none : find(packument, latestText);
  if (latest.kind === 'Some' && satisfies(latest.value.version, wanted.range)) return latest;
  const live = packument.versions.filter((v) => !v.deprecated);
  const pick = (from: readonly PublishedVersion[]): Option<PublishedVersion> => {
    const best = maxSatisfying(
      from.map((v) => v.version),
      wanted.range,
    );
    return best.kind === 'Some' ? find(packument, best.value.text) : none;
  };
  const chosen = pick(live);
  return chosen.kind === 'Some' ? chosen : pick(packument.versions);
}

function find(packument: Packument, text: string): Option<PublishedVersion> {
  const found = packument.versions.find((v) => v.version.text === text);
  return found === undefined ? none : some(found);
}

function integrityOf(published: PublishedVersion): Option<string> {
  if (published.integrity.kind === 'Some') return published.integrity;
  return published.shasum.kind === 'Some' ? shasumIntegrity(published.shasum.value) : none;
}

interface Edge {
  readonly name: string;
  readonly spec: string;
  readonly optional: boolean;
  /** A peer dependency: the package expects to share it with the package that needs it, so it is not nested inside it. */
  readonly peer: boolean;
}

function same(a: readonly DependencySpec[], b: readonly DependencySpec[], field: string): string[] {
  const out: string[] = [];
  const inLock = new Map(b.map((d) => [d.name, d.spec]));
  const inManifest = new Map(a.map((d) => [d.name, d.spec]));
  for (const [name, spec] of inManifest) {
    const locked = inLock.get(name);
    if (locked === undefined) out.push(`${field} ${name}@${spec} is not in the lock`);
    else if (locked !== spec) out.push(`${field} ${name} is "${spec}", and the lock has "${locked}"`);
  }
  for (const name of inLock.keys()) if (!inManifest.has(name)) out.push(`${field} ${name} is in the lock and no longer in package.json`);
  return out;
}

function staleness(manifest: Manifest, root: LockRoot): string[] {
  return [
    ...same(manifest.dependencies, root.dependencies, 'dependencies'),
    ...same(manifest.devDependencies, root.devDependencies, 'devDependencies'),
    ...same(manifest.optionalDependencies, root.optionalDependencies, 'optionalDependencies'),
    ...same(manifest.peerDependencies, root.peerDependencies, 'peerDependencies'),
  ];
}

/** The plan a lock file gives. `registry` is the configured registry's URL, ending in `/`. */
export function planFromLock(manifest: Manifest, lock: Lock, registry: string): Result<Plan, PlanFailure> {
  if (lock.lockfileVersion < 2) return err({ kind: 'LockVersion', version: lock.lockfileVersion });
  if (lock.root.kind === 'Some') {
    const differences = staleness(manifest, lock.root.value);
    if (differences.length > 0) return err({ kind: 'StaleLock', differences });
  }
  // Entries that are not under node_modules are the project's own folders: workspaces.
  const linked = lock.entries.filter((entry) => entry.link || !entry.location.startsWith('node_modules/')).map((entry) => entry.location);
  if (linked.length > 0) return err({ kind: 'Linked', locations: linked });

  const entries = [...lock.entries].sort((a, b) => compareLocations(a.location, b.location));
  const placements: Placement[] = [];
  const skipped: Skip[] = [];
  const left: string[] = [];
  for (const entry of entries) {
    const parts = locationParts(entry.location);
    if (parts.kind === 'None') return err({ kind: 'BadEntry', location: entry.location, detail: 'it is not a place in node_modules' });
    const outer = left.find((location) => isWithin(entry.location, location));
    if (outer !== undefined) {
      skipped.push({ kind: 'InsideSkipped', location: entry.location, outer });
      left.push(entry.location);
      continue;
    }
    // A package bundled in another comes in that package's own tarball.
    if (entry.inBundle && parts.value.length > 1) continue;
    const folder = parts.value[parts.value.length - 1] ?? '';
    const name = entry.name.kind === 'Some' ? entry.name.value : folder;
    if (!isPackageName(name)) return err({ kind: 'BadEntry', location: entry.location, detail: `"${name.slice(0, 80)}" is not a package name` });
    const placed = placeFromEntry(entry, name, registry);
    if (!placed.ok) return placed;
    if (placed.value.kind === 'Skip') {
      skipped.push(placed.value.skip);
      left.push(entry.location);
      continue;
    }
    placements.push(placed.value.placement);
  }
  return ok({ placements, skipped });
}

type EntryOutcome = { readonly kind: 'Place'; readonly placement: Placement } | { readonly kind: 'Skip'; readonly skip: Skip };

function placeFromEntry(entry: LockEntry, name: string, registry: string): Result<EntryOutcome, PlanFailure> {
  const platformSpecific = entry.os.length > 0 || entry.cpu.length > 0;
  if (platformSpecific && (entry.optional || entry.devOptional)) return ok({ kind: 'Skip', skip: { kind: 'PlatformOptional', location: entry.location, name } });
  if (entry.version.kind === 'None') return err({ kind: 'BadEntry', location: entry.location, detail: 'it gives no version' });
  const version = entry.version.value;
  // It goes into the tarball's URL: only a version as npm writes one, so that
  // `1.0.0/../../x` cannot ask the registry host for another path.
  const parsedVersion = parseVersion(version);
  if (!/^\d/.test(version) || parsedVersion.kind === 'None' || parsedVersion.value.text !== version) return err({ kind: 'BadEntry', location: entry.location, detail: `its version "${version.slice(0, 80)}" is not a version (semver)` });
  const tarball = registryTarball(registry, name, version, entry.resolved);
  if (tarball.kind === 'None') {
    const source = entry.resolved.kind === 'Some' ? entry.resolved.value : version;
    return ok({ kind: 'Skip', skip: { kind: 'NotFromRegistry', location: entry.location, name, source } });
  }
  if (entry.integrity.kind === 'None') return err({ kind: 'BadEntry', location: entry.location, detail: 'it gives no integrity, so what is fetched could not be checked' });
  return ok({ kind: 'Place', placement: { location: entry.location, name, version, tarball: tarball.value, integrity: entry.integrity.value, hasInstallScript: entry.hasInstallScript, platformSpecific } });
}

/** What the registry said about a name: its packument, or that it has no such package. */
export type Known = { readonly kind: 'Found'; readonly packument: Packument } | { readonly kind: 'Absent' };

export type Resolution =
  /** These packuments are needed before the tree can be laid out further. */
  | { readonly kind: 'Need'; readonly names: readonly string[] }
  | { readonly kind: 'Resolved'; readonly plan: Plan }
  | { readonly kind: 'Failed'; readonly failure: PlanFailure };

interface TreeNode {
  /** Undefined for the project itself. */
  readonly parent: TreeNode | undefined;
  readonly location: string;
  readonly name: string;
  readonly published: PublishedVersion | undefined;
  readonly children: Map<string, TreeNode>;
}

/** The edges a node's package has, in name order; an optional one replaces a required one of the same name. */
function edgesOf(manifest: { readonly dependencies: readonly DependencySpec[]; readonly optionalDependencies: readonly DependencySpec[]; readonly peerDependencies: readonly DependencySpec[]; readonly optionalPeers: readonly string[] }, dev: readonly DependencySpec[]): readonly Edge[] {
  const out = new Map<string, Edge>();
  // npm installs peer dependencies that are not optional (npm 7 and later).
  for (const d of manifest.peerDependencies) if (!manifest.optionalPeers.includes(d.name)) out.set(d.name, { name: d.name, spec: d.spec, optional: false, peer: true });
  for (const d of dev) out.set(d.name, { name: d.name, spec: d.spec, optional: false, peer: false });
  for (const d of manifest.dependencies) out.set(d.name, { name: d.name, spec: d.spec, optional: false, peer: false });
  for (const d of manifest.optionalDependencies) out.set(d.name, { name: d.name, spec: d.spec, optional: true, peer: false });
  return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function describeNode(node: TreeNode): string {
  return node.parent === undefined ? 'the project' : `${node.name}@${node.published?.version.text ?? '?'}`;
}

function isAncestor(ancestor: TreeNode, of: TreeNode): boolean {
  for (let at: TreeNode | undefined = of; at !== undefined; at = at.parent) if (at === ancestor) return true;
  return false;
}

/**
 * Lays out the tree a project without a lock needs, from the packuments
 * known so far. Run it again with more packuments while it answers `Need`:
 * each run starts from the project and is decided by what is known, so the
 * final run's layout does not depend on the order packuments arrived in.
 */
export function resolveTree(manifest: Manifest, known: ReadonlyMap<string, Known>, registry: string, maxPackages: number): Resolution {
  const root: TreeNode = { parent: undefined, location: '', name: manifest.name.kind === 'Some' ? manifest.name.value : '', published: undefined, children: new Map() };
  const placed: TreeNode[] = [];
  const skipped: Skip[] = [];
  const missing = new Set<string>();
  /** For each folder name, the nodes that found it, and the node they found. */
  const found = new Map<string, { readonly from: TreeNode; readonly target: TreeNode }[]>();
  /**
   * Optional packages built for particular systems. As npm does, they are laid out like any other, with what they
   * need, so that the tree is the one npm lays out; then they are left out, with what only they need.
   */
  const platformOptional = new Set<TreeNode>();
  const record = (from: TreeNode, folder: string, target: TreeNode, optional: boolean): void => {
    const list = found.get(folder) ?? [];
    list.push({ from, target });
    found.set(folder, list);
    if (!optional) platformOptional.delete(target);
  };
  /** Whether a package of this folder name at `at` would hide, from a node beneath it, the one that node already found higher up. */
  const wouldHide = (at: TreeNode, folder: string): boolean =>
    (found.get(folder) ?? []).some((use) => isAncestor(at, use.from) && use.target.parent !== undefined && use.target.parent !== at && isAncestor(use.target.parent, at));

  // As npm does, the next package whose dependencies are placed is the shallowest in the tree, then the first by place:
  // which of two versions takes the higher place depends on it.
  const pending: TreeNode[] = [root];
  for (;;) {
    let first = 0;
    for (let i = 1; i < pending.length; i++) if (comesFirst(pending[i], pending[first])) first = i;
    const node = pending[first];
    if (node === undefined) break;
    pending[first] = pending[pending.length - 1] ?? node;
    pending.pop();
    const published = node.published;
    // A bundled dependency comes in its package's tarball, with what it needs, and is not looked for elsewhere.
    const edges = published === undefined ? edgesOf(manifest, manifest.devDependencies) : edgesOf(published, []).filter((edge) => !published.bundled.includes(edge.name));
    for (const edge of edges) {
      const by = describeNode(node);
      const wanted = wantedOf(edge.spec);
      if (wanted.kind === 'Unsupported') {
        skipped.push({ kind: 'UnsupportedSpec', by, name: edge.name, spec: edge.spec });
        continue;
      }
      if (!isPackageName(edge.name)) return { kind: 'Failed', failure: { kind: 'Conflict', by, name: edge.name.slice(0, 80), detail: 'it is not a package name' } };
      const name = wanted.name === '' ? edge.name : wanted.name;
      // Where it would be found from here, and the highest place it could go.
      // A place that would hide what a package beneath it already found is no place for it, nor is any above it up to
      // what was found; the walk goes on, since what was found may be what this edge wants too.
      const walk = (from: TreeNode): { readonly candidate: TreeNode | undefined; readonly reuse: TreeNode | undefined } => {
        let candidate: TreeNode | undefined;
        let hiding = false;
        for (let at: TreeNode | undefined = from; at !== undefined; at = at.parent) {
          const there = at.children.get(edge.name);
          if (there !== undefined) {
            const fitting = there.name === name && there.published !== undefined && fits(there.published.version, wanted);
            return { candidate, reuse: fitting ? there : undefined };
          }
          hiding = hiding || wouldHide(at, edge.name);
          if (!hiding) candidate = at;
        }
        return { candidate, reuse: undefined };
      };
      // A peer goes beside the package that needs it, as npm puts it; inside it only when there is no room beside it.
      const beside = edge.peer && node.parent !== undefined ? walk(node.parent) : undefined;
      const { candidate, reuse } = beside !== undefined && (beside.reuse !== undefined || beside.candidate !== undefined) ? beside : walk(node);
      if (reuse !== undefined) {
        record(node, edge.name, reuse, edge.optional);
        continue;
      }
      const knownName = known.get(name);
      if (knownName === undefined) {
        missing.add(name);
        continue;
      }
      if (knownName.kind === 'Absent') {
        if (edge.optional) {
          skipped.push({ kind: 'OptionalUnavailable', by, name: edge.name, reason: 'the registry has no such package' });
          continue;
        }
        return { kind: 'Failed', failure: { kind: 'UnknownPackage', by, name } };
      }
      const chosen = chooseVersion(knownName.packument, wanted);
      if (chosen.kind === 'None') {
        if (edge.optional) {
          skipped.push({ kind: 'OptionalUnavailable', by, name: edge.name, reason: `no version matches "${edge.spec}"` });
          continue;
        }
        const latest = knownName.packument.distTags.get('latest');
        return { kind: 'Failed', failure: { kind: 'NoMatchingVersion', by, name, spec: edge.spec, latest: latest === undefined ? none : some(latest) } };
      }
      const published = chosen.value;
      const platformSpecific = published.os.length > 0 || published.cpu.length > 0;
      if (candidate === undefined) return { kind: 'Failed', failure: { kind: 'Conflict', by, name: edge.name, detail: 'two of its dependencies of that name ask for different versions' } };
      const location = candidate.parent === undefined ? locationOf([edge.name]) : `${candidate.location}/node_modules/${edge.name}`;
      const child: TreeNode = { parent: candidate, location, name, published, children: new Map() };
      candidate.children.set(edge.name, child);
      if (platformSpecific && edge.optional) platformOptional.add(child);
      record(node, edge.name, child, edge.optional);
      placed.push(child);
      if (placed.length - platformOptional.size > maxPackages) return { kind: 'Failed', failure: { kind: 'TooManyPackages', limit: maxPackages } };
      pending.push(child);
    }
  }
  if (missing.size > 0) return { kind: 'Need', names: [...missing].sort() };

  // What the project needs once the optional packages for other systems are left out.
  const uses = new Map<TreeNode, TreeNode[]>();
  for (const list of found.values()) for (const use of list) uses.set(use.from, [...(uses.get(use.from) ?? []), use.target]);
  const needed = new Set<TreeNode>([root]);
  const reach: TreeNode[] = [root];
  for (let next = reach.pop(); next !== undefined; next = reach.pop()) {
    for (const target of uses.get(next) ?? []) {
      if (needed.has(target) || platformOptional.has(target)) continue;
      needed.add(target);
      reach.push(target);
    }
  }
  const placements: Placement[] = [];
  for (const node of placed) {
    const published = node.published;
    if (published === undefined) continue;
    if (platformOptional.has(node)) {
      skipped.push({ kind: 'PlatformOptional', location: node.location, name: node.name });
      continue;
    }
    if (!needed.has(node)) {
      skipped.push({ kind: 'OnlyForSkipped', location: node.location, name: node.name });
      continue;
    }
    const by = describeNode(node);
    const tarball = registryTarball(registry, node.name, published.version.text, some(published.tarball));
    if (tarball.kind === 'None') {
      skipped.push({ kind: 'NotFromRegistry', location: node.location, name: node.name, source: published.tarball });
      continue;
    }
    const integrity = integrityOf(published);
    if (integrity.kind === 'None') return { kind: 'Failed', failure: { kind: 'Conflict', by, name: node.name, detail: `the registry gives no integrity or shasum for ${published.version.text}, so what is fetched could not be checked` } };
    placements.push({
      location: node.location,
      name: node.name,
      version: published.version.text,
      tarball: tarball.value,
      integrity: integrity.value,
      hasInstallScript: published.hasInstallScript,
      platformSpecific: published.os.length > 0 || published.cpu.length > 0,
    });
  }
  placements.sort((a, b) => compareLocations(a.location, b.location));
  // A package whose tarball could not be placed takes what is nested in it with it.
  const left = skipped.filter((s) => s.kind === 'NotFromRegistry').map((s) => (s.kind === 'NotFromRegistry' ? s.location : ''));
  const kept = placements.filter((p) => {
    const outer = left.find((location) => p.location !== location && isWithin(p.location, location));
    if (outer === undefined) return true;
    skipped.push({ kind: 'InsideSkipped', location: p.location, outer });
    return false;
  });
  return { kind: 'Resolved', plan: { placements: kept, skipped } };
}

function comesFirst(a: TreeNode | undefined, b: TreeNode | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const depthA = a.parent === undefined ? 0 : depthOf(a.location);
  const depthB = b.parent === undefined ? 0 : depthOf(b.location);
  return depthA !== depthB ? depthA < depthB : compareText(a.location, b.location) < 0;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fits(version: Version, wanted: Wanted): boolean {
  if (wanted.kind === 'Range') return satisfies(version, wanted.range);
  // A tag is resolved to one version; a package already in place of any version answers it only when it is the same one.
  return false;
}

/**
 * What a plan resolved without a lock was resolved from: the registry and
 * the four dependency lists of `package.json`, in a fixed order. The same
 * key means the same request of the registry, so the plan kept from then is
 * the plan now, as the lock npm writes would be.
 */
export function planKey(manifest: Manifest, registry: string): string {
  const lines = [`registry ${registry}`];
  const sections: readonly (readonly [string, readonly DependencySpec[]])[] = [
    ['dependencies', manifest.dependencies],
    ['devDependencies', manifest.devDependencies],
    ['optionalDependencies', manifest.optionalDependencies],
    ['peerDependencies', manifest.peerDependencies],
  ];
  for (const [section, specs] of sections) {
    lines.push(`[${section}]`);
    for (const spec of [...specs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) lines.push(`${spec.name}\t${spec.spec}`);
  }
  lines.push(`[optionalPeers] ${[...manifest.optionalPeers].sort().join(' ')}`);
  return hashText(lines.join('\n'));
}
