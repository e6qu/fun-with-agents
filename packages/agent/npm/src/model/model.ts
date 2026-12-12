// What crosses between the `npm_install` tool and the workspace realm, and the
// record the realm keeps of each package it placed. The tool decides what goes
// where and fetches through the egress proxy; the realm checks each tarball
// again, unpacks it, and writes it, one package per filesystem transaction.

import { describeFsError } from '@fwa/core';
import type { FsError, LayerId, Option, WorkspacePath } from '@fwa/core';
import type { Plan } from '../plan/plan.ts';

/** A package to place at one location of one project, and where it came from. */
export interface PackageSource {
  /** The project directory whose `node_modules` holds it. */
  readonly directory: WorkspacePath;
  readonly location: string;
  readonly name: string;
  readonly version: string;
  /** The integrity the tarball was checked against. */
  readonly integrity: string;
  /** The URL the tarball was fetched from. */
  readonly source: string;
}

/** What a package's install scripts would have done, had they been run. They never are. */
export type ScriptNeed =
  | { readonly kind: 'None' }
  /** Builds or fetches a native addon: the package cannot work in the sandbox, which runs no native code. */
  | { readonly kind: 'Native'; readonly reason: string }
  /** Has install scripts of another kind; the package may or may not work without them. */
  | { readonly kind: 'Scripts'; readonly names: readonly string[] };

/** What was placed: written by the realm beside the project, read back by the tool. */
export interface PackageRecord extends PackageSource {
  readonly files: number;
  readonly bytes: number;
  readonly scripts: ScriptNeed;
  /** The executables its `package.json` declares, which were not linked into `node_modules/.bin`. */
  readonly bin: readonly string[];
  /**
   * The locations of the packages its tarball brought in its own `node_modules`
   * (its bundled dependencies and what they need), in place with it. Nothing
   * is placed at or inside them: as npm does, the bundle's copy is the one kept.
   */
  readonly bundled: readonly string[];
}

export interface FoundLock {
  readonly file: 'npm-shrinkwrap.json' | 'package-lock.json';
  readonly text: string;
}

/**
 * The plan an install without a lock resolved, kept beside the records, and
 * what it was resolved from: an install from the same dependencies places the
 * same tree without reading the registry's packuments again, as npm would
 * from the lock it writes.
 */
export interface RememberedPlan {
  /** A hash of the registry and the dependency lists of `package.json`. */
  readonly key: string;
  readonly plan: Plan;
}

export type NpmRequest =
  /** What the project holds: its `package.json`, its lock, and what earlier installs placed. */
  | { readonly kind: 'Survey'; readonly layer: LayerId; readonly directory: WorkspacePath; readonly maxFileBytes: number }
  /** Unpacks a tarball at `source.location`, in place of what an earlier install put there and everything nested in it. */
  | { readonly kind: 'Place'; readonly layer: LayerId; readonly source: PackageSource; readonly tarball: Uint8Array; readonly maxUnpackedBytes: number }
  /** Takes out what an earlier install placed at a location, and everything nested in it. */
  | { readonly kind: 'Remove'; readonly layer: LayerId; readonly directory: WorkspacePath; readonly location: string }
  /** Keeps the plan an install without a lock resolved, in place of any kept before. */
  | { readonly kind: 'Remember'; readonly layer: LayerId; readonly directory: WorkspacePath; readonly remembered: RememberedPlan };

export type NpmRealmFailure =
  | { readonly kind: 'NotADirectory'; readonly directory: WorkspacePath }
  | { readonly kind: 'FileTooLarge'; readonly path: WorkspacePath; readonly size: number; readonly limit: number }
  | { readonly kind: 'BadLocation'; readonly location: string }
  | { readonly kind: 'IntegrityMismatch'; readonly location: string; readonly integrity: string }
  | { readonly kind: 'BadArchive'; readonly location: string; readonly detail: string }
  | { readonly kind: 'UnpackedTooLarge'; readonly location: string; readonly limit: number }
  /** Something is already at a place install would write, and no install of this project put it there. */
  | { readonly kind: 'NotPlacedHere'; readonly path: WorkspacePath }
  | { readonly kind: 'NotRecorded'; readonly location: string }
  | { readonly kind: 'Filesystem'; readonly error: FsError };

export type NpmReply =
  | {
      readonly kind: 'Surveyed';
      readonly manifest: Option<string>;
      readonly lock: Option<FoundLock>;
      readonly installed: readonly PackageRecord[];
      /** Locations whose record is there and whose package is not (it was removed by other means). */
      readonly stale: readonly string[];
      /** Records that could not be read, by path: what is at their locations is not taken to be installed. */
      readonly unreadable: readonly string[];
      /** The plan the last install without a lock resolved; none when there is none, or it cannot be read. */
      readonly remembered: Option<RememberedPlan>;
    }
  | {
      readonly kind: 'Placed';
      readonly record: PackageRecord;
      /** Links and special files in the tarball, which were not written. */
      readonly skipped: readonly string[];
    }
  | { readonly kind: 'Removed' }
  | { readonly kind: 'Remembered' }
  | { readonly kind: 'NpmFailed'; readonly failure: NpmRealmFailure };

export function describeNpmRealmFailure(failure: NpmRealmFailure): string {
  switch (failure.kind) {
    case 'NotADirectory':
      return `${failure.directory} is not a directory of the workspace`;
    case 'FileTooLarge':
      return `${failure.path} holds ${failure.size} bytes, more than the ${failure.limit} that are read`;
    case 'BadLocation':
      return `"${failure.location.slice(0, 200)}" is not a place in node_modules`;
    case 'IntegrityMismatch':
      return `the tarball for ${failure.location} does not match its integrity ${failure.integrity}`;
    case 'BadArchive':
      return `the tarball for ${failure.location} cannot be read: ${failure.detail}`;
    case 'UnpackedTooLarge':
      return `the tarball for ${failure.location} unpacks to more than the ${failure.limit} bytes left for this install`;
    case 'NotPlacedHere':
      return `${failure.path} is already there and was not put there by npm_install; remove it, then install again`;
    case 'NotRecorded':
      return `nothing installed by npm_install is recorded at ${failure.location}`;
    case 'Filesystem':
      return describeFsError(failure.error);
  }
}
