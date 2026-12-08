// The Worker `runner.test.ts` runs in local workerd: the event store's
// conformance suite and the actor runner's (the actor contract, DESIGN 8.4),
// each case in a Durable Object of its own, on the object's SQL storage as the
// agent's object keeps its log there.
//
// `runnerConformanceCasesApart` is not run here: it gives each actor a database
// of its own, synchronously, in one process, and an object has one database and
// reaches another only by an asynchronous call.

import { DurableObject } from 'cloudflare:workers';
import { sqlStore } from '@fwa/runtime';
import { runnerConformanceCases, storeConformanceCases } from '@fwa/runtime/conformance';
import type { ConformanceCase, StoreUnderTest } from '@fwa/runtime/conformance';
import { objectStoreConnection } from '../../src/store/object-sql.ts';
import type { DurableStorage, ObjectNamespace } from '../../src/platform/platform.ts';

const SUITES = {
  store: storeConformanceCases,
  runner: runnerConformanceCases,
} as const satisfies { readonly [suite: string]: (open: () => StoreUnderTest) => readonly ConformanceCase[] };

type Suite = keyof typeof SUITES;

function suiteOf(name: string | null): Suite {
  if (name === 'store' || name === 'runner') return name;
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
