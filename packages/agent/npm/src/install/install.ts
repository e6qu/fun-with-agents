// What an install changes, given what an earlier one placed, and what is said
// about each package once it is in place: whether its install scripts, which
// are never run, matter.

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { Manifest } from '../manifest/model.ts';
import type { PackageRecord, ScriptNeed } from '../model/model.ts';
import type { Placement } from '../plan/plan.ts';
import { compareLocations, isWithin } from '../layout/layout.ts';

export interface Changes {
  /** Already in place as the plan wants them. */
  readonly kept: readonly PackageRecord[];
  /** Locations to take out, outermost only: taking one out takes out what is nested in it. */
  readonly removals: readonly string[];
  /** In the order to place them: shallowest first. */
  readonly placements: readonly Placement[];
  /** What the plan has where a package in place brought one in its bundle: the bundle's is kept, as npm keeps it. */
  readonly provided: readonly Provided[];
}

/** A package a bundling package's tarball brought, at a location the plan has a package for. */
export interface Provided {
  readonly location: string;
  /** The location of the package whose tarball brought it. */
  readonly bundler: string;
}

/** A location a package's tarball filled from its bundle. */
export interface Bundle {
  readonly location: string;
  readonly bundler: string;
}

export function bundlesOf(record: PackageRecord): readonly Bundle[] {
  return record.bundled.map((location) => ({ location, bundler: record.location }));
}

/**
 * The bundle that already holds a location, if any. npm unpacks a package
 * that bundles dependencies before what is nested in it, and keeps what its
 * tarball brought in place of what it resolved for the same place
 * (arborist's reify, `loadBundlesAndUpdateTrees`); what the bundle lacks is
 * placed as resolved. Nothing goes at or inside a bundled package.
 */
export function bundleHolding(location: string, bundles: readonly Bundle[]): Option<Bundle> {
  const found = bundles.find((bundle) => isWithin(location, bundle.location));
  return found === undefined ? none : some(found);
}

/** The work that brings what is installed to what the plan wants. */
export function changesFor(plan: readonly Placement[], installed: readonly PackageRecord[]): Changes {
  const have = new Map(installed.map((record) => [record.location, record]));
  const replaced = new Set<string>();
  const kept: PackageRecord[] = [];
  const placements: Placement[] = [];
  const provided: Provided[] = [];
  const bundles: Bundle[] = [];
  const sorted = [...plan].sort((a, b) => compareLocations(a.location, b.location));
  for (const wanted of sorted) {
    const record = have.get(wanted.location);
    const same = record !== undefined && record.name === wanted.name && record.version === wanted.version && record.integrity === wanted.integrity;
    // A package placed again is unpacked into an empty place, so what is nested in it is placed again too.
    const inReplaced = [...replaced].some((outer) => isWithin(wanted.location, outer));
    // Shallowest first, so a bundling package kept in place is seen before what is nested in it.
    const holding = inReplaced ? none : bundleHolding(wanted.location, bundles);
    if (holding.kind === 'Some') {
      provided.push({ location: wanted.location, bundler: holding.value.bundler });
      continue;
    }
    if (same && !inReplaced) {
      kept.push(record);
      bundles.push(...bundlesOf(record));
      continue;
    }
    placements.push(wanted);
    replaced.add(wanted.location);
  }
  const wantedLocations = new Set(plan.map((p) => p.location));
  const stale = installed
    .map((record) => record.location)
    .filter((location) => !wantedLocations.has(location) || replaced.has(location))
    .sort(compareLocations);
  const removals: string[] = [];
  for (const location of stale) if (!removals.some((outer) => isWithin(location, outer))) removals.push(location);
  return { kept, removals, placements, provided };
}

const INSTALL_SCRIPTS: readonly string[] = ['preinstall', 'install', 'postinstall'];
const NATIVE_TOOLS: readonly string[] = ['node-gyp', 'prebuild-install', 'node-pre-gyp', 'node-gyp-build', 'prebuildify', 'cmake-js', 'napi-build'];

/**
 * Classifies a placed package by its `package.json` and whether it holds a
 * `binding.gyp`. npm runs `node-gyp rebuild` for a package with a
 * `binding.gyp` and no `install` or `preinstall` script of its own.
 */
export function scriptNeed(manifest: Manifest | undefined, bindingGyp: boolean): ScriptNeed {
  const scripts = manifest === undefined ? [] : manifest.scripts.filter((script) => INSTALL_SCRIPTS.includes(script.name));
  if (bindingGyp) return { kind: 'Native', reason: 'it has a binding.gyp' };
  if (manifest !== undefined && manifest.gypfile) return { kind: 'Native', reason: 'its package.json sets gypfile' };
  for (const script of scripts) {
    const tool = NATIVE_TOOLS.find((name) => script.command.includes(name));
    if (tool !== undefined) return { kind: 'Native', reason: `its ${script.name} script runs ${tool}` };
  }
  return scripts.length === 0 ? { kind: 'None' } : { kind: 'Scripts', names: scripts.map((script) => script.name) };
}
