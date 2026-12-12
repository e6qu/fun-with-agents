// What npm install reads: a project's `package.json`, its lock file, and the
// registry's description of a package (its "packument"). These are the domain
// types; `codecs.ts` reads the JSON into them and keeps only what install uses.

import type { Option } from '@fwa/core';
import type { Version } from '../semver/semver.ts';

/** One entry of `dependencies` and the like: the name the project uses, and what it asks for. */
export interface DependencySpec {
  readonly name: string;
  readonly spec: string;
}

export interface Script {
  readonly name: string;
  readonly command: string;
}

/** A `package.json`: the project's own, or one inside an installed package. */
export interface Manifest {
  readonly name: Option<string>;
  readonly version: Option<string>;
  readonly dependencies: readonly DependencySpec[];
  readonly devDependencies: readonly DependencySpec[];
  readonly optionalDependencies: readonly DependencySpec[];
  readonly peerDependencies: readonly DependencySpec[];
  /** Peer dependencies that `peerDependenciesMeta` marks optional. */
  readonly optionalPeers: readonly string[];
  readonly scripts: readonly Script[];
  /** `"gypfile": true`: the package builds a native addon with node-gyp. */
  readonly gypfile: boolean;
  /** The names of the executables `bin` declares. */
  readonly bin: readonly string[];
  /** Whether the project declares npm workspaces. */
  readonly workspaces: boolean;
}

/** One published version, as the registry's abbreviated packument describes it. */
export interface PublishedVersion {
  readonly version: Version;
  readonly dependencies: readonly DependencySpec[];
  readonly optionalDependencies: readonly DependencySpec[];
  readonly peerDependencies: readonly DependencySpec[];
  readonly optionalPeers: readonly string[];
  readonly tarball: string;
  readonly integrity: Option<string>;
  readonly shasum: Option<string>;
  /** Platforms the version is for; empty when it is for all of them. */
  readonly os: readonly string[];
  readonly cpu: readonly string[];
  readonly hasInstallScript: boolean;
  readonly deprecated: boolean;
  /** The dependencies that come inside its own tarball (`bundleDependencies`), which are not fetched. */
  readonly bundled: readonly string[];
}

export interface Packument {
  readonly name: string;
  readonly distTags: ReadonlyMap<string, string>;
  /** Versions whose number is not a semantic version are left out. */
  readonly versions: readonly PublishedVersion[];
}

/** One entry of a lock file's `packages`, other than the project's own. */
export interface LockEntry {
  /** Its key: where it is installed, such as `node_modules/a/node_modules/@s/b`. */
  readonly location: string;
  /** The package's real name when it differs from the folder's (an alias). */
  readonly name: Option<string>;
  readonly version: Option<string>;
  readonly resolved: Option<string>;
  readonly integrity: Option<string>;
  /** A link to a folder of the project (workspaces, `file:` dependencies). */
  readonly link: boolean;
  readonly dev: boolean;
  readonly optional: boolean;
  readonly devOptional: boolean;
  /** Part of its parent's own tarball (`bundleDependencies`). */
  readonly inBundle: boolean;
  readonly os: readonly string[];
  readonly cpu: readonly string[];
  readonly hasInstallScript: boolean;
}

/** The project's own entry in the lock: what it asked for when the lock was written. */
export interface LockRoot {
  readonly dependencies: readonly DependencySpec[];
  readonly devDependencies: readonly DependencySpec[];
  readonly optionalDependencies: readonly DependencySpec[];
  readonly peerDependencies: readonly DependencySpec[];
}

export interface Lock {
  readonly lockfileVersion: number;
  readonly root: Option<LockRoot>;
  readonly entries: readonly LockEntry[];
}
