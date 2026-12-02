// I1, section 29.2: a part is usable without the rest. Its declared
// dependencies, followed through the workspace, must not reach the session
// (`@fwa/runtime`) or the Python interpreter, and no file of the part may
// import the session. pnpm links only declared dependencies, so a part that
// imported one it does not declare would not resolve when installed alone.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

interface Manifest {
  readonly directory: string;
  readonly dependencies: readonly string[];
}

function manifests(): ReadonlyMap<string, Manifest> {
  const found = new Map<string, Manifest>();
  const packages = join(repository, 'packages');
  for (const component of readdirSync(packages)) {
    if (!statSync(join(packages, component)).isDirectory()) continue;
    for (const name of readdirSync(join(packages, component))) {
      const directory = join(packages, component, name);
      let text: string;
      try {
        text = readFileSync(join(directory, 'package.json'), 'utf8');
      } catch {
        continue;
      }
      const parsed: { name: string; dependencies?: Record<string, string> } = JSON.parse(text);
      found.set(parsed.name, { directory, dependencies: Object.keys(parsed.dependencies ?? {}) });
    }
  }
  return found;
}

/** Every package `name` brings with it when installed: workspace packages followed, others named. */
function closure(all: ReadonlyMap<string, Manifest>, name: string): ReadonlySet<string> {
  const seen = new Set<string>();
  const visit = (current: string): void => {
    for (const dependency of all.get(current)?.dependencies ?? []) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      visit(dependency);
    }
  };
  visit(name);
  return seen;
}

function sources(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules') continue;
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) out.push(...sources(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

const SESSION = '@fwa/runtime';
/** What brings the Python interpreter. */
const INTERPRETER = ['@fwa/python', 'pyodide'];

/** Each part that stands alone, and what it must not bring with it. */
const PARTS: readonly (readonly [string, readonly string[]])[] = [
  ['@fwa/core', [SESSION, ...INTERPRETER]],
  ['@fwa/codec', [SESSION, ...INTERPRETER]],
  ['@fwa/git', [SESSION, ...INTERPRETER]],
  ['@fwa/ports', [SESSION, ...INTERPRETER, '@fwa/tools']],
  ['@fwa/egress', [SESSION, ...INTERPRETER]],
  ['@fwa/provider-anthropic', [SESSION, ...INTERPRETER, '@fwa/tools', '@fwa/egress']],
  ['@fwa/provider-openai', [SESSION, ...INTERPRETER, '@fwa/tools', '@fwa/egress']],
  // The realm runs Python, so it brings the interpreter; it does not bring the session or the agent's tools.
  ['@fwa/workspace-host', [SESSION, '@fwa/tools']],
  ['@fwa/ui-web', [SESSION, ...INTERPRETER]],
];

test('I1, 29.2: a provider, the realm, the ports and the pure packages install without the session; a provider without the interpreter', () => {
  const all = manifests();
  for (const [part, forbidden] of PARTS) {
    assert.ok(all.has(part), `${part} is a package of this repository`);
    const brought = closure(all, part);
    for (const name of forbidden) assert.ok(!brought.has(name), `${part} brings ${name} with it: ${[...brought].sort().join(', ')}`);
  }
});

test('I1, 29.2: no file of a provider or of the realm imports the session', () => {
  const all = manifests();
  const importsSession = new RegExp(`(from|import\\()\\s*'${SESSION}(/[^']*)?'`);
  for (const part of ['@fwa/provider-anthropic', '@fwa/provider-openai', '@fwa/workspace-host', '@fwa/ports', '@fwa/git']) {
    const manifest = all.get(part);
    assert.ok(manifest !== undefined, part);
    const files = sources(manifest.directory);
    assert.ok(files.length > 0, `${part} has sources`);
    for (const file of files) assert.doesNotMatch(readFileSync(file, 'utf8'), importsSession, `${relative(repository, file)} imports ${SESSION}`);
  }
});
