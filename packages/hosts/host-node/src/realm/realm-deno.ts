// The realm's entry on Deno. It is started under Deno's permission model with
// network, child processes, native code, the environment and system
// information each denied, remote code off, and files only in its database
// directory and at the executors' binaries. The check below is S6 for this
// runtime.

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { deno } from '../hosts/deno-api.ts';
import type { DenoPermission } from '../hosts/deno-api.ts';
import { DENO_IMPORT_HOSTS } from '../hosts/deno-host.ts';
import { startRealm } from './realm.ts';

async function uncontained(database: string): Promise<Option<string>> {
  const state = (permission: DenoPermission): string => deno().permissions.querySync(permission).state;
  // Denied, not merely not granted: only a stated denial is certain to stay one.
  const forbidden: readonly (readonly [DenoPermission, string])[] = [
    [{ name: 'net' }, 'network access'],
    [{ name: 'run' }, 'starting processes'],
    [{ name: 'ffi' }, 'loading native code'],
    [{ name: 'env' }, 'reading the environment'],
    [{ name: 'sys' }, 'reading system information'],
    ...DENO_IMPORT_HOSTS.map((host): readonly [DenoPermission, string] => [{ name: 'import', host }, `importing code from ${host}`]),
  ];
  for (const [permission, what] of forbidden) {
    if (state(permission) !== 'denied') return some(`${what} is not denied`);
  }
  if (state({ name: 'import' }) === 'granted') return some('importing code from any host is allowed');
  if (state({ name: 'read' }) === 'granted' || state({ name: 'read', path: '/' }) === 'granted') return some('the whole filesystem is readable');
  if (state({ name: 'write' }) === 'granted' || state({ name: 'write', path: '/' }) === 'granted') return some('the whole filesystem is writable');
  if (state({ name: 'write', path: database }) !== 'granted') return some('the workspace database is not writable');
  return none;
}

// Deno answers Pyodide's question about file-open flags itself; nothing to prepare. Deno does not make
// standard input non-blocking, so a read of it with nothing there would wait: a kill sent while a program
// runs synchronously is read once the program has ended, and the program is left to its time limit (7.1).
startRealm({ uncontained, beforePython: () => undefined, readInputNow: none });
