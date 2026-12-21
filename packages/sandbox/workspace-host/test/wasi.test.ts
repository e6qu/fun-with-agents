// The WASI host (D5, S7) against small C programs, on the real layered
// filesystem. The programs are built by packages/sandbox/wasm-tools/test/fixtures/wasi/build.sh
// and committed with their source. The host lives in @fwa/wasm-tools; it is
// tested here because this package has the filesystem it runs on.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { LayerId, Millis, WorkspacePath, textPayload, utf8Decode, utf8Encode } from '@fwa/core';
import type { SyncFs } from '@fwa/core';
import { describeWasiRefusal, prepareWasi, runWasi } from '@fwa/wasm-tools';
import type { WasiEnd, WasiProgram } from '@fwa/wasm-tools';
import { WorkspaceFs } from '../src/index.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';

const fixture = (name: string): Uint8Array => readFileSync(new URL(`../../wasm-tools/test/fixtures/wasi/${name}`, import.meta.url));

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}
const path = (text: string) => must(WorkspacePath.parse(text));

const directories: string[] = [];
after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

interface Tree {
  readonly fs: WorkspaceFs;
  readonly view: SyncFs;
  readonly put: (name: string, content: string) => void;
  readonly text: (name: string) => string;
}

function tree(): Tree {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-wasi-'));
  directories.push(directory);
  let layers = 0;
  const { fs, root } = WorkspaceFs.create({
    store: openNodeBlockStore(join(directory, 'workspace.db')),
    now: () => must(Millis.parse(1_700_000_000_000)),
    newLayerId: () => must(LayerId.parse(`layer-${++layers}`)),
    pageCacheBytes: 2 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    maxLayerDepth: 8,
    chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
  });
  const view = fs.view(root);
  return {
    fs,
    view,
    put: (name, content) => {
      const parents = name.split('/').slice(1, -1);
      parents.forEach((_segment, index) => view.makeDirectory(path(`/${parents.slice(0, index + 1).join('/')}`), 0o755));
      fs.commit();
      const reply = fs.handle({ kind: 'Write', layer: root, path: path(name), content: textPayload(content), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
      assert.equal(reply.kind, 'Written', `${name} was not written`);
    },
    text: (name) => {
      const info = must(view.stat(path(name)));
      const decoded = utf8Decode(must(view.read(path(name), 0, info.size)));
      return decoded.kind === 'Text' ? decoded.text : '<binary>';
    },
  };
}

const MEMORY = 32 * 1024 * 1024;

function prepared(name: string, memoryBytes = MEMORY): WasiProgram {
  const program = prepareWasi(fixture(name), memoryBytes);
  if (!program.ok) throw new Error(describeWasiRefusal(program.error));
  return program.value;
}

const probe = prepared('probe.wasm');

interface Ran {
  readonly end: WasiEnd;
  readonly out: string;
  readonly err: string;
}

interface RunOptions {
  readonly onYield?: () => void;
  readonly program?: WasiProgram;
  readonly stdin?: string;
  readonly cwd?: string;
  readonly env?: readonly (readonly [string, string])[];
  readonly outputCap?: number;
  readonly writable?: (path: WorkspacePath) => boolean;
  readonly seed?: number;
}

function run(view: SyncFs, args: readonly string[], options: RunOptions = {}): Ran {
  const out: Uint8Array[] = [];
  const err: Uint8Array[] = [];
  let taken = 0;
  const into = (list: Uint8Array[]) => (bytes: Uint8Array) => {
    list.push(bytes);
    taken += bytes.length;
    return options.outputCap !== undefined && taken > options.outputCap ? 'Stop' : 'More';
  };
  let ticks = 0;
  let state = options.seed ?? 7;
  const end = runWasi(options.program ?? probe, {
    args: ['probe', ...args],
    env: [['PWD', options.cwd ?? '/'], ...(options.env ?? [])],
    stdin: utf8Encode(options.stdin ?? ''),
    stdout: into(out),
    stderr: into(err),
    fs: view,
    onYield: () => options.onYield?.(),
    writable: options.writable ?? (() => true),
    now: () => 1_700_000_000_000 + 5 * ticks++,
    random: () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    },
  });
  const text = (list: readonly Uint8Array[]): string => list.map((bytes) => new TextDecoder().decode(bytes)).join('');
  return { end, out: text(out), err: text(err) };
}

const EXITED = { kind: 'Exited', code: 0 } as const;

test('the pinned awk calls the host during computation and propagates an interruption', () => {
  const { view } = tree();
  const program = must(prepareWasi(readFileSync(new URL('../../wasm-tools/dist/awk.wasm', import.meta.url)), MEMORY));
  // Finite so a build missing its yield checks fails without hanging the suite.
  const args = ['BEGIN { for (i = 0; i < 100000; ++i) n++; print n }'];
  const timeout = new Error('deadline');
  let polls = 0;
  assert.throws(() => run(view, args, { program, onYield() { if (++polls === 3) throw timeout; } }), error => error === timeout);
  assert.equal(polls, 3);
  assert.equal(run(view, args, { program }).out, '100000\n');
});

test('D5: a command gets its arguments, its environment and its directory, and streams that are not terminals', () => {
  const { view, fs } = tree();
  must(view.makeDirectory(path('/work'), 0o755));
  fs.commit();
  const ran = run(view, ['args', 'two words', 'ünïcode'], { cwd: '/work', env: [['GREETING', 'hello']] });
  assert.deepEqual(ran.end, EXITED);
  assert.equal(ran.out, '0=probe\n1=args\n2=two words\n3=ünïcode\nGREETING=hello\ncwd=/work\ntty=000\n');
  // A working directory that is not there is an error before the program starts, not a silent start in `/`.
  const nowhere = run(view, ['args'], { cwd: '/missing' });
  assert.deepEqual(nowhere.end, { kind: 'Exited', code: 126 });
  assert.match(nowhere.err, /cannot enter the working directory \/missing/);
});

test('D5: the exit status is the one given to exit(), and what was buffered is written first', () => {
  const { view } = tree();
  const ran = run(view, ['exit', '42']);
  assert.deepEqual(ran, { end: { kind: 'Exited', code: 42 }, out: 'leaving\n', err: '' });
  assert.deepEqual(run(view, ['no-such-command']).end, { kind: 'Exited', code: 2 });
});

test('D5: files are read, created, appended to, cut, renamed and removed in the layered filesystem', () => {
  const { view, put, text } = tree();
  put('/work/a.txt', 'alpha\n');
  put('/work/sub/b.txt', 'beta\n');
  const at = { cwd: '/work' };
  assert.equal(run(view, ['cat', 'a.txt'], at).out, 'alpha\n', 'a relative path is resolved against the working directory');
  assert.equal(run(view, ['cat', '/work/sub/b.txt'], at).out, 'beta\n');
  assert.equal(run(view, ['cat', 'sub/../a.txt'], at).out, 'alpha\n');
  assert.equal(run(view, ['cat', '-'], { stdin: 'from stdin' }).out, 'from stdin');

  assert.deepEqual(run(view, ['write', 'new.txt', 'one'], at).end, EXITED);
  assert.deepEqual(run(view, ['append', 'new.txt', ' two'], at).end, EXITED);
  assert.equal(text('/work/new.txt'), 'one two');
  assert.deepEqual(run(view, ['write', 'new.txt', 'cut'], at).end, EXITED);
  assert.equal(text('/work/new.txt'), 'cut', 'opening for writing cuts the file');
  assert.deepEqual(run(view, ['update', 'new.txt', 'P'], at).end, EXITED);
  assert.equal(text('/work/new.txt'), 'Put', 'opening for update does not');
  assert.deepEqual(run(view, ['truncate', 'new.txt', '2'], at).end, EXITED);
  assert.equal(text('/work/new.txt'), 'Pu');

  assert.equal(run(view, ['stat', 'a.txt'], at).out, 'file 6\n');
  assert.equal(run(view, ['stat', 'sub'], at).out, 'directory 0\n');
  assert.equal(run(view, ['stat', '/dev/null'], at).out, 'device 0\n');
  assert.equal(run(view, ['ls', '.'], at).out, 'a.txt\nnew.txt\nsub/\n');

  assert.deepEqual(run(view, ['mkdir', 'made'], at).end, EXITED);
  assert.deepEqual(run(view, ['rename', 'new.txt', 'made/moved.txt'], at).end, EXITED);
  assert.equal(text('/work/made/moved.txt'), 'Pu');
  assert.equal(view.stat(path('/work/new.txt')).ok, false);
  // Renaming onto a file replaces it, as rename(2) does.
  assert.deepEqual(run(view, ['rename', 'a.txt', 'made/moved.txt'], at).end, EXITED);
  assert.equal(text('/work/made/moved.txt'), 'alpha\n');
  assert.match(run(view, ['rmdir', 'made'], at).err, /rmdir made: Directory not empty/);
  assert.deepEqual(run(view, ['unlink', 'made/moved.txt'], at).end, EXITED);
  assert.deepEqual(run(view, ['rmdir', 'made'], at).end, EXITED);
  assert.equal(view.stat(path('/work/made')).ok, false);

  // Errors are the ones a program expects.
  assert.match(run(view, ['cat', 'absent.txt'], at).err, /open absent\.txt: No such file or directory/);
  assert.match(run(view, ['exclusive', 'sub/b.txt'], at).err, /open sub\/b\.txt: File exists/);
  assert.match(run(view, ['write', 'sub', 'x'], at).err, /open sub: Is a directory/);
  assert.match(run(view, ['unlink', 'sub'], at).err, /unlink sub: Is a directory/);
  assert.match(run(view, ['ls', 'sub/b.txt'], at).err, /opendir sub\/b\.txt: Not a directory/);
  // Output sent to the one device goes nowhere, and reading it gives nothing.
  assert.deepEqual(run(view, ['write', '/dev/null', 'dropped'], at), { end: EXITED, out: '', err: '' });
  assert.deepEqual(run(view, ['cat', '/dev/null'], at), { end: EXITED, out: '', err: '' });
});

test('D5: a rename that fails leaves the file or directory it would have replaced', () => {
  const { view, put, text } = tree();
  put('/work/d/f.txt', 'kept\n');
  const at = { cwd: '/work' };
  assert.deepEqual(run(view, ['mkdir', 'd/e'], at).end, EXITED);
  // A directory cannot move inside itself, even onto an empty directory there.
  assert.match(run(view, ['rename', 'd', 'd/e'], at).err, /rename d:/);
  assert.equal(run(view, ['stat', 'd/e'], at).out, 'directory 0\n');
  assert.equal(text('/work/d/f.txt'), 'kept\n');
});

test('D5: one large read or write by the program is served in pieces and loses nothing', () => {
  const { view, text } = tree();
  const ran = run(view, ['big', '/big.txt', '300000']);
  assert.deepEqual(ran, { end: EXITED, out: 'end 300000, middle ghij, tell 299997\n', err: '' });
  const written = text('/big.txt');
  assert.equal(written.length, 300_000);
  assert.equal(written.slice(0, 30), 'abcdefghijklmnopqrstuvwxyzabcd');
  assert.equal(written.slice(-4), 'ijkl');
  let sum = 0;
  for (let index = 0; index < written.length; index++) sum += written.charCodeAt(index);
  assert.equal(run(view, ['slurp', '/big.txt']).out, `300000 bytes, sum ${sum}\n`);
});

test('D5: the clock and the random numbers are the caller\'s, so a run can be replayed', () => {
  const { view } = tree();
  const first = run(view, ['random'], { seed: 11 });
  assert.match(first.out, /^[0-9a-f]{16}\n$/);
  assert.deepEqual(run(view, ['random'], { seed: 11 }), first);
  assert.notEqual(run(view, ['random'], { seed: 12 }).out, first.out);
  // Two readings of the clock are two readings of the caller's clock, which steps by 5 ms here.
  assert.equal(run(view, ['clock']).out, '1700000000000 5\n');
});

test('D5: what WASI has but this host does not is an error to the program, never a pretended success', () => {
  const { view, put } = tree();
  put('/a.txt', 'a');
  const ran = run(view, ['unsupported', '/a.txt']);
  assert.deepEqual(ran.end, EXITED);
  assert.deepEqual(ran.out.trim().split('\n'), [
    'symlink: Not supported',
    'link: Not supported',
    'readlink: Invalid argument',
    'utimensat: Not supported',
    'poll: Not supported',
    'sock_shutdown: Not supported',
    'raise: Function not implemented',
    'allocate: Not supported',
  ]);
  assert.equal(view.stat(path('/link')).ok, false);
});

test('O1: a path cannot leave the tree the program was given', () => {
  const { view, put } = tree();
  put('/a.txt', 'a');
  assert.match(run(view, ['cat', '../../a.txt']).err, /open \.\.\/\.\.\/a\.txt/);
  // An absolute path handed straight to the host, which libc would never do.
  assert.equal(run(view, ['absolute', '/a.txt']).out, 'open: Capabilities insufficient\n');
  assert.equal(run(view, ['absolute', 'a.txt']).out, 'open: done\n');
  assert.equal(run(view, ['absolute', 'x/../../a.txt']).out, 'open: Capabilities insufficient\n');
});

test('O1: a file the caller may not write does not open for writing', () => {
  const { view, put, text } = tree();
  put('/kept/a.txt', 'kept');
  const options = { writable: (target: WorkspacePath) => !target.startsWith('/kept') };
  assert.match(run(view, ['update', '/kept/a.txt', 'X'], options).err, /open \/kept\/a\.txt: Read-only file system/);
  assert.match(run(view, ['append', '/kept/a.txt', 'X'], options).err, /Read-only file system/);
  assert.equal(run(view, ['cat', '/kept/a.txt'], options).out, 'kept');
  assert.equal(text('/kept/a.txt'), 'kept');
});

test('S7: the module\'s memory stops at the ceiling of the run, and a module that starts above it is refused', () => {
  const { view } = tree();
  const small = prepared('probe.wasm', 8 * 1024 * 1024);
  assert.equal(small.memoryPages.maximum, 128);
  const ran = run(view, ['grow'], { program: small });
  assert.deepEqual(ran.end, EXITED);
  const taken = /^stopped after (\d+) MiB: (.*)\n$/.exec(ran.out);
  assert.ok(taken, ran.out);
  assert.ok(Number(taken[1]) >= 5 && Number(taken[1]) < 8, `took ${taken[1]} MiB under a ceiling of 8`);
  assert.match(taken[2] ?? '', /Out of memory|Cannot allocate/i);
  // The same program under a larger ceiling gets further.
  const more = /^stopped after (\d+) MiB/.exec(run(view, ['grow']).out);
  assert.ok(more && Number(more[1]) >= 28 && Number(more[1]) < 32);

  const refused = prepareWasi(fixture('probe-large.wasm'), 8 * 1024 * 1024);
  assert.deepEqual(refused, { ok: false, error: { kind: 'MemoryOverLimit', declaredBytes: 64 * 1024 * 1024, limitBytes: 8 * 1024 * 1024 } });
  assert.equal(prepareWasi(fixture('probe-large.wasm'), 64 * 1024 * 1024).ok, true);
});

test('S7: a program whose output passes what the caller takes is stopped there', () => {
  const { view } = tree();
  const ran = run(view, ['flood'], { outputCap: 100_000 });
  assert.deepEqual(ran.end, { kind: 'OutputStopped' });
  assert.ok(ran.out.length > 100_000 && ran.out.length <= 100_000 + 65_536, `${ran.out.length} bytes were taken`);
});

test('S7: an address or a length outside the module\'s memory ends the run and names the call', () => {
  const { view, put } = tree();
  put('/a.txt', 'a');
  assert.deepEqual(run(view, ['bad-iovec']).end, { kind: 'BadPointer', call: 'fd_write' });
  assert.deepEqual(run(view, ['bad-buffer']).end, { kind: 'BadPointer', call: 'fd_write' });
  assert.deepEqual(run(view, ['bad-result']).end, { kind: 'BadPointer', call: 'fd_write' });
  assert.deepEqual(run(view, ['bad-read'], { stdin: 'some input' }).end, { kind: 'BadPointer', call: 'fd_read' });
  assert.deepEqual(run(view, ['bad-path']).end, { kind: 'BadPointer', call: 'path_open' });
  const trapped = run(view, ['trap']);
  assert.equal(trapped.end.kind, 'Trapped');
  assert.match(trapped.end.kind === 'Trapped' ? trapped.end.detail : '', /unreachable/);
});

// A module by hand: its bytes are small enough to write out, and no compiler makes these on request.
const leb = (value: number): number[] => (value < 128 ? [value] : [(value % 128) + 128, ...leb(Math.floor(value / 128))]);
const name = (text: string): number[] => [...leb(text.length), ...utf8Encode(text)];
const section = (id: number, body: readonly number[]): number[] => [id, ...leb(body.length), ...body];
const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

/** Imports proc_exit, calls it with 7 inside a block that catches everything, then returns as if nothing happened. */
function swallowing(memory: readonly number[], tables: readonly number[] = [0]): Uint8Array {
  return new Uint8Array([
    ...HEADER,
    ...section(1, [2, 0x60, 1, 0x7f, 0, 0x60, 0, 0]),
    ...section(2, [1, ...name('wasi_snapshot_preview1'), ...name('proc_exit'), 0x00, 0]),
    ...section(3, [1, 1]),
    ...section(4, tables),
    ...section(5, memory),
    ...section(7, [2, ...name('memory'), 0x02, 0, ...name('_start'), 0x00, 1]),
    ...section(10, [1, 10, 0, 0x06, 0x40, 0x41, 7, 0x10, 0, 0x19, 0x0b, 0x0b]),
  ]);
}

test('S7: a module that catches the host ending its run still ends as the host said', () => {
  const { view } = tree();
  const program = prepareWasi(swallowing([1, 0x00, 1]), MEMORY);
  assert.ok(program.ok, program.ok ? '' : describeWasiRefusal(program.error));
  assert.deepEqual(run(view, [], { program: program.value }).end, { kind: 'Exited', code: 7 });
});

test('S7: a binary that is not a command this host can run is refused with the reason, before any of it runs', () => {
  const refusal = (bytes: Uint8Array, memoryBytes = MEMORY) => {
    const program = prepareWasi(bytes, memoryBytes);
    if (program.ok) throw new Error('the module was accepted');
    return program.error;
  };
  assert.deepEqual(refusal(utf8Encode('#!/bin/sh\necho no')), { kind: 'NotWasm', detail: 'it does not start with the WebAssembly header' });
  assert.equal(refusal(fixture('probe.wasm').subarray(0, 4000)).kind, 'NotWasm', 'cut in the middle of a section');
  const damaged = fixture('probe.wasm').slice();
  damaged.fill(0xff, 5000, 5200);
  assert.equal(refusal(damaged).kind, 'NotWasm', 'damaged inside the code');
  assert.deepEqual(refusal(fixture('bare-foreign-import.wasm')), { kind: 'UnknownImport', module: 'env', name: 'launch' });
  assert.deepEqual(refusal(fixture('bare-wrong-type.wasm')), { kind: 'WrongImportType', name: 'fd_close', expected: 'i>i', found: 'I>I' });
  assert.equal(refusal(fixture('bare-imported-memory.wasm')).kind, 'UnboundedMemory');
  assert.deepEqual(refusal(fixture('bare-no-start.wasm')), { kind: 'MissingExport', name: 'the function _start' });
  // A shared memory, a 64-bit one and two memories cannot be held to the ceiling by rewriting one limit.
  assert.equal(refusal(swallowing([1, 0x03, 1, 2])).kind, 'UnboundedMemory');
  assert.equal(refusal(swallowing([1, 0x04, 1])).kind, 'UnboundedMemory');
  assert.equal(refusal(swallowing([2, 0x00, 1, 0x00, 1])).kind, 'UnboundedMemory');
  assert.match(describeWasiRefusal(refusal(fixture('bare-foreign-import.wasm'))), /imports env\.launch, which is not part of wasi_snapshot_preview1/);

  // The smallest command there is runs and exits with status 0.
  const { view } = tree();
  assert.deepEqual(run(view, [], { program: prepared('bare.wasm') }), { end: EXITED, out: '', err: '' });
});

test('S7: a module whose tables could grow without a ceiling is refused, since tables live outside the memory', () => {
  const memory = [1, 0x00, 1];
  const refused = prepareWasi(swallowing(memory, [1, 0x70, 0x00, 0]), MEMORY);
  assert.deepEqual(refused, { ok: false, error: { kind: 'UnboundedTable', detail: 'it defines a table with no maximum size' } });
  const tooMany = prepareWasi(swallowing(memory, [2, 0x70, 0x01, 0, ...leb(40_000), 0x6f, 0x01, 0, ...leb(40_000)]), MEMORY);
  assert.deepEqual(tooMany, { ok: false, error: { kind: 'UnboundedTable', detail: 'its tables may grow past 65536 entries' } });
  assert.match(describeWasiRefusal({ kind: 'UnboundedTable', detail: 'x' }), /tables cannot be held to a ceiling/);
  // A table with a maximum, as a linker writes it, is accepted.
  const bounded = prepareWasi(swallowing(memory, [1, 0x70, 0x01, 1, 1]), MEMORY);
  assert.ok(bounded.ok, bounded.ok ? '' : describeWasiRefusal(bounded.error));
});
