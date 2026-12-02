import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { utf8Encode } from '@fwa/core';
import { describePluginRefusal, readPluginImports, runPlugin } from '../src/index.ts';
import type { PluginFiles, PluginRefusal } from '../src/index.ts';

const fixture = (name: string): Uint8Array => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const plugin = fixture('plugin.wasm');

const LIMITS = { memoryBytes: 4 * 1024 * 1024, outputBytes: 10_000 };

function filesOf(files: { readonly [path: string]: string }): PluginFiles & { readonly asked: string[] } {
  const asked: string[] = [];
  const find = (path: string): Uint8Array | undefined => {
    asked.push(path);
    const text = files[path];
    return text === undefined ? undefined : utf8Encode(text);
  };
  return {
    asked,
    size: (path) => {
      if (!path.startsWith('/')) return { ok: false, error: 'BadPath' };
      const found = find(path);
      return found === undefined ? { ok: false, error: 'Unreadable' } : { ok: true, value: found.length };
    },
    read: (path, offset, length) => {
      const found = find(path);
      return found === undefined ? { ok: false, error: 'Unreadable' } : { ok: true, value: found.subarray(offset, offset + length) };
    },
  };
}

const NO_FILES = filesOf({});

test('the import section says what the module needs: its memory and which file functions', () => {
  const imports = readPluginImports(plugin);
  assert.ok(imports.ok);
  assert.deepEqual(imports.value.memory, { initial: 2, maximum: { kind: 'None' } });
  assert.deepEqual([...imports.value.functions].sort(), ['read', 'size']);
});

test('a binary that is not a plugin is refused with the reason', async () => {
  assert.deepEqual(readPluginImports(utf8Encode('#!/bin/sh\necho no')), { ok: false, error: { kind: 'NotWasm', detail: 'it does not start with the WebAssembly header' } });
  // Cut in the middle of a section.
  const cut = readPluginImports(plugin.subarray(0, 40));
  assert.ok(!cut.ok && cut.error.kind === 'NotWasm');
  // Linked with a memory of its own: the host could not cap it.
  const own = await runPlugin(fixture('plugin-own-memory.wasm'), 'count_words', '{"text":"a"}', LIMITS, NO_FILES);
  assert.deepEqual(own, { kind: 'Refused', refusal: { kind: 'NoMemoryImport' } });
  assert.match(describePluginRefusal({ kind: 'NoMemoryImport' }), /does not import its memory as fwa\.memory/);
  // A module that imports anything outside the interface, here WASI, never runs.
  const wasi = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x02, 0x0d, 0x01, 0x04, 0x77, 0x61, 0x73, 0x69, 0x04, 0x65, 0x78, 0x69, 0x74, 0x00, 0x00]);
  assert.deepEqual(readPluginImports(wasi), { ok: false, error: { kind: 'ForeignImport', module: 'wasi', name: 'exit' } });
});

test('a call passes JSON in and gets JSON out, in a fresh instance each time', async () => {
  const first = await runPlugin(plugin, 'count_words', '{"text":"one two  three"}', LIMITS, NO_FILES);
  assert.deepEqual(first, { kind: 'Returned', output: '{"words":3}' });
  const second = await runPlugin(plugin, 'count_words', '{"text":"again"}', LIMITS, NO_FILES);
  assert.deepEqual(second, { kind: 'Returned', output: '{"words":1}' });
});

test('a plugin reads files only through the host, and is told when it may not', async () => {
  const files = filesOf({ '/workspace/data.txt': 'abc' });
  assert.deepEqual(await runPlugin(plugin, 'file_sum', '{"path":"/workspace/data.txt"}', LIMITS, files), { kind: 'Returned', output: '{"size":3,"sum":294}' });
  assert.deepEqual(await runPlugin(plugin, 'file_sum', '{"path":"/memory/secret.txt"}', LIMITS, files), { kind: 'Returned', output: '{"size":-1,"sum":0}' });
  assert.deepEqual(await runPlugin(plugin, 'file_sum', '{"path":"relative.txt"}', LIMITS, files), { kind: 'Returned', output: '{"size":-2,"sum":0}' });
  assert.ok(files.asked.includes('/memory/secret.txt'), 'the host was asked, and it decided');
});

test('memory: the ceiling stops growth inside the plugin, and a module that starts above it is refused', async () => {
  const grown = await runPlugin(plugin, 'grow', '{}', { memoryBytes: 20 * 65536, outputBytes: 1000 }, NO_FILES);
  assert.deepEqual(grown, { kind: 'Returned', output: '{"pages":20}' });
  const large = await runPlugin(fixture('plugin-large.wasm'), 'count_words', '{"text":"a"}', LIMITS, NO_FILES);
  assert.deepEqual(large, { kind: 'Refused', refusal: { kind: 'MemoryOverLimit', declaredBytes: 67108864, limitBytes: LIMITS.memoryBytes } });
});

test('output over the limit, a trap, an unknown tool and a missing export each fail the call', async () => {
  assert.deepEqual(await runPlugin(plugin, 'repeat', '{"bytes":20000}', LIMITS, NO_FILES), { kind: 'OutputOverLimit' });
  const within = await runPlugin(plugin, 'repeat', '{"bytes":5}', LIMITS, NO_FILES);
  assert.deepEqual(within, { kind: 'Returned', output: '"xxxxx"' });
  const trapped = await runPlugin(plugin, 'trap', '{}', LIMITS, NO_FILES);
  assert.ok(trapped.kind === 'Failed' && /RuntimeError: unreachable/.test(trapped.detail), JSON.stringify(trapped));
  assert.deepEqual(await runPlugin(plugin, 'no_such_tool', '{}', LIMITS, NO_FILES), { kind: 'Failed', detail: 'the plugin reported a failure and gave no output' });
  // An empty module with the memory import and nothing else.
  const empty = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x02, 0x0f, 0x01, 0x03, 0x66, 0x77, 0x61, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x01]);
  assert.deepEqual(await runPlugin(empty, 'x', '{}', LIMITS, NO_FILES), { kind: 'Refused', refusal: { kind: 'MissingExport', name: 'fwa_alloc' } });
});

test('a failure of the host while a plugin reads a file reaches the caller and is not the plugin failing (D21)', async () => {
  const fault = new Error('the store failed');
  const broken: PluginFiles = {
    size: () => {
      throw fault;
    },
    read: () => {
      throw fault;
    },
  };
  await assert.rejects(runPlugin(plugin, 'file_sum', '{"path":"/workspace/data.txt"}', LIMITS, broken), (cause) => cause === fault);
});

// Modules by hand, for what no linker writes on request. Each imports fwa.memory and exports fwa_alloc (returns 16) and fwa_call.
const leb = (value: number): number[] => (value < 128 ? [value] : [(value % 128) + 128, ...leb(Math.floor(value / 128))]);
const name = (text: string): number[] => [...leb(text.length), ...utf8Encode(text)];
const section = (id: number, body: readonly number[]): number[] => [id, ...leb(body.length), ...body];
const MEMORY_IMPORT = [...name('fwa'), ...name('memory'), 0x02, 0x00, 1];
// Type 0 is fwa_alloc's (i32)->i32, type 1 is fwa_call's (i32 x4)->i32.
const ABI_TYPES = [0x60, 1, 0x7f, 1, 0x7f, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f];

interface HandBuilt {
  /** Types after the two the exports use: the first is type 2. */
  readonly types?: readonly (readonly number[])[];
  /** Imported functions, each as its name and type index. */
  readonly functions?: readonly (readonly [string, number])[];
  readonly tables?: readonly number[];
  readonly memories?: readonly number[];
  /** The body of fwa_call: its locals, then its code without the final `end`. */
  readonly call: readonly number[];
}

function handBuilt(module: HandBuilt): Uint8Array {
  const types = module.types ?? [];
  const imported = module.functions ?? [];
  const body = (code: readonly number[]): number[] => [...leb(code.length + 1), ...code, 0x0b];
  return new Uint8Array([
    ...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    ...section(1, [2 + types.length, ...ABI_TYPES, ...types.flat()]),
    ...section(2, [1 + imported.length, ...MEMORY_IMPORT, ...imported.flatMap(([text, type]) => [...name('fwa'), ...name(text), 0x00, type])]),
    ...section(3, [2, 0, 1]),
    ...(module.tables === undefined ? [] : section(4, module.tables)),
    ...(module.memories === undefined ? [] : section(5, module.memories)),
    ...section(7, [2, ...name('fwa_alloc'), 0x00, imported.length, ...name('fwa_call'), 0x00, imported.length + 1]),
    ...section(10, [2, ...body([0, 0x41, 16]), ...body(module.call)]),
  ]);
}

const SMALL = { memoryBytes: 1 << 20, outputBytes: 1000 };

test('a plugin that defines a memory of its own is refused, since the host could not hold it to the limit (D21)', async () => {
  // Grows memory 1 by 256 MiB and fills it: with a limit of 1 MiB this must never run.
  const grows = [0, 0x41, 0x80, 0x20, 0x40, 0x01, 0x1a, 0x41, 0x00, 0x41, 0x01, 0x41, 0x80, 0x80, 0x80, 0x80, 0x01, 0xfc, 0x0b, 0x01, 0x41, 0x00];
  const bytes = handBuilt({ memories: [1, 0x00, 0x00], call: grows });
  assert.deepEqual(readPluginImports(bytes), { ok: false, error: { kind: 'OwnMemory' } });
  assert.deepEqual(await runPlugin(bytes, 't', '{}', SMALL, NO_FILES), { kind: 'Refused', refusal: { kind: 'OwnMemory' } });
  assert.match(describePluginRefusal({ kind: 'OwnMemory' }), /defines a memory of its own/);
});

test('a plugin whose tables could grow without a ceiling is refused, since tables live outside the memory (D21)', async () => {
  // Grows table 0 by ten million entries.
  const grows = [0, 0xd0, 0x70, 0x41, 0x80, 0xad, 0xe2, 0x04, 0xfc, 0x0f, 0, 0x1a, 0x41, 0x00];
  const refusal: PluginRefusal = { kind: 'UnboundedTable', detail: 'it defines a table with no maximum size' };
  assert.deepEqual(await runPlugin(handBuilt({ tables: [1, 0x70, 0x00, 0x00], call: grows }), 't', '{}', SMALL, NO_FILES), { kind: 'Refused', refusal });
  assert.match(describePluginRefusal(refusal), /tables cannot be held to a ceiling/);
  const tooMany = handBuilt({ tables: [2, 0x70, 0x01, 0, ...leb(40_000), 0x6f, 0x01, 0, ...leb(40_000)], call: grows });
  assert.deepEqual(readPluginImports(tooMany), { ok: false, error: { kind: 'UnboundedTable', detail: 'its tables may grow past 65536 entries' } });
  // With a maximum, as a linker writes it, the module runs and table.grow fails inside it.
  const bounded = handBuilt({ tables: [1, 0x70, 0x01, 0, 4], call: grows });
  assert.deepEqual(await runPlugin(bounded, 't', '{}', SMALL, NO_FILES), { kind: 'Failed', detail: 'the plugin reported a failure and gave no output' });
});

test('a plugin that imports a file function with another type is refused, and cannot make the host fail (D21)', async () => {
  // fwa.size imported as (i64, i32) -> i32 and called with (0, 0); the host's answer reads its arguments as i32.
  const bytes = handBuilt({ types: [[0x60, 2, 0x7e, 0x7f, 1, 0x7f]], functions: [['size', 2]], call: [0, 0x42, 0, 0x41, 0, 0x10, 0] });
  const refusal: PluginRefusal = { kind: 'WrongImportType', name: 'size', expected: 'ii>i', found: 'Ii>i' };
  assert.deepEqual(await runPlugin(bytes, 't', '{}', SMALL, NO_FILES), { kind: 'Refused', refusal });
  assert.match(describePluginRefusal(refusal), /imports fwa\.size with the type Ii>i; fwa-plugin-1 defines it as ii>i/);
  const right = handBuilt({
    types: [
      [0x60, 2, 0x7f, 0x7f, 1, 0x7f],
      [0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
    ],
    functions: [
      ['size', 2],
      ['read', 3],
    ],
    call: [0, 0x41, 0],
  });
  assert.deepEqual(readPluginImports(right), { ok: true, value: { memory: { initial: 1, maximum: { kind: 'None' } }, functions: ['size', 'read'] } });
});

test('a plugin with a struct or array type is refused: it could allocate outside its memory (D21)', () => {
  // An array of i8, the type `array.new` needs.
  const bytes = handBuilt({ types: [[0x5e, 0x78, 0x01]], call: [0, 0x41, 0] });
  assert.deepEqual(readPluginImports(bytes), { ok: false, error: { kind: 'NotWasm', detail: 'a type that is not a plain function type' } });
});

test('a file of 2 GiB or more is reported as too large for an i32, not as a negative size that means something else (D21)', async () => {
  const huge: PluginFiles = { size: () => ({ ok: true, value: 3 * 2 ** 30 }), read: () => ({ ok: false, error: 'Unreadable' }) };
  assert.deepEqual(await runPlugin(plugin, 'file_sum', '{"path":"/workspace/big.bin"}', LIMITS, huge), { kind: 'Returned', output: '{"size":-3,"sum":0}' });
});
