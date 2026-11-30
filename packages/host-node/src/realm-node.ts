// The realm's entry on Node. It is started under Node's permission model with
// no network, no child processes, no workers and write access to its database
// directory only, and with an empty environment. The check below is S6 for
// this runtime.

import { constants as fsConstants } from 'node:fs';
import process from 'node:process';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { startRealm } from './realm.ts';

function uncontained(database: string): Option<string> {
  const permission = process.permission;
  if (permission === undefined) return some('the permission model is not enabled');
  const forbidden: readonly (readonly [string, string])[] = [
    ['net', 'network access'],
    ['child', 'starting processes'],
    ['worker', 'starting worker threads'],
    ['addon', 'loading native addons'],
    ['wasi', 'WASI'],
  ];
  for (const [scope, what] of forbidden) {
    if (permission.has(scope)) return some(`${what} is allowed`);
  }
  if (permission.has('fs.write', '/')) return some('the whole filesystem is writable');
  if (!permission.has('fs.write', database)) return some('the workspace database is not writable');
  const visible = Object.keys(process.env);
  if (visible.length > 0) return some(`the environment is not empty (${visible.length} variables)`);
  return none;
}

/**
 * Pyodide's Emscripten runtime, seeing Node, sets up a Node filesystem backend
 * the realm never mounts, and reads the file-open flags for it through
 * `process.binding`, an internal the permission model rightly blocks. The same
 * constants are public as `fs.constants`; this hands it those and nothing else.
 */
function provideFsConstants(): void {
  Object.defineProperty(process, 'binding', {
    configurable: true,
    value: (name: string): { readonly fs: typeof fsConstants } => {
      if (name === 'constants') return { fs: fsConstants };
      throw new Error(`process.binding("${name}") is not available in the workspace realm`);
    },
  });
}

startRealm({ uncontained: (database) => Promise.resolve(uncontained(database)), beforePython: provideFsConstants });
