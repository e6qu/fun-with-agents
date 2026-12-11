// `npm_install` (design 7.6, which extends 7.2): a project's npm dependencies,
// put into its `node_modules` from a configured registry, through the egress
// proxy. The tool decides what goes where (from the lock when there is one,
// otherwise by resolving the ranges of `package.json` against the registry)
// and fetches; the workspace realm checks each tarball again, unpacks it and
// writes it, one package per filesystem transaction, and keeps a record of it
// outside the project. An install that stops part-way (a deadline, a failed
// download) leaves whole packages only, and the next one continues from the
// records.
//
// No install script is ever run, and no executable is linked into
// `node_modules/.bin`: the sandbox's shell runs no program by name (7.4).

import { WorkspacePath, err, mayRead, mayReplaceTree, ok, textPayload } from '@fwa/core';
import type { Denial, Result, ToolRunOutcome } from '@fwa/core';
import { fields, string } from '@fwa/codec';
import { bundleHolding, bundlesOf, changesFor, describeNpmRealmFailure, describePlanFailure, isWithin, planFromLock, planKey, readLock, readManifest, resolveTree } from '@fwa/npm';
import type { Bundle, Known, Manifest, NpmRealmFailure, NpmReply, NpmRequest, PackageRecord, Placement, Plan, PlanFailure, Provided, Skip } from '@fwa/npm';
import { agentTool, describe } from '../registry/definition.ts';
import type { AgentTool, CallContext } from '../registry/definition.ts';
import { DownloadBudget, describeRegistryFailure, fetchPackument, fetchTarball } from './registry.ts';
import type { RegistryContext, RegistryFailure } from './registry.ts';

/** The settings `npm_install` runs under. All of them come from the configuration. */
export type NpmSettings =
  /** No registry is configured: the tool refuses. */
  | { readonly kind: 'Off' }
  | {
      readonly kind: 'Registry';
      /** The registry's address, `https://`, ending in `/`. */
      readonly url: string;
      /** The most packages one project's `node_modules` may hold. */
      readonly maxPackages: number;
      /** The most bytes one install may fetch: packuments and tarballs. */
      readonly maxDownloadBytes: number;
      /** The most bytes the unpacked packages of one project may hold. */
      readonly maxUnpackedBytes: number;
      /** The most bytes one file of the workspace may hold; `package.json` and the lock are read up to it. */
      readonly maxFileBytes: number;
    };

export interface NpmHost {
  readonly npm: {
    readonly settings: NpmSettings;
    /** The workspace realm's side of the tool. */
    readonly realm: (request: NpmRequest) => Promise<NpmReply>;
  };
}

/** How many requests to the registry are in flight at once. */
const CONCURRENCY = 8;

type OwnFailure =
  | { readonly kind: 'InvalidPath'; readonly detail: string }
  | { readonly kind: 'NoPackageJson'; readonly detail: string }
  | { readonly kind: 'BadPackageJson'; readonly detail: string }
  | { readonly kind: 'BadLock'; readonly detail: string };

type Failure =
  | { readonly from: 'Own'; readonly failure: OwnFailure }
  | { readonly from: 'Plan'; readonly failure: PlanFailure }
  | { readonly from: 'Registry'; readonly failure: RegistryFailure }
  | { readonly from: 'Realm'; readonly failure: NpmRealmFailure };

function failed(found: Failure, progress: string): ToolRunOutcome {
  const sentence =
    found.from === 'Own'
      ? found.failure.detail
      : found.from === 'Plan'
        ? describePlanFailure(found.failure)
        : found.from === 'Registry'
          ? describeRegistryFailure(found.failure)
          : describeNpmRealmFailure(found.failure);
  return { kind: 'Failed', message: `${found.failure.kind}: ${sentence}.${progress}` };
}

function denied(denial: Denial): ToolRunOutcome {
  return { kind: 'Denied', denial };
}

function unexpected(reply: NpmReply): never {
  throw new Error(`npm: the workspace answered with ${reply.kind}`);
}

function pathIn(directory: WorkspacePath, name: string): WorkspacePath {
  const joined = WorkspacePath.resolve(directory, name);
  if (!joined.ok) throw new Error(`npm: ${name} is not a path inside ${directory}`);
  return joined.value;
}

/** Runs `work` over `items` with at most `limit` in flight, in no particular order, and stops at the first failure. */
async function each<T, F>(items: readonly T[], limit: number, work: (item: T) => Promise<Result<void, F>>): Promise<Result<void, F>> {
  let next = 0;
  let failure: { readonly error: F } | undefined;
  const lane = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const item = items[next++];
      if (item === undefined) return;
      const done = await work(item);
      if (!done.ok && failure === undefined) failure = { error: done.error };
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return failure === undefined ? ok(undefined) : err(failure.error);
}

/** The packuments resolving asks for, fetched until the tree is laid out. */
async function resolveFromRegistry(context: RegistryContext, manifest: Manifest, maxPackages: number): Promise<Result<{ readonly plan: Plan; readonly packuments: number }, Failure>> {
  const known = new Map<string, Known>();
  for (;;) {
    const resolution = resolveTree(manifest, known, context.registry, maxPackages);
    if (resolution.kind === 'Resolved') return ok({ plan: resolution.plan, packuments: known.size });
    if (resolution.kind === 'Failed') return err({ from: 'Plan', failure: resolution.failure });
    const fetched = await each(resolution.names, CONCURRENCY, async (name): Promise<Result<void, RegistryFailure>> => {
      const answer = await fetchPackument(context, name);
      if (!answer.ok) return answer;
      known.set(name, answer.value);
      return ok(undefined);
    });
    if (!fetched.ok) return err({ from: 'Registry', failure: fetched.error });
  }
}

/** A promise that never rejects: what it threw is kept and thrown again when it is looked at. */
type Settled<T> = { readonly kind: 'Value'; readonly value: T } | { readonly kind: 'Thrown'; readonly cause: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value): Settled<T> => ({ kind: 'Value', value }),
    (cause: unknown): Settled<T> => ({ kind: 'Thrown', cause }),
  );
}

function unwrap<T>(settled: Settled<T>): T {
  if (settled.kind === 'Thrown') throw settled.cause;
  return settled.value;
}

interface Placed {
  readonly records: PackageRecord[];
  /** Links and special files that tarballs held, which were not written. */
  readonly skipped: string[];
  /** Planned packages a bundling package placed now already brought in its tarball: not fetched, and not placed over. */
  readonly provided: Provided[];
}

/**
 * Fetches the tarballs, several at a time, and places them in order, so a
 * package's folder is in place before anything nested in it. Stops at the
 * first failure; what was placed by then stays, each package whole. A
 * bundling package's tarball brings packages the plan may also have at those
 * places, which can be known only once it is unpacked: those are left as the
 * bundle has them, as npm leaves them, and what the bundle lacks is placed.
 */
async function placeAll(
  host: NpmHost,
  call: CallContext,
  context: RegistryContext,
  directory: WorkspacePath,
  placements: readonly Placement[],
  unpackedLeft: number,
  inPlace: readonly Bundle[],
  done: Placed,
): Promise<Result<void, Failure>> {
  const bundles: Bundle[] = [...inPlace];
  // The downloads under way, by index; each is let go once placed, so no more than a few tarballs are held at once.
  const downloads = new Map<number, Promise<Settled<Result<Uint8Array, RegistryFailure>>>>();
  let started = 0;
  let left = unpackedLeft;
  for (let index = 0; index < placements.length; index++) {
    for (; started < Math.min(placements.length, index + CONCURRENCY); started++) {
      const ahead = placements[started];
      if (ahead === undefined) break;
      // What is nested in a package not yet placed waits for it: that package's bundle may hold the place.
      if (placements.slice(index, started).some((outer) => isWithin(ahead.location, outer.location))) break;
      if (bundleHolding(ahead.location, bundles).kind === 'None') downloads.set(started, settle(fetchTarball(context, ahead.tarball, ahead.name, ahead.version, ahead.integrity)));
    }
    const placement = placements[index];
    const download = downloads.get(index);
    downloads.delete(index);
    if (placement === undefined) break;
    const holding = bundleHolding(placement.location, bundles);
    if (holding.kind === 'Some') {
      done.provided.push({ location: placement.location, bundler: holding.value.bundler });
      continue;
    }
    if (download === undefined) throw new Error(`npm: no download was started for ${placement.location}`);
    const tarball = unwrap(await download);
    if (!tarball.ok) return err({ from: 'Registry', failure: tarball.error });
    const reply = await host.npm.realm({
      kind: 'Place',
      layer: call.layer,
      source: { directory, location: placement.location, name: placement.name, version: placement.version, integrity: placement.integrity, source: placement.tarball },
      tarball: tarball.value,
      maxUnpackedBytes: Math.max(0, left),
    });
    if (reply.kind === 'NpmFailed') return err({ from: 'Realm', failure: reply.failure });
    if (reply.kind !== 'Placed') return unexpected(reply);
    left -= reply.record.bytes;
    done.records.push(reply.record);
    bundles.push(...bundlesOf(reply.record));
    for (const path of reply.skipped) done.skipped.push(`${placement.location}/${path}`);
  }
  return ok(undefined);
}

function size(bytes: number): string {
  if (bytes < 1000) return `${bytes} bytes`;
  return bytes < 1_000_000 ? `${(bytes / 1000).toFixed(1)} kB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function folderName(location: string): string {
  const parts = location.split('node_modules/');
  return (parts[parts.length - 1] ?? location).replace(/\/$/, '');
}

/** Items as a sentence's list, each once, the first `most` of them. */
function listed(all: readonly string[], most = 20): string {
  const items = [...new Set(all)];
  return items.length <= most ? items.join(', ') : `${items.slice(0, most).join(', ')} and ${items.length - most} more`;
}

function describeSkip(skip: Skip): string {
  switch (skip.kind) {
    case 'PlatformOptional':
      return `${skip.name} (optional, built for particular systems)`;
    case 'NotFromRegistry':
      return `${skip.name} at ${skip.location} (from ${skip.source.slice(0, 120)}, not the registry)`;
    case 'UnsupportedSpec':
      return `${skip.name} "${skip.spec.slice(0, 80)}" asked for by ${skip.by} (not a registry version)`;
    case 'OptionalUnavailable':
      return `${skip.name}, optional, asked for by ${skip.by} (${skip.reason})`;
    case 'InsideSkipped':
      return `${skip.location} (inside ${skip.outer}, which was left out)`;
    case 'OnlyForSkipped':
      return `${skip.name} at ${skip.location} (needed only by packages left out)`;
  }
}

const ROOT_SCRIPTS: readonly string[] = ['preinstall', 'install', 'postinstall', 'prepare'];

interface Summary {
  readonly directory: WorkspacePath;
  readonly from: string;
  readonly plan: Plan;
  readonly manifest: Manifest;
  readonly kept: readonly PackageRecord[];
  /** Planned packages that bundles already in place brought. */
  readonly provided: readonly Provided[];
  readonly removed: number;
  readonly placed: Placed;
  readonly budget: DownloadBudget;
}

function summary(s: Summary): string {
  const all = [...s.kept, ...s.placed.records];
  const bytes = all.reduce((sum, record) => sum + record.bytes, 0);
  const files = all.reduce((sum, record) => sum + record.files, 0);
  const lines = [
    `Installed the npm dependencies of ${s.directory} ${s.from}: ${count(all.length, 'package', 'packages')} in ${s.directory === '/' ? '' : s.directory}/node_modules (${count(files, 'file', 'files')}, ${size(bytes)}).`,
    `${s.placed.records.length} placed now, ${s.kept.length} already in place${s.removed > 0 ? `, ${s.removed} taken out` : ''}; ${size(s.budget.used)} fetched.`,
  ];
  const native = all.filter((record) => record.scripts.kind === 'Native');
  if (native.length > 0) {
    lines.push(`Not usable in the sandbox, which runs no native code; these build or fetch a native addon in an install script: ${listed(native.map((record) => `${record.name}@${record.version} (${record.scripts.kind === 'Native' ? record.scripts.reason : ''})`))}.`);
  }
  const scripted = all.filter((record) => record.scripts.kind === 'Scripts');
  if (scripted.length > 0) {
    lines.push(`Install scripts were not run (none ever are); these have some and may or may not work without them: ${listed(scripted.map((record) => `${record.name}@${record.version} (${record.scripts.kind === 'Scripts' ? record.scripts.names.join(', ') : ''})`))}.`);
  }
  const platform = [...new Set(s.plan.skipped.flatMap((skip) => (skip.kind === 'PlatformOptional' ? [skip.name] : [])))];
  const forPlatform = s.plan.skipped.filter((skip) => skip.kind === 'OnlyForSkipped').length;
  if (platform.length > 0) {
    lines.push(
      `Left out, as npm leaves them out on another platform: ${count(platform.length, 'optional package', 'optional packages')} built for particular systems, such as native binaries, which the sandbox cannot run${forPlatform > 0 ? `, and ${count(forPlatform, 'package', 'packages')} only they need` : ''}: ${listed(platform, 5)}.`,
    );
  }
  const provided = [...s.provided, ...s.placed.provided];
  if (provided.length > 0) {
    lines.push(
      `Kept as the tarballs of ${listed(provided.map((p) => folderName(p.bundler)), 5)} bundle them, as npm keeps them, in place of what was resolved for the same ${provided.length === 1 ? 'place' : 'places'}: ${listed(provided.map((p) => p.location), 10)}.`,
    );
  }
  const other = s.plan.skipped.filter((skip) => skip.kind !== 'PlatformOptional' && skip.kind !== 'OnlyForSkipped');
  if (other.length > 0) lines.push(`Left out: ${listed(other.map(describeSkip))}.`);
  if (s.placed.skipped.length > 0) lines.push(`Symbolic links and special files in tarballs, not written: ${listed(s.placed.skipped)}.`);
  const bins = [...new Set(all.filter((record) => record.bin.length > 0).map((record) => `${folderName(record.location)} (${record.bin.join(', ')})`))];
  if (bins.length > 0) {
    lines.push(`Executables were not linked into node_modules/.bin, because the shell runs no program by name; ${count(bins.length, 'package declares', 'packages declare')} some: ${listed(bins, 10)}.`);
  }
  const rootScripts = s.manifest.scripts.filter((script) => ROOT_SCRIPTS.includes(script.name)).map((script) => script.name);
  if (rootScripts.length > 0) lines.push(`The project's own ${rootScripts.join(', ')} scripts were not run.`);
  if (s.manifest.workspaces) lines.push('The project declares npm workspaces; their own dependencies were not installed.');
  return lines.join('\n');
}

interface InstallInput {
  readonly directory: string;
}

const npmInstall = agentTool<InstallInput, NpmHost>(
  describe(
    'npm_install',
    'Mutating',
    [
      'Install the npm dependencies of a project directory into its node_modules, from the configured registry, as npm does: dependencies, devDependencies and optionalDependencies of package.json.',
      'With a package-lock.json (or npm-shrinkwrap.json) of npm 7 or later, the lock decides every version and where it goes; it must agree with package.json. Without one, the ranges are resolved against the registry and the tree is laid out as npm lays it out; that tree is kept outside the project and installed again, without asking the registry, while the dependencies in package.json stay the same, as a lock would be.',
      'Every tarball is checked against its integrity before it is unpacked.',
      'No install script is run, ever. Packages that build a native addon are named in the result as not usable; executables are not linked into node_modules/.bin.',
      'Packages from git, a URL or a folder are left out and named. Calling it again after a change to package.json or the lock, or after an install that stopped part-way, brings node_modules up to date without fetching what is already in place.',
    ].join(' '),
  ),
  fields<InstallInput>({ directory: string }, { directory: 'The project directory, which holds package.json: absolute, or relative to the working directory, such as ".".' }),
  async (input, host, call) => {
    const settings = host.npm.settings;
    if (settings.kind === 'Off') return denied({ kind: 'NotSupported', feature: 'npm_install with no npm registry in the configuration' });
    const resolved = WorkspacePath.resolve(call.parameters.workingDirectory, input.directory);
    if (!resolved.ok) return failed({ from: 'Own', failure: { kind: 'InvalidPath', detail: `"${input.directory.slice(0, 200)}" is not a path of the workspace: expected ${resolved.error.expected}` } }, '');
    const directory = resolved.value;
    for (const file of ['package.json', 'package-lock.json', 'npm-shrinkwrap.json']) {
      const readable = mayRead(call.parameters, pathIn(directory, file));
      if (!readable.ok) return denied(readable.error);
    }
    // Packages are written sight unseen: none of their files may land in a read-only zone (18.4, 30.1).
    const writable = mayReplaceTree(call.parameters, pathIn(directory, 'node_modules'));
    if (!writable.ok) return denied(writable.error);

    const survey = await host.npm.realm({ kind: 'Survey', layer: call.layer, directory, maxFileBytes: settings.maxFileBytes });
    if (survey.kind === 'NpmFailed') return failed({ from: 'Realm', failure: survey.failure }, '');
    if (survey.kind !== 'Surveyed') return unexpected(survey);
    if (survey.manifest.kind === 'None') return failed({ from: 'Own', failure: { kind: 'NoPackageJson', detail: `${directory} holds no package.json` } }, '');
    const manifest = readManifest(survey.manifest.value);
    if (!manifest.ok) return failed({ from: 'Own', failure: { kind: 'BadPackageJson', detail: `${pathIn(directory, 'package.json')} cannot be read at ${manifest.error.path}: expected ${manifest.error.expected}, found ${manifest.error.found}` } }, '');

    const budget = new DownloadBudget(settings.maxDownloadBytes);
    const context: RegistryContext = { fetch: call.fetch, signal: call.signal, registry: settings.url, budget };
    let plan: Plan;
    let from: string;
    if (survey.lock.kind === 'Some') {
      const lockFile = survey.lock.value.file;
      const lock = readLock(survey.lock.value.text);
      if (!lock.ok) return failed({ from: 'Own', failure: { kind: 'BadLock', detail: `${pathIn(directory, lockFile)} cannot be read at ${lock.error.path}: expected ${lock.error.expected}, found ${lock.error.found}` } }, '');
      const planned = planFromLock(manifest.value, lock.value, settings.url);
      if (!planned.ok) return failed({ from: 'Plan', failure: planned.error }, '');
      if (planned.value.placements.length > settings.maxPackages) return failed({ from: 'Plan', failure: { kind: 'TooManyPackages', limit: settings.maxPackages } }, '');
      plan = planned.value;
      from = `as ${lockFile} has them`;
    } else {
      const key = planKey(manifest.value, settings.url);
      const remembered = survey.remembered;
      if (remembered.kind === 'Some' && remembered.value.key === key && remembered.value.plan.placements.length <= settings.maxPackages) {
        plan = remembered.value.plan;
        from = 'as an earlier install resolved them (no lock file; the dependencies of package.json are as they were then, so the registry was not asked again)';
      } else {
        const planned = await resolveFromRegistry(context, manifest.value, settings.maxPackages);
        if (!planned.ok) return failed(planned.error, '');
        plan = planned.value.plan;
        from = `resolved against the registry (no lock file; ${planned.value.packuments} packuments read)`;
        // Kept before anything is placed, so an install that stops part-way continues with the same tree.
        const kept = await host.npm.realm({ kind: 'Remember', layer: call.layer, directory, remembered: { key, plan } });
        if (kept.kind === 'NpmFailed') return failed({ from: 'Realm', failure: kept.failure }, '');
        if (kept.kind !== 'Remembered') return unexpected(kept);
      }
    }

    const changes = changesFor(plan.placements, survey.installed);
    for (const location of [...survey.stale, ...changes.removals]) {
      const removed = await host.npm.realm({ kind: 'Remove', layer: call.layer, directory, location });
      if (removed.kind === 'NpmFailed') return failed({ from: 'Realm', failure: removed.failure }, '');
      if (removed.kind !== 'Removed') return unexpected(removed);
    }
    const keptBytes = changes.kept.reduce((sum, record) => sum + record.bytes, 0);
    const placed: Placed = { records: [], skipped: [], provided: [] };
    const outcome = await placeAll(host, call, context, directory, changes.placements, settings.maxUnpackedBytes - keptBytes, changes.kept.flatMap(bundlesOf), placed);
    if (!outcome.ok) {
      const progress = ` ${placed.records.length} of ${changes.placements.length} packages were placed before it stopped, each whole; calling npm_install again continues from there`;
      return failed(outcome.error, progress);
    }
    return { kind: 'Succeeded', content: textPayload(summary({ directory, from, plan, manifest: manifest.value, kept: changes.kept, provided: changes.provided, removed: survey.stale.length + changes.removals.length, placed, budget })) };
  },
);

export const npmTools: readonly AgentTool<NpmHost>[] = [npmInstall];
