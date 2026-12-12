// The sandbox's test runner with the other test interfaces: mocha's and jest's
// globals, vitest's and @jest/globals' imports, expect and mock functions,
// tape and tap, and an assertion library from node_modules (a hand-written
// stand-in for chai, loaded as any package is).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { memoryFs } from './support/memory-fs.ts';
import { runTestsInEngine } from './support/test-engine.ts';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

const FILES: Record<string, string> = {
  '/repo/package.json': JSON.stringify({ name: 'repo', devDependencies: { jest: '1' } }),
  '/repo/vite/package.json': JSON.stringify({ name: 'vite-pkg', type: 'module', devDependencies: { vitest: '1' } }),
  '/repo/node_modules/fake-chai/package.json': JSON.stringify({ name: 'fake-chai', main: 'index.js' }),
  '/repo/node_modules/fake-chai/index.js': lines(
    "const { AssertionError } = require('assert');",
    'function expect(actual) {',
    '  const chain = { equal(expected) { if (actual !== expected) throw new AssertionError({ message: `expected ${actual} to equal ${expected}` }); return chain; } };',
    '  chain.to = chain; chain.be = chain;',
    '  return chain;',
    '}',
    'module.exports = { expect };',
  ),
  '/repo/jest.test.js': lines(
    "describe('jest globals', () => {",
    '  let count = 0;',
    '  beforeEach(() => { count++; });',
    "  it('matchers', () => {",
    '    expect(1 + 1).toBe(2);',
    '    expect({ a: 1, b: undefined }).toEqual({ a: 1 });',
    '    expect({ a: 1, b: undefined }).not.toStrictEqual({ a: 1 });',
    "    expect('hello').toMatch(/ell/);",
    "    expect([1, 2, 3]).toContain(2);",
    "    expect([1, 2, 3]).toHaveLength(3);",
    "    expect({ a: { b: [1] } }).toHaveProperty('a.b.0', 1);",
    "    expect({ a: 1, b: 2 }).toMatchObject({ a: 1 });",
    "    expect(() => { throw new TypeError('bad'); }).toThrow(TypeError);",
    "    expect(null).toBeNull(); expect(undefined).toBeUndefined(); expect(0).toBeDefined(); expect('').toBeFalsy(); expect(1).toBeTruthy();",
    '    expect(3).toBeGreaterThan(2); expect(3).toBeLessThanOrEqual(3); expect(0.1 + 0.2).toBeCloseTo(0.3);',
    "    expect({ id: 5, name: 'x' }).toEqual({ id: expect.any(Number), name: expect.stringContaining('x') });",
    '    expect(count).toBe(1);',
    '  });',
    "  it('resolves and rejects', async () => {",
    '    await expect(Promise.resolve(4)).resolves.toBe(4);',
    "    await expect(Promise.reject(new Error('no'))).rejects.toThrow('no');",
    '  });',
    "  it('mock functions', () => {",
    "    const fn = jest.fn((x) => x * 2).mockReturnValueOnce(10);",
    '    expect(fn(1)).toBe(10);',
    '    expect(fn(2)).toBe(4);',
    '    expect(fn.mock.calls).toEqual([[1], [2]]);',
    '    expect(fn).toHaveBeenCalledTimes(2);',
    '    expect(fn).toHaveBeenLastCalledWith(2);',
    "    const target = { greet: () => 'hi' };",
    "    const spy = jest.spyOn(target, 'greet').mockImplementation(() => 'mocked');",
    "    expect(target.greet()).toBe('mocked');",
    '    spy.mockRestore();',
    "    expect(target.greet()).toBe('hi');",
    '    const old = jest.genMockFunction(() => 1);',
    '    expect(old()).toBe(1);',
    '    expect(old).toHaveBeenCalledTimes(1);',
    '    expect(jest.isMockFunction(jest.genMockFn())).toBe(true);',
    '  });',
    "  it.each([[1, 1, 2], [2, 3, 5]])('adds %i and %i', (a, b, sum) => { expect(a + b).toBe(sum); });",
    "  it('a done callback', (done) => { setTimeout(done, 5); });",
    "  it('fails with a message', () => { expect([1, 2]).toContain(3); });",
    "  it.skip('skipped', () => { throw new Error('ran'); });",
    "  it.todo('to do');",
    '});',
    "test('a fake timer says it is not in the sandbox', () => { expect(() => jest.useFakeTimers()).toThrow(/^jest\\.useFakeTimers\\(\\) is not available in the sandbox/); });",
  ),
  '/repo/only.test.js': "it.only('the only one', () => {});\nit('not this', () => { throw new Error('ran'); });\n",
  '/repo/globals.test.ts': lines(
    "import { describe, expect, it, jest } from '@jest/globals';",
    "describe('@jest/globals', () => { it('imports', () => { expect(jest.fn()).not.toHaveBeenCalled(); }); });",
  ),
  '/repo/vite/sum.test.ts': lines(
    "import { describe, expect, it, test, vi, beforeAll } from 'vitest';",
    'let ready = false;',
    'beforeAll(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); ready = true; });',
    "describe('vitest', () => {",
    "  it('has the context and vi', ({ expect: local, task }) => {",
    '    local(ready).toBe(true);',
    "    expect(task.name).toBe('has the context and vi');",
    '    const fn = vi.fn().mockResolvedValue(3);',
    '    return expect(fn()).resolves.toBe(3);',
    '  });',
    "  test.each([{ a: 1, b: 2 }])('$a + $b', ({ a, b }) => { expect(a + b).toBe(3); });",
    "  it.skipIf(true)('skipped if', () => { throw new Error('ran'); });",
    '});',
  ),
  '/repo/mocha.test.js': lines(
    "const { expect } = require('fake-chai');",
    "globalThis.fromMocha = true;",
    "describe('mocha', function () {",
    '  this.timeout(100);',
    "  before(function () { this.value = 3; });",
    "  it('this and chai from node_modules', function () { expect(this.value).to.equal(3); });",
    "  it('chai fails', function () { expect(1).to.be.equal(2); });",
    "  it('slow', function (done) { setTimeout(done, 1000); });",
    "  context('nested', function () { specify('runs', function () {}); });",
    '});',
  ),
  '/repo/tape.test.js': lines(
    "const test = require('tape');",
    "test('tape passes', (t) => { t.plan(2); t.equal(1, 1); setTimeout(() => t.deepEqual({ a: [1] }, { a: [1] }), 5); });",
    "test('tape fails', (t) => { t.ok(false, 'not ok'); t.end(); });",
    "test('tape subtests', (t) => { t.test('child', (st) => { st.pass(); st.end(); }); t.test('bad child', (st) => { st.fail('broke'); st.end(); }); t.end(); });",
  ),
  '/repo/tap.test.js': lines(
    "const t = require('tap');",
    "t.test('tap match', async (t) => { t.match({ a: 'xyz', b: 2 }, { a: /y/ }); t.strictSame([1], [1]); t.throws(() => { throw new Error('x'); }); });",
    "t.equal(1, 2, 'top level fails');",
  ),
  '/repo/plans.test.js': lines(
    "const t = require('tap');",
    't.plan(2);',
    "t.test('subtests count toward a plan', (t) => { t.plan(2); t.test('one', (t) => { t.pass(); t.end(); }); t.test('two', (t) => { t.pass(); t.end(); }); });",
    "t.ok(true);",
  ),
  '/repo/snap.test.js': lines(
    "test('inline snapshots', () => {",
    "  expect({ b: [1, 'two'], a: new Map([[1, { c: null }]]) }).toMatchInlineSnapshot(`",
    '    {',
    '      "a": Map {',
    '        1 => {',
    '          "c": null,',
    '        },',
    '      },',
    '      "b": [',
    '        1,',
    '        "two",',
    '      ],',
    '    }',
    '  `);',
    "  expect('plain').toMatchInlineSnapshot(`\"plain\"`);",
    "  // A snapshot escapes a regular expression's special characters, as jest's and vitest's do.",
    "  expect(/^a+$/).toMatchInlineSnapshot(`/\\\\^a\\\\+\\\\$/`);",
    "  expect(() => { throw new Error('boom'); }).toThrowErrorMatchingInlineSnapshot(`\"boom\"`);",
    "  expect(() => { throw new TypeError('bang'); }).toThrowErrorMatchingInlineSnapshot(`[TypeError: bang]`);",
    '});',
    "test('the older format, with its prototypes', () => {",
    '  expect([{ x: undefined }]).toMatchInlineSnapshot(`',
    '    Array [',
    '      Object {',
    '        "x": undefined,',
    '      },',
    '    ]',
    '  `);',
    '});',
    "test('a snapshot that differs fails', () => { expect(2).toMatchInlineSnapshot('3'); });",
    "test('a snapshot file is not kept', () => { expect(1).toMatchSnapshot(); });",
  ),
  '/repo/later.test.js': "test('globals are back for the next file', () => { expect(globalThis.fromMocha).toBeUndefined(); expect(typeof describe).toBe('function'); });\n",
};

const ORDER = ['/repo/jest.test.js', '/repo/only.test.js', '/repo/globals.test.ts', '/repo/vite/sum.test.ts', '/repo/mocha.test.js', '/repo/tape.test.js', '/repo/tap.test.js', '/repo/plans.test.js', '/repo/snap.test.js', '/repo/later.test.js'];

const ran = runTestsInEngine(memoryFs(FILES), '/repo', ORDER);

async function outcomes(path: string): Promise<Map<string, { outcome: string; message: string }>> {
  const found = (await ran).report.files.find((entry) => entry.path === path);
  if (found === undefined) assert.fail(`no report for ${path}`);
  if (!found.loaded) assert.fail(`${path} did not load: ${found.problem}`);
  return new Map(found.tests.map((one) => [one.name, { outcome: one.outcome, message: one.message }]));
}

function expectOutcomes(found: Map<string, { outcome: string }>, expected: Record<string, string>): void {
  assert.deepEqual(Object.fromEntries([...found].map(([name, { outcome }]) => [name, outcome])), expected);
}

test("jest's globals: describe, it, hooks, each, skip, todo, done, expect and jest.fn", async () => {
  const found = await outcomes('/repo/jest.test.js');
  expectOutcomes(found, {
    'jest globals > matchers': 'Passed',
    'jest globals > resolves and rejects': 'Passed',
    'jest globals > mock functions': 'Passed',
    'jest globals > adds 1 and 1': 'Passed',
    'jest globals > adds 2 and 3': 'Passed',
    'jest globals > a done callback': 'Passed',
    'jest globals > fails with a message': 'Failed',
    'jest globals > skipped': 'Skipped',
    'jest globals > to do': 'Skipped',
    'a fake timer says it is not in the sandbox': 'Passed',
  });
  assert.match(found.get('jest globals > fails with a message')?.message ?? '', /toContain/);
});

test('.only runs only the tests marked so in its file', async () => {
  expectOutcomes(await outcomes('/repo/only.test.js'), { 'the only one': 'Passed', 'not this': 'Skipped' });
});

test('@jest/globals and vitest are modules a test file imports', async () => {
  expectOutcomes(await outcomes('/repo/globals.test.ts'), { '@jest/globals > imports': 'Passed' });
  expectOutcomes(await outcomes('/repo/vite/sum.test.ts'), {
    'vitest > has the context and vi': 'Passed',
    'vitest > 1 + 2': 'Passed',
    'vitest > skipped if': 'Skipped',
  });
});

test("mocha's this, timeouts and contexts, with an assertion library loaded from node_modules", async () => {
  const found = await outcomes('/repo/mocha.test.js');
  expectOutcomes(found, {
    'mocha > this and chai from node_modules': 'Passed',
    'mocha > chai fails': 'Failed',
    'mocha > slow': 'Failed',
    'mocha > nested > runs': 'Passed',
  });
  assert.match(found.get('mocha > chai fails')?.message ?? '', /expected 1 to equal 2/);
  assert.match(found.get('mocha > slow')?.message ?? '', /Timeout of 100ms/);
});

test("tape and tap count their assertions into a test each, a subtest's into its parent's", async () => {
  const tape = await outcomes('/repo/tape.test.js');
  expectOutcomes(tape, { 'tape passes': 'Passed', 'tape fails': 'Failed', 'tape subtests': 'Failed' });
  assert.match(tape.get('tape fails')?.message ?? '', /1 assertion failed: not ok/);
  assert.match(tape.get('tape subtests')?.message ?? '', /bad child: broke/);
  const tap = await outcomes('/repo/tap.test.js');
  assert.equal(tap.get('tap match')?.outcome, 'Passed');
  assert.equal(tap.get('top-level assertions')?.outcome, 'Failed');
  // A subtest is one assertion toward its parent's plan, and a test at the top level toward the file's.
  expectOutcomes(await outcomes('/repo/plans.test.js'), { 'subtests count toward a plan': 'Passed', 'top-level assertions': 'Passed' });
});

test('inline snapshots compare in both formats; snapshot files are not kept', async () => {
  const found = await outcomes('/repo/snap.test.js');
  expectOutcomes(found, {
    'inline snapshots': 'Passed',
    'the older format, with its prototypes': 'Passed',
    'a snapshot that differs fails': 'Failed',
    'a snapshot file is not kept': 'Failed',
  });
  assert.match(found.get('a snapshot that differs fails')?.message ?? '', /toMatchInlineSnapshot/);
  assert.match(found.get('a snapshot file is not kept')?.message ?? '', /keeps no snapshot files/);
});

test('a global one file sets is gone in the next, and the interface globals are there again', async () => {
  expectOutcomes(await outcomes('/repo/later.test.js'), { 'globals are back for the next file': 'Passed' });
});
