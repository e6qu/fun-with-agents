// Spike for assumption V5: "The schema handles 10,000 files and a search over
// 50 MB within the cache budget" (8 MB), and what the realm's process holds
// over a session on a large workspace.
//
//   node packages/sandbox/workspace-host/bench/v5.ts [10k] [50k]
//   deno run -A --node-modules-dir=manual packages/sandbox/workspace-host/bench/v5.ts [10k] [50k]
//
// For each workspace size asked for (both when none is), it builds the
// workspace in a temporary database, then runs two phases, each in a fresh
// process opened as the realm opens its database, so that what each holds is
// its own:
//
// - search: List, Glob and Grep over a cold cache, timed, as before.
// - session: turns as an agent's session makes them. Each turn opens a
//   snapshot with retention, as a turn does, lists the workspace, reads every
//   file, greps it three ways, edits 200 files, writes 20 more, has a program
//   write a 4 MiB file through the synchronous view and commit it, removes
//   what the turn before last added, and diffs the turn's layer. Each request
//   goes through the realm's protocol codecs, as the realm parses and answers
//   it. After each turn the process's memory is read as it stands, and again
//   once collected, to see whether it settles and where it is: the V8 heap,
//   array buffers (the page cache is one), and what is neither (SQLite's own
//   page cache, the allocator, code).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';

import { Count, LayerId, Millis, none, textPayload, utf8Encode, WorkspacePath } from '@fwa/core';
import type { FsReply, FsRequest } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { realmMessage, realmRequest } from '@fwa/ports';

import { WorkspaceFs } from '../src/index.ts';
import type { WorkspaceFsOptions } from '../src/index.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';

/**
 * Each layer operation is asked under a key of its own; asked again under the
 * same key it is answered as before. The phases share the database, so each
 * process's keys are its own.
 */
let keyCount = 0;
function nextKey(): string {
  keyCount += 1;
  return `key-${process.pid}-${keyCount}`;
}

const MIB = 1024 * 1024;
const CACHE_BYTES = 8 * MIB;
const TURNS = 8;

/** A workspace: `smallFiles` text files spread over `directories`, and `largeFiles` logs of `largeBytes` each. */
interface Size {
  readonly name: string;
  readonly directories: number;
  readonly smallFiles: number;
  /** A small file is this many bytes, plus up to six steps of `smallStep`. */
  readonly smallBytes: number;
  readonly smallStep: number;
  readonly largeFiles: number;
  readonly largeBytes: number;
}

const SIZES: readonly Size[] = [
  { name: '10k', directories: 100, smallFiles: 9_990, smallBytes: 3_600, smallStep: 200, largeFiles: 10, largeBytes: MIB },
  { name: '50k', directories: 500, smallFiles: 49_950, smallBytes: 7_000, smallStep: 400, largeFiles: 50, largeBytes: MIB },
];

function sizeNamed(name: string): Size {
  const size = SIZES.find((candidate) => candidate.name === name);
  if (size === undefined) throw new Error(`no workspace size "${name}": one of ${SIZES.map((s) => s.name).join(', ')}`);
  return size;
}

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

function directoryOf(size: Size, i: number): string {
  return `/src/pkg${String(i % size.directories).padStart(3, '0')}`;
}

function smallName(size: Size, i: number): WorkspacePath {
  return path(`${directoryOf(size, i)}/file-${String(i).padStart(5, '0')}.${i % 10 === 0 ? 'md' : 'ts'}`);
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

function populate(size: Size, file: string): void {
  const started = process.hrtime.bigint();
  const { fs, root } = WorkspaceFs.create(options(file, 0));
  const view = fs.view(root);
  const must = (result: { readonly ok: boolean }, what: string): void => {
    if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result)}`);
  };
  must(view.makeDirectory(path('/src'), 0o755), 'mkdir');
  for (let d = 0; d < size.directories; d++) {
    must(view.makeDirectory(path(directoryOf(size, d)), 0o755), 'mkdir');
  }
  let total = 0;
  for (let i = 0; i < size.smallFiles; i++) {
    const name = smallName(size, i);
    let content = makeText(size.smallBytes + (i % 7) * size.smallStep, i);
    if (i % 500 === 250) content += `// needle-${i} is hidden here\n`;
    const bytes = utf8Encode(content);
    must(view.create(name, 0o644), 'create');
    must(view.write(name, 0, bytes), 'write');
    total += bytes.length;
    if (i % 500 === 499) view.commit();
  }
  must(view.makeDirectory(path('/data'), 0o755), 'mkdir');
  for (let i = 0; i < size.largeFiles; i++) {
    const name = path(`/data/large-${i}.log`);
    const bytes = utf8Encode(`${makeText(size.largeBytes, 100_000 + i)}needle-large-${i} at the very end\n`);
    must(view.create(name, 0o644), 'create');
    // In pieces, as an executor would write a stream.
    for (let offset = 0; offset < bytes.length; offset += 65_536) {
      must(view.write(name, offset, bytes.subarray(offset, offset + 65_536)), 'write');
    }
    total += bytes.length;
  }
  view.commit();
  console.log('Populate');
  row('files', String(size.smallFiles + size.largeFiles));
  row('directories', String(size.directories + 2));
  row('text written', mib(total));
  row('time', ms(started));
  row('database file', mib(statSync(file).size + statSync(`${file}-wal`).size));
  row('page cache high-water', `${mib(fs.cacheStats().highWaterBytes)} of ${mib(CACHE_BYTES)}`);
  row('peak RSS of the populating process', mib(process.resourceUsage().maxRSS * 1024));
  process.stdout.write(`ROOT ${root}\n`);
}

// ------------------------------------------------------------------- search

function grepRequest(target: LayerId, pattern: string, glob: string, caseSensitive: boolean, maxMatches: number): FsRequest {
  return {
    kind: 'Grep',
    layer: target,
    base: path('/'),
    pattern,
    caseSensitive,
    glob: glob === '' ? { kind: 'AllFiles' } : { kind: 'Matching', pattern: glob },
    limits: { maxMatches: count(maxMatches), maxLineLength: count(200) },
  };
}

function search(file: string, rootText: string): void {
  const collect = collector();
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
    fs.handle(grepRequest(target, pattern, glob, caseSensitive, maxMatches));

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
  timed('Grep needle-\\d+ over every file', () => grep(root, 'needle-\\d+', '', true, 1000), grepped);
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
    const reply = fs.handle({
      kind: 'Edit',
      layer: top,
      path: path(`/src/pkg${String(i).padStart(3, '0')}/file-${String(i).padStart(5, '0')}.${i % 10 === 0 ? 'md' : 'ts'}`),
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

// ------------------------------------------------------------------ session

/** What the process holds at one moment. */
interface Memory {
  readonly rss: number;
  /** The most RSS has been since the process started. */
  readonly peakRss: number;
  /** Anonymous memory of RSS: the heaps, V8's and malloc's. The rest is mapped files (the executable, libraries). */
  readonly rssAnon: number;
  readonly heapUsed: number;
  /** What V8 has reserved for its heap and has in memory. */
  readonly heapPhysical: number;
  /** Array buffers' bytes, live or not yet collected: outside V8's heap, from malloc. */
  readonly arrayBuffers: number;
  /** What V8 itself has from malloc (its compiler zones and tables), outside its heap. */
  readonly v8Malloced: number;
}

function memory(): Memory {
  const usage = process.memoryUsage();
  const heap = getHeapStatistics();
  return {
    rss: usage.rss,
    peakRss: process.resourceUsage().maxRSS * 1024,
    rssAnon: statusBytes('RssAnon'),
    heapUsed: usage.heapUsed,
    heapPhysical: heap.total_physical_size,
    arrayBuffers: usage.arrayBuffers,
    v8Malloced: heap.malloced_memory,
  };
}

/** A line of /proc/self/status, in bytes (Linux). */
function statusBytes(key: string): number {
  const line = readFileSync('/proc/self/status', 'utf8')
    .split('\n')
    .find((candidate) => candidate.startsWith(`${key}:`));
  const match = line === undefined ? null : /(\d+) kB/.exec(line);
  if (match === null || match[1] === undefined) throw new Error(`/proc/self/status has no ${key}`);
  return Number(match[1]) * 1024;
}

/** What is neither V8's heap nor array buffers nor V8's own malloc: SQLite (its page cache included), the allocator's free lists, code and stacks. */
function rest(m: Memory): number {
  return m.rss - m.heapPhysical - m.arrayBuffers - m.v8Malloced;
}

function session(size: Size, file: string, rootText: string, collectEachTurn: boolean, turns: number): void {
  const collect = collector();
  const fs = WorkspaceFs.open(options(file, collectEachTurn ? 1_000 : 2_000));
  let id = 0;
  let replyBytes = 0;
  /** As the realm does it: the request arrives as text and is parsed, the reply is encoded to be sent. */
  const ask = (request: FsRequest): FsReply => {
    id += 1;
    const parsed = parseJson(realmRequest, realmRequest.encode({ id, body: { kind: 'Fs', request }, trace: none }));
    if (!parsed.ok) throw new Error(`the request did not parse: ${parsed.error.path}`);
    if (parsed.value.body.kind !== 'Fs') throw new Error('the request is not a filesystem request');
    const reply = fs.handle(parsed.value.body.request);
    replyBytes += realmMessage.encode({ id, body: { kind: 'FsDone', reply } }).length;
    if (reply.kind === 'FsFailed') throw new Error(`${request.kind} failed: ${JSON.stringify(reply.error)}`);
    return reply;
  };

  // The search before has sealed the root: the session works in a layer of its own on it.
  const forked = ask({ kind: 'Fork', base: layer(rootText), label: 'session', key: nextKey() });
  if (forked.kind !== 'Forked') throw new Error(`the session's fork answered ${forked.kind}`);
  let top = forked.opened;
  ask({ kind: 'MakeDirectory', layer: top, path: path('/scratch') });
  settle(collect);
  const opened = memory();
  const samples: { readonly turn: number; readonly elapsed: string; readonly read: number; readonly raw: Memory; readonly collected: Memory | undefined; readonly cache: number }[] = [];
  for (let turn = 1; turn <= turns; turn++) {
    const started = process.hrtime.bigint();
    const snapshot = ask({
      kind: 'SnapshotRetained',
      layer: top,
      label: `turn ${turn}`,
      key: nextKey(),
      retention: { keepRecent: 3, olderEveryMs: 3_600_000, maxBytes: 1024 * MIB },
    });
    if (snapshot.kind !== 'Snapshotted') throw new Error(`the turn's snapshot answered ${snapshot.kind}`);
    top = snapshot.opened;

    const listed = ask({ kind: 'List', layer: top, path: path('/'), depth: count(99) });
    if (listed.kind !== 'Listed') throw new Error(`List answered ${listed.kind}`);
    let read = 0;
    for (const entry of listed.entries) {
      if (entry.kind !== 'File') continue;
      const reply = ask({ kind: 'Read', layer: top, path: entry.path, range: { kind: 'Whole' } });
      if (reply.kind !== 'ReadDone') throw new Error(`Read answered ${reply.kind}`);
      read += reply.info.size;
    }
    ask(grepRequest(top, 'needle-\\d+', '', true, 1000));
    ask(grepRequest(top, '^snapshot\\d+ .* merge\\d+;$', '', true, 1000));
    ask(grepRequest(top, 'NEEDLE-LARGE', '', false, 1000));
    ask({ kind: 'Glob', layer: top, base: path('/'), pattern: '**/*.md' });

    for (let k = 0; k < 200; k++) {
      ask({ kind: 'Edit', layer: top, path: smallName(size, (turn * 200 + k) % size.smallFiles), find: ';\n', replace: `; // turn ${turn}\n`, occurrence: 'All', guard: { kind: 'Unguarded' } });
    }
    const scratch = `/scratch/turn-${turn}`;
    ask({ kind: 'MakeDirectory', layer: top, path: path(scratch) });
    for (let k = 0; k < 20; k++) {
      ask({
        kind: 'Write',
        layer: top,
        path: path(`${scratch}/note-${k}.md`),
        content: textPayload(makeText(64 * 1024, turn * 1000 + k)),
        mode: 'Create',
        protected: [],
        guard: { kind: 'Unguarded' },
      });
    }
    // A program's output, written through the synchronous view in pieces and committed.
    const view = fs.view(top);
    const output = path(`${scratch}/output.log`);
    const create = view.create(output, 0o644);
    if (!create.ok) throw new Error('the program could not create its output');
    const text = utf8Encode(makeText(4 * MIB, turn));
    for (let offset = 0; offset < text.length; offset += 65_536) {
      const written = view.write(output, offset, text.subarray(offset, offset + 65_536));
      if (!written.ok) throw new Error('the program could not write its output');
    }
    view.commit();
    if (turn > 2) ask({ kind: 'Remove', layer: top, path: path(`/scratch/turn-${turn - 2}`), recursive: true, protected: [] });
    ask({ kind: 'Diff', layer: top, against: snapshot.sealed });

    const elapsed = ms(started);
    const raw = memory();
    let collected: Memory | undefined;
    if (collectEachTurn) {
      settle(collect);
      collected = memory();
    }
    samples.push({ turn, elapsed, read, raw, collected, cache: fs.cacheStats().bytes });
  }

  const cell = (bytes: number): string => (bytes / MIB).toFixed(1).padStart(7);
  console.log(`\nSession: ${turns} turns, ${collectEachTurn ? 'collected after each turn' : 'never collected, as the realm runs'}`);
  console.log('  Each turn: snapshot with retention, list, read every file, 3 greps, a glob, 200 edits, 20 writes of 64 KiB,');
  console.log('  a 4 MiB program output through the view, a remove, a diff; every request through the realm protocol.');
  if ('Deno' in globalThis) console.log('  Deno reports no array buffers: they are in "rest".');
  console.log(`  Opened (collected): RSS ${mib(opened.rss)}, V8 heap ${mib(opened.heapPhysical)} (${mib(opened.heapUsed)} live), array buffers ${mib(opened.arrayBuffers)}, rest ${mib(rest(opened))}\n`);
  console.log(`  MiB, after each turn          | as it stands                             ${collectEachTurn ? ' | collected' : ''}`);
  console.log(`  turn   time       read        |    RSS   peak V8 heap   live buffers   rest${collectEachTurn ? ' |    RSS V8 heap   live buffers  cache   rest' : ''}`);
  for (const s of samples) {
    const r = s.raw;
    const c = s.collected;
    const after = c === undefined ? '' : ` |${cell(c.rss)}${cell(c.heapPhysical)}${cell(c.heapUsed)}${cell(c.arrayBuffers)}${cell(s.cache)}${cell(rest(c))}`;
    console.log(`  ${String(s.turn).padStart(4)} ${s.elapsed.padStart(10)} ${mib(s.read).padStart(10)}  |${cell(r.rss)}${cell(r.peakRss)}${cell(r.heapPhysical)}${cell(r.heapUsed)}${cell(r.arrayBuffers)}${cell(rest(r))}${after}`);
  }
  const last = samples[samples.length - 1];
  if (last === undefined) throw new Error('no turn was run');
  const end = last.collected ?? last.raw;
  row('\n  RSS anonymous / mapped files at the end', `${mib(end.rssAnon)} / ${mib(end.rss - end.rssAnon)}`);
  row('  V8 malloc outside its heap at the end', mib(end.v8Malloced));
  row('  replies encoded', `${id} requests, ${mib(replyBytes)}`);
  row('  database file at the end', mib(statSync(file).size + statSync(`${file}-wal`).size));
}

// ------------------------------------------------------------------ helpers

function collector(): () => void {
  const collect = globalThis.gc;
  if (collect === undefined) throw new Error('this phase needs --expose-gc');
  return collect;
}

/** Collects twice with a pause between, so that freed array buffers are actually released. */
function settle(collect: () => void): void {
  collect();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  collect();
}

// --------------------------------------------------------------------- main

/** This script again, in a process of its own, on the runtime running it, with collection exposed. */
function runPhase(args: readonly string[]): string {
  const self = process.argv[1];
  if (self === undefined) throw new Error('cannot find this script');
  const deno = 'Deno' in globalThis;
  const runtime = deno ? ['run', '--v8-flags=--expose-gc', '-A', '--node-modules-dir=manual', self] : ['--expose-gc', '--no-warnings', self];
  const child = spawnSync(process.execPath, [...runtime, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * MIB });
  if (child.status !== 0) throw new Error(`phase ${args[0] ?? ''} failed with status ${String(child.status)}`);
  return child.stdout;
}

const [phase, sizeArg, file, rootArg, mode, turnsArg] = process.argv.slice(2);
if (phase === 'populate' && sizeArg !== undefined && file !== undefined) {
  populate(sizeNamed(sizeArg), file);
} else if (phase === 'search' && file !== undefined && rootArg !== undefined) {
  search(file, rootArg);
} else if (phase === 'session' && sizeArg !== undefined && file !== undefined && rootArg !== undefined && (mode === 'collect' || mode === 'raw')) {
  session(sizeNamed(sizeArg), file, rootArg, mode === 'collect', turnsArg === undefined ? TURNS : Number(turnsArg));
} else {
  const asked = process.argv.slice(2);
  const sizes = asked.length === 0 ? SIZES : asked.map(sizeNamed);
  const runtime = 'Deno' in globalThis ? `Deno ${process.versions['deno'] ?? ''}` : `Node ${process.version}`;
  for (const size of sizes) {
    const directory = mkdtempSync(join(tmpdir(), 'fwa-v5-'));
    try {
      const database = join(directory, 'workspace.db');
      console.log(`V5: ${size.name} files, page cache ${mib(CACHE_BYTES)} (${runtime})\n`);
      const populated = runPhase(['populate', size.name, database]);
      const marker = populated.split('\n').find((line) => line.startsWith('ROOT '));
      if (marker === undefined) throw new Error('the populate phase did not report its root layer');
      const root = marker.slice(5);
      process.stdout.write(populated.replace(`${marker}\n`, ''));
      process.stdout.write(runPhase(['search', size.name, database, root]));
      // Each session forks the populated root; the second finds the first's layers in the database, as a later session would.
      process.stdout.write(runPhase(['session', size.name, database, root, 'collect']));
      process.stdout.write(runPhase(['session', size.name, database, root, 'raw']));
      console.log('');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
