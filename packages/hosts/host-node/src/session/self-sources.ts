// What the build is made of (section 16), read from the repository: its
// identity, its packages, its own sources and its design. The Node and Deno
// hosts read it when a session opens; the browser host's server reads it and
// serves it to the agent's Worker, which has no repository to read.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Option } from '@fwa/core';
import type { SourceFile } from '@fwa/self';
import type { SelfSources } from './assemble-session.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** The root of this repository. */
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

/** Each package's directory beneath `packages/`, as `<component>/<package>` (D53). */
function packageDirectories(): string[] {
  return readdirSync(join(repoRoot, 'packages'))
    .sort()
    .flatMap((component) => readdirSync(join(repoRoot, 'packages', component)).sort().map((name) => `${component}/${name}`));
}

function readSources(): SourceFile[] {
  const files: SourceFile[] = [];
  for (const directory of packageDirectories()) {
    const source = join(repoRoot, 'packages', directory, 'src');
    try {
      statSync(source);
    } catch {
      continue;
    }
    for (const file of walk(source, (path) => path.endsWith('.ts'))) {
      files.push({ path: relative(join(repoRoot, 'packages'), file), text: readFileSync(file, 'utf8') });
    }
  }
  return files;
}

function packages(): { name: string; version: string }[] {
  return packageDirectories().map((directory) => {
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
  return {
    identity: { name: 'fun-with-agents', version, commit: found.kind === 'Some' ? found.value : 'unversioned', host },
    packages: packages(),
    sources: readSources(),
    design: readFileSync(join(repoRoot, 'docs/DESIGN.md'), 'utf8'),
  };
}
