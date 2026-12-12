// The Worker `runner.test.ts` runs in local workerd: the event store's
// conformance suite and the actor runner's (the actor contract, DESIGN 8.4),
// each case in a Durable Object of its own, on the object's SQL storage as the
// agent's object keeps its log there; and the Egress port's, as the agent
// object has it: a relay client calling the egress Worker's relay handler
// through `egressWorkerFetch`, here in the same isolate instead of over the
// service binding, with a stand-in for the network beyond it.
//
// `runnerConformanceCasesApart` is not run here: it gives each actor a database
// of its own, synchronously, in one process, and an object has one database and
// reaches another only by an asynchronous call.

import { DurableObject } from 'cloudflare:workers';
import { none } from '@fwa/core';
import { createCredentialMint, keepNowhere, fetchTransport, relayEgressProxy, relayHandler } from '@fwa/egress';
import type { EgressProxy } from '@fwa/egress';
import { sqlStore } from '@fwa/runtime';
import { egressConformanceCases, runnerConformanceCases, storeConformanceCases } from '@fwa/runtime/conformance';
import type { ConformanceCase, EgressWorld, StoreUnderTest } from '@fwa/runtime/conformance';
import { EGRESS_CALLER_ORIGIN, EGRESS_ORIGIN, egressWorkerFetch } from '../../src/egress/egress-names.ts';
import { objectStoreConnection } from '../../src/store/object-sql.ts';
import type { DurableStorage, ObjectNamespace } from '../../src/platform/platform.ts';

const EGRESS_TOKEN = 'egress-conformance-token-0123456789abcdef';

/** The agent object's egress, over the egress Worker's handler, as `agent-object.ts` and `egress-worker.ts` make them. */
function cloudflareEgress(world: EgressWorld): EgressProxy {
  const transport = fetchTransport(world.network);
  const handler = relayHandler({
    parameters: world.parameters,
    secrets: world.secrets,
    transport,
    mint: createCredentialMint({ transport, now: Date.now, keep: keepNowhere }),
    appOrigin: EGRESS_CALLER_ORIGIN,
    token: EGRESS_TOKEN,
    maxRequestBytes: 1_000_000,
    maxConcurrent: 4,
    observe: { now: Date.now, refused: () => undefined, record: () => undefined },
  });
  return relayEgressProxy({
    relay: EGRESS_ORIGIN,
    token: () => EGRESS_TOKEN,
    fetch: egressWorkerFetch({ fetch: async (request) => (await handler)(request) }),
    parameters: world.parameters,
    initialUsage: world.initialUsage,
    handedOut: [],
    now: Date.now,
    traceparent: () => none,
  });
}

const SUITES = {
  store: storeConformanceCases,
  runner: runnerConformanceCases,
  // The egress suite uses no store.
  egress: () => egressConformanceCases(cloudflareEgress),
} as const satisfies { readonly [suite: string]: (open: () => StoreUnderTest) => readonly ConformanceCase[] };

type Suite = keyof typeof SUITES;

function suiteOf(name: string | null): Suite {
  if (name === 'store' || name === 'runner' || name === 'egress') return name;
  throw new Error(`no suite ${String(name)}`);
}

function listed(suite: Suite): readonly string[] {
  return SUITES[suite](() => {
    throw new Error('listing the cases makes no store');
  }).map((entry) => entry.name);
}

export class Cases extends DurableObject {
  private async runCase(suite: Suite, index: number): Promise<object> {
    const storage: DurableStorage = this.ctx.storage;
    let made = false;
    const cases = SUITES[suite](() => {
      // An object has one database: a case that asks for a second has finished with the first, so it is emptied.
      if (made) this.empty();
      made = true;
      return { store: sqlStore(objectStoreConnection(storage), 'object'), reopen: () => sqlStore(objectStoreConnection(storage), 'object') };
    });
    const entry = cases[index];
    if (entry === undefined) return { name: `case ${index}`, passed: false, error: 'no such case' };
    try {
      await entry.run();
      return { name: entry.name, passed: true };
    } catch (cause) {
      return { name: entry.name, passed: false, error: cause instanceof Error ? `${cause.message}\n${cause.stack ?? ''}` : String(cause) };
    }
  }

  private empty(): void {
    const sql = this.ctx.storage.sql;
    const made = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray();
    for (const row of made) sql.exec(`DROP TABLE IF EXISTS "${String(row['name'])}"`);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    return Response.json(await this.runCase(suiteOf(url.searchParams.get('suite')), Number(url.searchParams.get('index'))));
  }
}

export default {
  async fetch(request: Request, env: { readonly CASES: ObjectNamespace }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/cases') return Response.json(listed(suiteOf(url.searchParams.get('suite'))));
    if (url.pathname === '/case') {
      const object = url.searchParams.get('object');
      if (object === null) return new Response('no object named', { status: 400 });
      return env.CASES.get(env.CASES.idFromName(object)).fetch(request);
    }
    return new Response('not found', { status: 404 });
  },
};
