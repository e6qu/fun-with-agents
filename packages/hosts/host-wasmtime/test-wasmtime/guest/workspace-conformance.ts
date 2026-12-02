// The workspace filesystem's conformance suite (`conformanceCases`) as a
// component: the same cases as on Node, Deno and Cloudflare, on the BlockStore
// the realm component uses, over the wasmtime host's SQLite. Each case gets a
// database of its own; `reopen` is a second connection to it, as a restarted
// realm would open.

import { conformanceCases } from '@fwa/workspace-host';
import type { ConformanceCase } from '@fwa/workspace-host';
import { blockStore, openDatabase } from '../../src/guest/sql.ts';

let made = 0;

const cases: readonly ConformanceCase[] = conformanceCases(() => {
  made += 1;
  const name = `case-${made}.sqlite`;
  return { store: blockStore(openDatabase(name)), reopen: () => blockStore(openDatabase(name)) };
});

export const conformance = {
  names(): string[] {
    return cases.map((entry) => entry.name);
  },
  run(index: number): void {
    const entry = cases[index];
    if (entry === undefined) throw new Error(`there is no case ${index}`);
    try {
      entry.run();
    } catch (cause) {
      throw cause instanceof Error ? `${cause.message}\n${cause.stack ?? ''}` : String(cause);
    }
  },
};
