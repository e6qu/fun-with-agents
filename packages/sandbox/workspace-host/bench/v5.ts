// Spike for assumption V5: "The schema handles 10,000 files and a search over
// 50 MB within the cache budget" (8 MB).
//
//   node packages/sandbox/workspace-host/bench/v5.ts
//
// It builds a workspace of 10,000 text files (a little over 50 MB) in a
// temporary database, then, in a fresh process so that peak memory is the
// search's own, runs List, Glob and Grep over it and prints timings, the
// page-cache high-water mark and the growth of RSS and heap.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Count, LayerId, Millis, utf8Encode, WorkspacePath } from '@fwa/core';
import type { FsReply } from '@fwa/core';

import { WorkspaceFs } from '../src/index.ts';
import type { WorkspaceFsOptions } from '../src/index.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';

/** Each layer operation is asked under a key of its own; asked again under the same key it is answered as before. */
let keyCount = 0;
function nextKey(): string {
  keyCount += 1;
  return `key-${keyCount}`;
}

const MIB = 1024 * 1024;
const CACHE_BYTES = 8 * MIB;
const DIRECTORIES = 100;
const SMALL_FILES = 9_990;
const LARGE_FILES = 10;
const LARGE_BYTES = MIB;

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a workspace path: ${text}`);
}

function layer(text: string): LayerId {
  if (LayerId.is(text)) return text;
  throw new Error(`not a layer id: ${text}`);
}

function count(value: number): Count {
  if (Count.is(value)) return value;
  throw new Error(`not a count: ${value}`);
}

function options(file: string, firstLayer: number): WorkspaceFsOptions {
  let layers = firstLayer;
  return {
    store: openNodeBlockStore(file),
    now: () => {
      const now = Date.now();
      if (Millis.is(now)) return now;
      throw new Error('clock out of range');
    },
    newLayerId: () => layer(`layer-${layers++}`),
    pageCacheBytes: CACHE_BYTES,
    maxFileBytes: 64 * MIB,
    maxLayerDepth: 8,
    chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
  };
}

function ms(start: bigint): string {
  return `${(Number(process.hrtime.bigint() - start) / 1e6).toFixed(1)} ms`;
}

function mib(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

function row(label: string, value: string): void {
  console.log(`  ${label.padEnd(46)} ${value}`);
}

// ----------------------------------------------------------------- populate

const WORDS = [
  'const', 'function', 'return', 'import', 'export', 'value', 'result', 'request', 'layer', 'chunk',
  'entry', 'path', 'store', 'cache', 'agent', 'tool', 'event', 'effect', 'policy', 'budget',
  'snapshot', 'merge', 'diff', 'parse', 'encode', 'reply', 'error', 'state', 'model', 'token',
];

function makeText(bytes: number, seed: number): string {
  let state = (seed * 2654435761) >>> 0;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 8;
  };
  const lines: string[] = [];
  let size = 0;
  while (size < bytes) {
    const words: string[] = [];
    const n = 4 + (next() % 9);
    for (let i = 0; i < n; i++) words.push(`${WORDS[next() % WORDS.length] ?? 'x'}${next() % 1000}`);
    const line = `${words.join(' ')};`;
    lines.push(line);
    size += line.length + 1;
  }
  return `${lines.join('\n')}\n`;
}

function populate(file: string): void {
  const started = process.hrtime.bigint();
  const { fs, root } = WorkspaceFs.create(options(file, 0));
  const view = fs.view(root);
  const must = (result: { readonly ok: boolean }, what: string): void => {
    if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result)}`);
  };
  must(view.makeDirectory(path('/src'), 0o755), 'mkdir');
  for (let d = 0; d < DIRECTORIES; d++) {
    must(view.makeDirectory(path(`/src/pkg${String(d).padStart(3, '0')}`), 0o755), 'mkdir');
  }
  let total = 0;
  for (let i = 0; i < SMALL_FILES; i++) {
    const directory = `/src/pkg${String(i % DIRECTORIES).padStart(3, '0')}`;
    const name = path(`${directory}/file-${String(i).padStart(5, '0')}.${i % 10 === 0 ? 'md' : 'ts'}`);
    let content = makeText(3_600 + (i % 7) * 200, i);
    if (i % 500 === 250) content += `// needle-${i} is hidden here\n`;
    const bytes = utf8Encode(content);
    must(view.create(name, 0o644), 'create');
    must(view.write(name, 0, bytes), 'write');
    total += bytes.length;
    if (i % 500 === 499) view.commit();
  }
  must(view.makeDirectory(path('/data'), 0o755), 'mkdir');
  for (let i = 0; i < LARGE_FILES; i++) {
    const name = path(`/data/large-${i}.log`);
    const bytes = utf8Encode(`${makeText(LARGE_BYTES, 100_000 + i)}needle-large-${i} at the very end\n`);
    must(view.create(name, 0o644), 'create');
    // In pieces, as an executor would write a stream.
    for (let offset = 0; offset < bytes.length; offset += 65_536) {
      must(view.write(name, offset, bytes.subarray(offset, offset + 65_536)), 'write');
    }
    total += bytes.length;
  }
  view.commit();
  console.log('Populate');
  row('files', String(SMALL_FILES + LARGE_FILES));
  row('directories', String(DIRECTORIES + 2));
  row('text written', mib(total));
  row('time', ms(started));
  row('database file', mib(statSync(file).size + statSync(`${file}-wal`).size));
  row('page cache high-water', `${mib(fs.cacheStats().highWaterBytes)} of ${mib(CACHE_BYTES)}`);
  row('peak RSS of the populating process', mib(process.resourceUsage().maxRSS * 1024));
  process.stdout.write(`ROOT ${root}\n`);
}

// ------------------------------------------------------------------- search

function search(file: string, rootText: string): void {
  const collect = globalThis.gc;
  if (collect === undefined) throw new Error('the search phase needs --expose-gc');
  const root = layer(rootText);
  const fs = WorkspaceFs.open(options(file, 1));
  settle(collect);
  const baseline = process.memoryUsage();
  const baselinePeak = process.resourceUsage().maxRSS * 1024;

  const timed = (label: string, run: () => FsReply, describe: (reply: FsReply) => string): void => {
    const started = process.hrtime.bigint();
    const reply = run();
    const elapsed = ms(started);
    if (reply.kind === 'FsFailed') throw new Error(`${label} failed: ${JSON.stringify(reply.error)}`);
    row(label, `${elapsed.padStart(10)}   ${describe(reply)}`);
  };
  const listed = (reply: FsReply): string => (reply.kind === 'Listed' ? `${reply.entries.length} entries` : reply.kind);
  const globbed = (reply: FsReply): string => (reply.kind === 'Globbed' ? `${reply.paths.length} paths` : reply.kind);
  const grepped = (reply: FsReply): string =>
    reply.kind === 'Grepped' ? `${reply.matches.length} matches, ${reply.completeness}` : reply.kind;
  const grep = (target: LayerId, pattern: string, glob: string, caseSensitive: boolean, maxMatches: number): FsReply =>
    fs.handle({
      kind: 'Grep',
      layer: target,
      base: path('/'),
      pattern,
      caseSensitive,
      glob: glob === '' ? { kind: 'AllFiles' } : { kind: 'Matching', pattern: glob },
      limits: { maxMatches: count(maxMatches), maxLineLength: count(200) },
    });

  console.log('\nSearch (fresh process, cold cache)');
  timed('List / depth 1', () => fs.handle({ kind: 'List', layer: root, path: path('/'), depth: count(1) }), listed);
  timed('List / all levels, cold', () => fs.handle({ kind: 'List', layer: root, path: path('/'), depth: count(99) }), listed);
  timed('List / all levels, again', () => fs.handle({ kind: 'List', layer: root, path: path('/'), depth: count(99) }), listed);
  timed('Glob **/*.md', () => fs.handle({ kind: 'Glob', layer: root, base: path('/'), pattern: '**/*.md' }), globbed);
  timed(
    'Glob src/pkg0[0-4]?/file-*[05].{ts,md}',
    () => fs.handle({ kind: 'Glob', layer: root, base: path('/'), pattern: 'src/pkg0[0-4]?/file-*[05].{ts,md}' }),
    globbed,
  );
  timed('Glob data/* (other subtrees pruned)', () => fs.handle({ kind: 'Glob', layer: root, base: path('/'), pattern: 'data/*' }), globbed);
  timed('Grep needle-\\d+ over all 50 MB', () => grep(root, 'needle-\\d+', '', true, 1000), grepped);
  timed('Grep the same again (cache as left)', () => grep(root, 'needle-\\d+', '', true, 1000), grepped);
  timed('Grep case-insensitive NEEDLE-LARGE', () => grep(root, 'NEEDLE-LARGE', '', false, 1000), grepped);
  timed('Grep ^snapshot\\d+ .* merge\\d+;$ (regex)', () => grep(root, '^snapshot\\d+ .* merge\\d+;$', '', true, 100_000), grepped);
  timed('Grep needle within **/*.md only', () => grep(root, 'needle', '**/*.md', true, 1000), grepped);
  timed('Grep common word, stop at 100 matches', () => grep(root, 'chunk', '', true, 100), grepped);

  console.log('\nLayers (S5: cost follows the changes, not the workspace)');
  let top = root;
  timed('Snapshot', () => {
    const reply = fs.handle({ kind: 'Snapshot', layer: root, label: 'bench', key: nextKey() });
    if (reply.kind === 'Snapshotted') top = reply.opened;
    return reply;
  }, (reply) => reply.kind);
  const started = process.hrtime.bigint();
  for (let i = 0; i < 100; i++) {
    const name = path(`/src/pkg${String(i).padStart(3, '0')}/file-${String(i).padStart(5, '0')}.${i % 10 === 0 ? 'md' : 'ts'}`);
    const reply = fs.handle({
      kind: 'Edit',
      layer: top,
      path: name,
      find: ';\n',
      replace: '; // edited\n',
      occurrence: 'All', guard: { kind: 'Unguarded' },
    });
    if (reply.kind !== 'Edited') throw new Error(`edit failed: ${JSON.stringify(reply)}`);
  }
  row('Edit 100 files in the new layer', ms(started).padStart(10));
  timed('Diff new layer against the snapshot', () => fs.handle({ kind: 'Diff', layer: top, against: root }), (reply) =>
    reply.kind === 'Diffed' ? `${reply.changes.length} changes` : reply.kind,
  );
  timed('List / all levels through 2 layers', () => fs.handle({ kind: 'List', layer: top, path: path('/'), depth: count(99) }), listed);
  timed('Grep needle-\\d+ through 2 layers', () => grep(top, 'needle-\\d+', '', true, 1000), grepped);
  timed('Rewind to the snapshot', () => fs.handle({ kind: 'Rewind', layer: top, to: root, key: nextKey() }), (reply) => reply.kind);

  const stats = fs.cacheStats();
  const peak = process.resourceUsage().maxRSS * 1024;
  const beforeCollection = process.memoryUsage();
  settle(collect);
  const end = process.memoryUsage();
  console.log('\nMemory of the search process');
  row('page cache limit / high-water', `${mib(stats.limitBytes)} / ${mib(stats.highWaterBytes)}`);
  row('page cache hits / misses', `${stats.hits} / ${stats.misses}`);
  row('live heap, collected: start -> end', `${mib(baseline.heapUsed)} -> ${mib(end.heapUsed)}`);
  row('live array buffers, collected: start -> end', `${mib(baseline.arrayBuffers)} -> ${mib(end.arrayBuffers)}   (the page cache)`);
  row('RSS: start / peak / end', `${mib(baseline.rss)} / ${mib(peak)} / ${mib(end.rss)}`);
  row('RSS growth: peak / end', `+${mib(peak - Math.max(baseline.rss, baselinePeak))} / +${mib(Math.max(0, end.rss - baseline.rss))}`);
  row('heap reserved by V8: start -> end', `${mib(baseline.heapTotal)} -> ${mib(end.heapTotal)}`);
  row('array buffers awaiting collection at the end', mib(Math.max(0, beforeCollection.arrayBuffers - end.arrayBuffers)));
}

/** Collects twice with a pause between, so that freed array buffers are actually released. */
function settle(collect: () => void): void {
  collect();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  collect();
}

// --------------------------------------------------------------------- main

function runPhase(args: readonly string[]): string {
  const self = process.argv[1];
  if (self === undefined) throw new Error('cannot find this script');
  const child = spawnSync(process.execPath, ['--expose-gc', self, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (child.status !== 0) throw new Error(`phase ${args[0] ?? ''} failed with status ${String(child.status)}`);
  return child.stdout;
}

const [phase, file, rootArg] = process.argv.slice(2);
if (phase === 'populate' && file !== undefined) {
  populate(file);
} else if (phase === 'search' && file !== undefined && rootArg !== undefined) {
  search(file, rootArg);
} else {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-v5-'));
  try {
    const database = join(directory, 'workspace.db');
    console.log(`V5: 10,000 files, 50 MB, page cache ${mib(CACHE_BYTES)} (Node ${process.version})\n`);
    const populated = runPhase(['populate', database]);
    const marker = populated.split('\n').find((line) => line.startsWith('ROOT '));
    if (marker === undefined) throw new Error('the populate phase did not report its root layer');
    process.stdout.write(populated.replace(`${marker}\n`, ''));
    process.stdout.write(runPhase(['search', database, marker.slice(5)]));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
