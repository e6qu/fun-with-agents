import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { utf8Encode } from '@fwa/core';
import { describePluginRefusal, readPluginImports, runPlugin } from '../src/index.ts';
import type { PluginFiles } from '../src/index.ts';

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
