// The realm's Worker for the conformance tests: the shipped realm, unchanged,
// and beside it the workspace filesystem's conformance suite over the
// BlockStore this host gives the realm (`sqlite.ts`): SQLite on the sandbox
// origin's private files, in a Worker under the sandbox origin's policy (6,
// V3). The suite's databases are in a pool of their own, so the workspace's
// database is left alone.
//
// The realm fetches nothing, so the SQLite binary is the copy the frame hands
// the realm when it starts it. The shipped realm's listener is added when its
// module is evaluated, before this one, and reads the start message first.

import '../../src/web/realm-worker.ts';
import { conformanceCases } from '@fwa/workspace-host';
import type { ConformanceCase } from '@fwa/runtime/conformance';
import { blockStore, openSqlitePool } from '../../src/web/sqlite.ts';
import type { SqlitePool } from '../../src/web/sqlite.ts';
import { workerScope } from '../../src/web/worker-api.ts';
import { installConformance } from './conformance-hooks.ts';

let sqliteWasm: ArrayBuffer | undefined;
workerScope().addEventListener('message', (event) => {
  const data: unknown = event.data;
  if (sqliteWasm !== undefined || typeof data !== 'object' || data === null) return;
  const init: unknown = Reflect.get(data, 'init');
  const given: unknown = typeof init === 'object' && init !== null ? Reflect.get(init, 'sqliteWasm') : undefined;
  if (given instanceof ArrayBuffer) sqliteWasm = given.slice(0);
});

let pool: SqlitePool | undefined;
let databases = 0;

function newStore(): { readonly store: ReturnType<typeof blockStore>; readonly reopen: () => ReturnType<typeof blockStore> } {
  const opened = pool;
  if (opened === undefined) throw new Error('the pool is not open');
  databases += 1;
  const name = `blocks-${databases}.sqlite`;
  return { store: blockStore(opened.open(name)), reopen: () => blockStore(opened.open(name)) };
}

const cases: readonly ConformanceCase[] = conformanceCases(newStore).map((one) => ({
  name: one.name,
  run: async () => {
    const wasm = sqliteWasm;
    if (wasm === undefined) throw new Error('the realm was not started with the SQLite binary');
    pool ??= await openSqlitePool({ wasm, name: 'fwa-conformance-realm', files: 128, log: { info: (text) => console.log(`[sqlite] ${text}`), warn: (text) => console.warn(`[sqlite] ${text}`) } });
    one.run();
  },
}));

installConformance()('BlockStore on OPFS', cases);
