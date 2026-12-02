// The Worker the journal tests run in local workerd (`journal.test.ts`). One
// Durable Object is one database, so every case and every killed program has
// an object of its own.
//
// A program here is a fixed sequence of file operations, from a seed, with a
// commit every few operations and a wait after every operation: a wait is
// when the platform makes the object's writes durable, committed or not (V1).
// `abortAt` ends the object in the middle of the program, as a crash would.

import { DurableObject } from 'cloudflare:workers';
import { LayerId, Millis, WorkspacePath } from '@fwa/core';
import type { SyncFs } from '@fwa/core';
import { WorkspaceFs, conformanceCases } from '@fwa/workspace-host';
import type { BlockStore } from '@fwa/workspace-host';
import { openJournaledStore } from '../../src/store/journal-store.ts';
import type { DurableStorage, ObjectNamespace } from '../../src/platform/platform.ts';
import { plainStore } from './plain-store.ts';

declare const scheduler: { readonly wait: (ms: number) => Promise<void> };

/** The largest chunk: writes and truncations reach a few of them in, where chunks are cut and merged. */
const CHUNK = 128 * 1024;
const CHUNKING = { minBytes: 8_192, averageBytes: 32_768, maxBytes: CHUNK };

const names = conformanceCases(() => {
  throw new Error('listing the cases makes no store');
}).map((entry) => entry.name);

/** A small cache, so that what a program writes reaches the database well before it commits. */
const OPTIONS = { pageCacheBytes: 4 * CHUNK, maxFileBytes: 16 * 1024 * 1024, maxLayerDepth: 8, chunking: CHUNKING };

function path(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (!parsed.ok) throw new Error(`not a path: ${text}`);
  return parsed.value;
}

/** A deterministic sequence of numbers from a seed (xorshift). */
function numbers(seed: number): () => number {
  let state = seed | 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

type Op = { readonly kind: 'Write'; readonly file: string; readonly offset: number; readonly length: number; readonly fill: number } | { readonly kind: 'Truncate'; readonly file: string; readonly size: number } | { readonly kind: 'Remove'; readonly file: string } | { readonly kind: 'Commit' };

/** The program for a seed: writes of up to three chunks, truncations and removals over a few files, committed every few steps. */
function program(seed: number, length: number): readonly Op[] {
  const next = numbers(seed);
  const ops: Op[] = [];
  const pick = (count: number): number => Math.floor(next() * count);
  for (let index = 0; index < length; index++) {
    const file = `/d/f${pick(4)}`;
    const roll = next();
    if (index % 5 === 4) ops.push({ kind: 'Commit' });
    else if (roll < 0.7) ops.push({ kind: 'Write', file, offset: pick(3 * CHUNK), length: 1 + pick(CHUNK + 1000), fill: 1 + pick(250) });
    else if (roll < 0.85) ops.push({ kind: 'Truncate', file, size: pick(2 * CHUNK) });
    else ops.push({ kind: 'Remove', file });
  }
  return ops;
}

function apply(view: SyncFs, op: Op): void {
  switch (op.kind) {
    case 'Write': {
      if (!view.stat(path(op.file)).ok) view.create(path(op.file), 0o644);
      const written = view.write(path(op.file), op.offset, new Uint8Array(op.length).fill(op.fill));
      if (!written.ok) throw new Error(`write: ${written.error.kind}`);
      return;
    }
    case 'Truncate':
      if (view.stat(path(op.file)).ok) view.truncate(path(op.file), op.size);
      return;
    case 'Remove':
      if (view.stat(path(op.file)).ok) view.remove(path(op.file));
      return;
    case 'Commit':
      view.commit();
      return;
  }
}

/** Every file of the workspace with its size and content hash, in path order. */
function digest(fs: WorkspaceFs, root: LayerId): string {
  const view = fs.view(root);
  const lines: string[] = [];
  const walk = (at: WorkspacePath): void => {
    const listed = view.list(at);
    if (!listed.ok) throw new Error(`list ${at}: ${listed.error.kind}`);
    for (const entry of [...listed.value].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      lines.push(`${entry.path} ${entry.kind} ${entry.size} ${entry.content.kind === 'FileContent' ? entry.content.hash : '-'}`);
      if (entry.kind === 'Directory') walk(entry.path);
    }
  };
  walk(WorkspacePath.root);
  return lines.join('\n');
}

export class Journal extends DurableObject {
  private store(kind: string): BlockStore {
    const storage: DurableStorage = this.ctx.storage;
    return kind === 'plain' ? plainStore(storage) : openJournaledStore(storage).store;
  }

  private workspace(store: BlockStore): { readonly fs: WorkspaceFs; readonly root: LayerId } {
    let counter = 0;
    const options = {
      store,
      ...OPTIONS,
      now: (): Millis => {
        const now = Millis.parse(Date.now());
        if (!now.ok) throw new Error('no clock');
        return now.value;
      },
      newLayerId: (): LayerId => {
        const text = `L${Date.now().toString(36)}-${(counter++).toString(36)}`;
        if (LayerId.is(text)) return text;
        throw new Error('no layer id');
      },
    };
    const exists = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'layers'").toArray().length > 0;
    if (!exists) {
      const created = WorkspaceFs.create(options);
      const made = created.fs.view(created.root).makeDirectory(path('/d'), 0o755);
      if (!made.ok) throw new Error('mkdir');
      created.fs.commit();
      return created;
    }
    const fs = WorkspaceFs.open(options);
    const first = fs.layers()[0];
    if (first === undefined) throw new Error('no layers');
    return { fs, root: first.id };
  }

  private runCase(index: number): object {
    let made = false;
    const cases = conformanceCases(() => {
      // An object has one database. The two cases that ask for a second one have finished with the
      // first by then, so the second is the same one, emptied.
      if (made) this.empty();
      made = true;
      return { store: openJournaledStore(this.ctx.storage).store, reopen: () => openJournaledStore(this.ctx.storage).store };
    });
    const entry = cases[index];
    if (entry === undefined) return { name: `case ${index}`, passed: false, error: 'no such case' };
    try {
      // Called with no `await`: the store is synchronous throughout.
      entry.run();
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
    const number = (name: string): number => Number(url.searchParams.get(name));
    const kind = url.searchParams.get('store') ?? 'journal';
    switch (url.pathname) {
      case '/case':
        return Response.json(this.runCase(number('index')));
      case '/program': {
        // Without `abortAt`, the reference run: the digest after each commit.
        const abortAt = url.searchParams.has('abortAt') ? number('abortAt') : -1;
        const { fs, root } = this.workspace(this.store(kind));
        const view = fs.view(root);
        const digests = [digest(fs, root)];
        const ops = program(number('seed'), number('length'));
        for (let index = 0; index < ops.length; index++) {
          const op = ops[index];
          if (op === undefined) break;
          apply(view, op);
          if (op.kind === 'Commit') digests.push(digest(fs, root));
          // Whatever the object wrote so far is made durable by the platform here, committed or not.
          await scheduler.wait(1);
          if (index === abortAt) this.ctx.abort('killed in the middle of the program');
        }
        return Response.json({ digests });
      }
      case '/state': {
        // What a new instance finds: the store undoes what was not committed before anything reads.
        const opened = kind === 'plain' ? { store: plainStore(this.ctx.storage), undone: 0 } : openJournaledStore(this.ctx.storage);
        const { fs, root } = this.workspace(opened.store);
        return Response.json({ digest: digest(fs, root), undone: opened.undone });
      }
      default:
        return new Response('not found', { status: 404 });
    }
  }
}

export default {
  async fetch(request: Request, env: { readonly JOURNAL: ObjectNamespace }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/cases') return Response.json(names);
    const object = url.searchParams.get('object');
    if (object === null) return new Response('which object?', { status: 400 });
    return env.JOURNAL.get(env.JOURNAL.idFromName(object)).fetch(request);
  },
};
