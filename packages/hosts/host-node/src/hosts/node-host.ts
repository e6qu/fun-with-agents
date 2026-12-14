// The Node runtime (P3): the realm is a child process under Node's permission
// model (7.3, section 11).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { none, some } from '@fwa/core';
import type { RuntimeHost } from './runtime-host.ts';

const here = dirname(fileURLToPath(import.meta.url));
const codeRoot = resolve(here, '../../../../..');

/** The directory of the workspace package `@fwa/<name>`: `packages/<component>/<name>` (D53). */
function packageDirectory(name: string): string {
  const found = readdirSync(join(codeRoot, 'packages')).filter((component) => existsSync(join(codeRoot, 'packages', component, name, 'package.json')));
  const [component] = found;
  if (component === undefined || found.length > 1) throw new Error(`the package @fwa/${name} is not in exactly one component directory of packages/`);
  return join(codeRoot, 'packages', component, name);
}

/** The workspace package this one is, and those it depends on, as `@fwa/<name>`. */
function dependencies(name: string): readonly string[] {
  const manifest: unknown = JSON.parse(readFileSync(join(packageDirectory(name), 'package.json'), 'utf8'));
  if (typeof manifest !== 'object' || manifest === null || Reflect.get(manifest, 'name') !== `@fwa/${name}`) {
    throw new Error(`${join(packageDirectory(name), 'package.json')} is not the package @fwa/${name}`);
  }
  const listed: unknown = Reflect.get(manifest, 'dependencies');
  if (typeof listed !== 'object' || listed === null) return [];
  return Object.keys(listed).flatMap((dependency) => (dependency.startsWith('@fwa/') ? [dependency.slice('@fwa/'.length)] : []));
}

/**
 * Node's permission model also governs loading modules, so the realm must be
 * able to read its own code: this package and the workspace packages it
 * depends on, and the installed third-party modules. Nothing else of the
 * repository: a program that leaves Pyodide (D10) reads what the realm may,
 * and the evaluation's graders and held-out tasks (D19), the history and the
 * documents are not for it.
 */
function realmCode(): readonly string[] {
  const seen = new Set<string>();
  const visit = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const next of dependencies(name)) visit(next);
  };
  visit('host-node');
  return [...[...seen].sort().map(packageDirectory), join(codeRoot, 'node_modules')];
}

export function nodeHost(): RuntimeHost {
  const code = realmCode();
  return {
    name: 'node',
    binary: process.execPath,
    realmModule: resolve(here, '../realm/realm-node.ts'),
    // The permission model with read access to the realm's code and binaries and write access to its
    // database directory only. Network, child processes, workers, native addons and WASI stay denied.
    confinement: (realm) => {
      const directory = dirname(realm.database);
      const binaries = [
        realm.quickjsWasm,
        ...realm.wasiTools.map((tool) => tool.wasm),
        ...(realm.python.kind === 'Pyodide' ? [realm.python.wasm, realm.python.stdlib, realm.python.lock] : []),
        ...(realm.typescript.kind === 'Compiler' ? [realm.typescript.source, ...realm.typescript.libraries] : []),
      ];
      return [
        '--permission',
        // Run before both the realm and its independent containment probe.
        ...(process.platform === 'darwin' ? [`--import=${new URL('../realm/darwin-environment.ts', import.meta.url).href}`] : []),
        ...[...code, ...binaries, directory].map((path) => `--allow-fs-read=${path}`),
        `--allow-fs-write=${directory}`,
        // No eval and no Function from text: Pyodide hands Python real JavaScript objects, whose
        // constructors reach Function. Without code generation that route plants nothing (H1).
        '--disallow-code-generation-from-strings',
        '--no-warnings',
      ];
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
    // Not under the permission model: on Node it allows listening on a Unix-domain socket only together with every
    // other kind of network access. The process holds no secret, runs no program itself, and starts its realm
    // confined as above (section 28).
    sandboxProcess: (sandboxes, name, _signals) => ({ command: process.execPath, args: ['--no-warnings', resolve(here, '../sandbox/sandbox-node.ts'), sandboxes, name], env: {} }),
  };
}
