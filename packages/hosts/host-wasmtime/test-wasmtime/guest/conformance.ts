// Conformance suites as a component, over the wasmtime host's SQLite: the same
// cases as on Node, Deno, the browser and Cloudflare. The workspace
// filesystem's (`conformanceCases`) on the BlockStore the realm component
// uses; the Store's and the fact graph's on the connections the agent
// component uses. Each case gets a database of its own; `reopen` is a second
// connection to it, as a restarted component would open. And the Egress
// port's, on the egress proxy the agent component makes (`guestEgress`), over
// the suite's stand-in for the network: this component has no wasi:http.

import { conformanceCases } from '@fwa/workspace-host';
import { sqlStore } from '@fwa/runtime';
import { egressConformanceCases, sqlStoreConformanceCases, storeConformanceCases } from '@fwa/runtime/conformance';
import { guestEgress } from '../../src/guest/egress.ts';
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
  ...egressConformanceCases((world) => guestEgress(world.network, Date.now)({ parameters: world.parameters, secrets: world.secrets, initialUsage: world.initialUsage, handedOut: [] })),
];

export const conformance = {
  names(): string[] {
    return cases.map((entry) => entry.name);
  },
  /**
   * Runs case `index`. A case that waits returns a promise, and ComponentizeJS
   * runs the component's event loop (its timers, and its streams' callbacks)
   * until that promise settles, before the call returns to the host.
   */
  async run(index: number): Promise<void> {
    const entry = cases[index];
    if (entry === undefined) throw `there is no case ${index}`;
    try {
      await entry.run();
    } catch (cause) {
      // The bindings take a thrown string as the result's error; anything else thrown would end the component.
      throw cause instanceof Error ? `${cause.message}\n${cause.stack ?? ''}` : String(cause);
    }
  },
};
