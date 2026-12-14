// What the build is made of (section 16), read from the repository: its
// identity, its packages, its own sources (with the pure packages' suites) and
// its design. The Node and Deno
// hosts read it when a session opens; the browser host's server reads it and
// serves it to the agent's Worker, which has no repository to read.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Option } from '@fwa/core';
import { SUITES_IN_SELF } from '@fwa/self';
import type { SourceFile } from '@fwa/self';
import type { SelfSources } from './assemble-session.ts';

const here = dirname(fileURLToPath(import.meta.url));

export const repoRoot = resolve(here, '../../../../..');

function walk(directory: string, accept: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory).sort()) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, accept));
    else if (accept(full)) out.push(full);
  }
  return out;
}

/** Finder can leave .DS_Store at either level. Only directories are packages. */
function directories(parent: string): string[] {
  return readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .map((entry) => entry.name)
    .sort();
}

/** Each package's directory beneath `packages/`, as `<component>/<package>` (D53). */
export function packageDirectories(root: string): string[] {
  return directories(root).flatMap((component) => directories(join(root, component)).map((name) => `${component}/${name}`));
}

/** Each package's `src`, and the `test` of the pure packages (17.2, V11). */
function readSources(paths: readonly string[]): SourceFile[] {
  const files: SourceFile[] = [];
  const suites = new Set(SUITES_IN_SELF);
  for (const directory of paths) {
    for (const part of suites.has(directory) ? ['src', 'test'] : ['src']) {
      const source = join(repoRoot, 'packages', directory, part);
      try {
        statSync(source);
      } catch {
        // A suite named in SUITES_IN_SELF is there; a package without a src is not a fault.
        if (part === 'test') throw new Error(`${directory} is named in SUITES_IN_SELF and has no test directory`);
        continue;
      }
      for (const file of walk(source, (path) => path.endsWith('.ts'))) {
        files.push({ path: relative(join(repoRoot, 'packages'), file), text: readFileSync(file, 'utf8') });
      }
    }
  }
  return files;
}

function packages(paths: readonly string[]): { name: string; version: string }[] {
  return paths.map((directory) => {
    const manifest: unknown = JSON.parse(readFileSync(join(repoRoot, 'packages', directory, 'package.json'), 'utf8'));
    const read = (key: string): string => (typeof manifest === 'object' && manifest !== null && key in manifest ? String(Reflect.get(manifest, key)) : '');
    return { name: read('name'), version: read('version') };
  });
}

/**
 * Reads what the build is made of. `host` is the host the agent runs on, as
 * its identity names it; `commit` reads the commit checked out at a directory.
 */
export function readSelfSources(host: string, commit: (repository: string) => Option<string>): SelfSources {
  const root: unknown = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const version = typeof root === 'object' && root !== null && 'version' in root && typeof root.version === 'string' ? root.version : '0.0.0';
  const found = commit(repoRoot);
  const paths = packageDirectories(join(repoRoot, 'packages'));
  return {
    identity: { name: 'fun-with-agents', version, commit: found.kind === 'Some' ? found.value : 'unversioned', host },
    packages: packages(paths),
    sources: readSources(paths),
    design: readFileSync(join(repoRoot, 'docs/DESIGN.md'), 'utf8'),
  };
}
