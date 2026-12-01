import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { hashBytes } from '@fwa/core';
import { loadPythonAssets, PYODIDE_PINS } from '../src/index.ts';
import type { PythonAssetBytes, PythonAssetName } from '../src/index.ts';
import { pyodideFile, readPinnedBytes } from './support/harness.ts';

test('the installed pyodide package is the pinned release, file by file', () => {
  const manifest: unknown = JSON.parse(readFileSync(pyodideFile('package.json'), 'utf8'));
  assert.ok(typeof manifest === 'object' && manifest !== null && 'version' in manifest);
  assert.equal(manifest.version, PYODIDE_PINS.version);

  const pinned = [
    ['pyodide.asm.wasm', PYODIDE_PINS.wasm],
    ['python_stdlib.zip', PYODIDE_PINS.stdlib],
    ['pyodide-lock.json', PYODIDE_PINS.lock],
    ['pyodide.asm.mjs', PYODIDE_PINS.glue],
    ['pyodide.mjs', PYODIDE_PINS.loader],
  ] as const;
  for (const [name, expected] of pinned) {
    assert.equal(hashBytes(readFileSync(pyodideFile(name))), expected, name);
  }
});

test('the pinned files load, and the lock file inside them names the pinned Python', async () => {
  const assets = await loadPythonAssets(readPinnedBytes());
  assert.ok(assets.ok);
  assert.equal(assets.value.lock.info.python, PYODIDE_PINS.python);
  assert.ok(assets.value.lock.packages.has('numpy'));
});

test('one changed byte in any of the three files is a hash mismatch that names the file', async () => {
  const pinned = readPinnedBytes();
  const flipped = (bytes: Uint8Array): Uint8Array => {
    const copy = new Uint8Array(bytes); // not `slice`: on a Node Buffer that is a view of the same memory
    const at = copy.length >> 1;
    copy[at] = (copy[at] ?? 0) ^ 0x01;
    return copy;
  };
  const cases: readonly (readonly [PythonAssetName, PythonAssetBytes])[] = [
    ['Wasm', { ...pinned, wasm: flipped(pinned.wasm) }],
    ['Stdlib', { ...pinned, stdlib: flipped(pinned.stdlib) }],
    ['Lock', { ...pinned, lock: flipped(pinned.lock) }],
  ];
  const expected = { Wasm: PYODIDE_PINS.wasm, Stdlib: PYODIDE_PINS.stdlib, Lock: PYODIDE_PINS.lock };
  for (const [asset, bytes] of cases) {
    const loaded = await loadPythonAssets(bytes);
    assert.ok(!loaded.ok, `${asset}: a changed file was accepted`);
    assert.equal(loaded.error.kind, 'HashMismatch');
    assert.ok(loaded.error.kind === 'HashMismatch');
    assert.equal(loaded.error.asset, asset);
    assert.equal(loaded.error.expected, expected[asset]);
    assert.notEqual(loaded.error.found, expected[asset]);
  }
});

test('the standard library kept is the one that was hashed, whatever the caller does to its array after (S8)', async () => {
  const pinned = readPinnedBytes();
  const stdlib = new Uint8Array(pinned.stdlib);
  const loading = loadPythonAssets({ ...pinned, stdlib });
  // The interpreter is still compiling: the check has been made, the bytes may not have been taken yet.
  stdlib.fill(0);
  const assets = await loading;
  assert.ok(assets.ok);
  assert.equal(hashBytes(assets.value.stdlib), PYODIDE_PINS.stdlib);
});
