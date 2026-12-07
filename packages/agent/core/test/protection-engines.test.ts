// The protecting patterns on an engine with less of the language (18.4, 30.1):
// the components built for wasmtime have no String.prototype.normalize. Kept
// apart from protection.test.ts, which also runs in the sandbox, because this
// takes a method off the engine while it runs.

import assert from 'node:assert/strict';
import { test } from 'node:test';

test('18.4, 30.1: on an engine with no String.prototype.normalize (the wasmtime components), a protecting pattern still loads and matches in any letter case', async () => {
  const normalize: unknown = Reflect.get(String.prototype, 'normalize');
  assert.ok(Reflect.deleteProperty(String.prototype, 'normalize'));
  try {
    // A copy of the module of its own, loaded while the engine has no such method.
    const copy = new URL('../src/control/protection.ts?engine=without-normalize', import.meta.url).href;
    const loaded: unknown = await import(copy);
    const protects: unknown = typeof loaded === 'object' && loaded !== null ? Reflect.get(loaded, 'protectsPath') : undefined;
    if (typeof protects !== 'function') assert.fail('the module has no protectsPath');
    const call = (pattern: string, path: string): unknown => Reflect.apply(protects, undefined, [pattern, path]);
    assert.equal(call('docs/DESIGN.md', 'DOCS/design.md'), true);
    assert.equal(call('**/.env', 'src/.ENV'), true);
    assert.equal(call('secret.txt', 'ſecret.txt'), true);
    assert.equal(call('docs/**/*review*', 'docs/a/notes.md'), false);
  } finally {
    Object.defineProperty(String.prototype, 'normalize', { value: normalize, writable: true, configurable: true, enumerable: false });
  }
});
