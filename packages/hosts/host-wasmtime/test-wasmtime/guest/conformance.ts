// Conformance suites as a component, over the wasmtime host's SQLite: the same
// cases as on Node, Deno, the browser and Cloudflare. The workspace
// filesystem's (`conformanceCases`) on the BlockStore the realm component
// uses; the Store's and the fact graph's on the connections the agent
// component uses. Each case gets a database of its own; `reopen` is a second
// connection to it, as a restarted component would open.

import { conformanceCases } from '@fwa/workspace-host';
import { sqlStore } from '@fwa/runtime';
import { sqlStoreConformanceCases, storeConformanceCases } from '@fwa/runtime/conformance';
import { blockStore, factStore, openDatabase, storeConnection } from '../../src/guest/sql.ts';

let made = 0;

/** A new database: the host lets this component open only databases named so (section 11, W9). */
function newDatabase(): string {
  made += 1;
  return `case-${made}.sqlite`;
}

interface Case {
  readonly name: string;
  readonly run: () => void | Promise<void>;
}

const cases: readonly Case[] = [
  ...conformanceCases(() => {
    const name = newDatabase();
    return { store: blockStore(openDatabase(name)), reopen: () => blockStore(openDatabase(name)) };
  }),
  ...storeConformanceCases(() => {
    const name = newDatabase();
    return { store: sqlStore(storeConnection(openDatabase(name)), name), reopen: () => sqlStore(storeConnection(openDatabase(name)), name) };
  }),
  ...sqlStoreConformanceCases(() => {
    const name = newDatabase();
    return { store: factStore(openDatabase(name)), reopen: () => factStore(openDatabase(name)) };
  }),
];

export const conformance = {
  names(): string[] {
    return cases.map((entry) => entry.name);
  },
  run(index: number): void {
    const entry = cases[index];
    if (entry === undefined) throw new Error(`there is no case ${index}`);
    try {
      const ran = entry.run();
      // The component's call returns when the case has run: a case that waits cannot be run this way.
      if (ran instanceof Promise) throw new Error('the case is asynchronous; this component runs only synchronous cases');
    } catch (cause) {
      throw cause instanceof Error ? `${cause.message}\n${cause.stack ?? ''}` : String(cause);
    }
  },
};
