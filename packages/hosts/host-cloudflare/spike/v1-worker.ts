// The Worker for the V1 spike. See `v1-do-sqlite.ts`, which runs it.
//
// One Durable Object is one SQLite database, so each conformance case, which
// needs a database of its own, runs in an object of its own.

import { conformanceCases } from '../../../sandbox/workspace-host/src/fs/conformance.ts';
import { durableObjectBlockStore } from './do-store.ts';
import type { DurableStorage } from './do-store.ts';

interface ObjectContext {
  readonly storage: DurableStorage & { readonly transaction: <T>(closure: () => Promise<T>) => Promise<T> };
}
interface Stub {
  readonly fetch: (request: Request) => Promise<Response>;
}
interface Environment {
  readonly WORKSPACE: { readonly idFromName: (name: string) => unknown; readonly get: (id: unknown) => Stub };
}
declare const scheduler: { readonly wait: (ms: number) => Promise<void> };

const names = conformanceCases(() => {
  throw new Error('listing the cases makes no store');
}).map((entry) => entry.name);

export class Workspace {
  private readonly ctx: ObjectContext;

  constructor(ctx: ObjectContext) {
    this.ctx = ctx;
  }

  private runCase(index: number): object {
    let made = false;
    const cases = conformanceCases(() => {
      // An object has one database. The two cases that ask for a second one have finished with
      // the first by then, so the second is the same one, emptied.
      if (made) this.empty();
      made = true;
      // The object has one connection. `reopen` gives a second store over it, which shows that a
      // workspace can be opened from what is in the database, not that it survives a restart;
      // the driver checks that separately, across a kill.
      return { store: durableObjectBlockStore(this.ctx.storage), reopen: () => durableObjectBlockStore(this.ctx.storage) };
    });
    const entry = cases[index];
    if (entry === undefined) return { name: `case ${index}`, passed: false, error: 'no such case' };
    const started = Date.now();
    try {
      // Called with no `await`: if the storage were not synchronous the case could not run at all.
      entry.run();
      return { name: entry.name, passed: true, ms: Date.now() - started, databaseBytes: this.ctx.storage.sql.databaseSize };
    } catch (cause) {
      return { name: entry.name, passed: false, error: cause instanceof Error ? `${cause.message}\n${cause.stack ?? ''}` : String(cause) };
    }
  }

  /** Drops everything the workspace schema made, leaving the database as a new object has it. */
  private empty(): void {
    const sql = this.ctx.storage.sql;
    const made = sql.exec("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray() as { type: string; name: string }[];
    for (const { type, name } of made) sql.exec(`DROP ${type === 'view' ? 'VIEW' : 'TABLE'} IF EXISTS "${name}"`);
  }

  private insert(label: string): void {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS marks (label TEXT NOT NULL)');
    sql.exec('INSERT INTO marks (label) VALUES (?)', label);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const label = url.searchParams.get('label') ?? '';
    switch (url.pathname) {
      case '/case':
        return Response.json(this.runCase(Number(url.searchParams.get('index'))));
      // The ways a write can stand when the runtime is killed.
      case '/write':
        this.insert(label);
        return new Response('written');
      case '/write-then-wait':
        this.insert(label);
        await scheduler.wait(600_000);
        return new Response('unreachable');
      case '/write-in-transaction-then-wait':
        await this.ctx.storage.transaction(async () => {
          this.insert(label);
          await scheduler.wait(600_000);
        });
        return new Response('unreachable');
      case '/write-beside-open-transaction-then-wait': {
        // The transaction is opened first and held open; the write is made outside its closure.
        void this.ctx.storage.transaction(() => scheduler.wait(600_000));
        this.insert(label);
        await scheduler.wait(600_000);
        return new Response('unreachable');
      }
      case '/write-then-spin': {
        this.insert(label);
        // Never gives control back to the runtime.
        const until = Date.now() + 600_000;
        while (Date.now() < until);
        return new Response('unreachable');
      }
      case '/marks': {
        const sql = this.ctx.storage.sql;
        sql.exec('CREATE TABLE IF NOT EXISTS marks (label TEXT NOT NULL)');
        return Response.json(sql.exec('SELECT label FROM marks ORDER BY rowid').toArray());
      }
      default:
        return new Response('not found', { status: 404 });
    }
  }
}

export default {
  async fetch(request: Request, env: Environment): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/cases') return Response.json(names);
    const object = url.searchParams.get('object');
    if (object === null) return new Response('which object?', { status: 400 });
    return env.WORKSPACE.get(env.WORKSPACE.idFromName(object)).fetch(request);
  },
};
