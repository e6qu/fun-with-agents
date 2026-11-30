// The Node runtime (P3): the realm is a child process under Node's permission
// model (7.3, section 11).

import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { none, some } from '@fwa/core';
import type { RuntimeHost } from './runtime-host.ts';

const here = dirname(fileURLToPath(import.meta.url));
/** Node's permission model also governs loading modules, so the realm must be able to read its own code. */
const codeRoot = resolve(here, '../../../..');

export function nodeHost(): RuntimeHost {
  return {
    name: 'node',
    binary: process.execPath,
    realmModule: resolve(here, '../realm/realm-node.ts'),
    // The permission model with read access to the realm's code and write access to its database
    // directory only. Network, child processes, workers, native addons and WASI stay denied.
    confinement: (realm) => {
      const directory = dirname(realm.database);
      return ['--permission', `--allow-fs-read=${codeRoot}`, `--allow-fs-read=${directory}`, `--allow-fs-write=${directory}`, '--no-warnings'];
    },
    // An empty environment: no secret can be inherited.
    environment: () => ({}),
    commit: (repository) => {
      try {
        return some(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
      } catch {
        return none;
      }
    },
  };
}
