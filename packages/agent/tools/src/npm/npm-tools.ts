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
import { fields, string } from '@fwa/codec';
import { agentTool, describe } from '../registry/definition.ts';
import type { AgentTool } from '../registry/definition.ts';
import type { NpmReply, NpmRequest } from '@fwa/npm/protocol';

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

export interface InstallInput {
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
    // The work is loaded on first use (npm-install-run.ts).
    const { runNpmInstall } = await import('./npm-install-run.ts');
    return runNpmInstall(input, host, call);
  },
);

export const npmTools: readonly AgentTool<NpmHost>[] = [npmInstall];
