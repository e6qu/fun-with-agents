// The sandbox's test runner as Node: how a test file finds its modules (relative
// paths, a package's own name, node_modules, `#imports`), `import.meta` and
// top-level await, the built-in modules backed by the workspace, the ones the
// sandbox refuses, the globals, the virtual clock and node:test's hooks.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { memoryFs } from './support/memory-fs.ts';
import { runTestsInEngine } from './support/test-engine.ts';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

const FILES: Record<string, string> = {
  '/repo/package.json': JSON.stringify({ name: 'self-pkg', type: 'module', exports: { '.': './lib/index.js', './extra': './lib/extra.ts' }, imports: { '#inner': './lib/inner.ts', '#dep': 'dep' } }),
  '/repo/lib/index.ts': "export const fromIndex = 'index';\n",
  '/repo/lib/extra.ts': "export const extra = 'extra';\n",
  '/repo/lib/inner.ts': "export const inner = 'inner';\n",
  '/repo/lib/plain.mjs': "export const plain = 'mjs';\n",
  '/repo/lib/common.cjs': "module.exports = { common: 'cjs', dirname: __dirname, filename: __filename };\n",
  '/repo/lib/data.json': '{ "answer": 42 }\n',
  '/repo/lib/folder/index.ts': "export const folder = 'folder';\n",
  '/repo/lib/waits.ts': "await Promise.resolve();\nexport const waited = 'waited';\n",
  '/repo/node_modules/dep/package.json': JSON.stringify({
    name: 'dep',
    exports: { '.': { import: './esm.mjs', require: './cjs.js', default: './cjs.js' }, './sub/*': './subs/*.js', './package.json': './package.json' },
  }),
  '/repo/node_modules/dep/esm.mjs': "export const how = 'import';\n",
  '/repo/node_modules/dep/cjs.js': "exports.how = 'require';\n",
  '/repo/node_modules/dep/subs/one.js': "exports.one = 1;\n",
  '/repo/node_modules/old/package.json': JSON.stringify({ name: 'old', main: 'lib/main' }),
  '/repo/node_modules/old/lib/main.js': "module.exports = function old() { return 'main'; };\n",
  '/repo/node_modules/@scope/pkg/index.js': "exports.scoped = true;\n",
  '/repo/node_modules/dep/node_modules/nested/index.js': "exports.nested = true;\n",
  '/repo/resolve.test.ts': lines(
    "import assert from 'node:assert/strict';",
    "import { createRequire } from 'node:module';",
    "import { test } from 'node:test';",
    "import { fromIndex } from 'self-pkg';",
    "import { extra } from 'self-pkg/extra';",
    "import { inner } from '#inner';",
    "import { how as viaImports } from '#dep';",
    "import { plain } from './lib/plain.mjs';",
    "import common from './lib/common.cjs';",
    "import data from './lib/data.json';",
    "import { folder } from './lib/folder';",
    "import { fromIndex as byJs } from './lib/index.js';",
    "import { how } from 'dep';",
    "import old from 'old';",
    "import { scoped } from '@scope/pkg';",
    "const require = createRequire(import.meta.url);",
    "test('relative paths, extensions, directories and JSON', () => {",
    "  assert.deepEqual([plain, common.common, data.answer, folder, byJs], ['mjs', 'cjs', 42, 'folder', 'index']);",
    "  assert.deepEqual([common.dirname, common.filename], ['/repo/lib', '/repo/lib/common.cjs']);",
    '});',
    "test('the package by its own name and its imports', () => { assert.deepEqual([fromIndex, extra, inner, viaImports], ['index', 'extra', 'inner', 'import']); });",
    "test('node_modules with exports, main and scopes', () => {",
    "  assert.deepEqual([how, old(), scoped], ['import', 'main', true]);",
    "  assert.equal(require('dep').how, 'require');",
    "  assert.equal(require('dep/sub/one').one, 1);",
    "  assert.equal(require('dep/package.json').name, 'dep');",
    '});',
    "test('a missing module says where it was looked for', () => { assert.throws(() => require('nowhere'), (error) => error.code === 'MODULE_NOT_FOUND' && /nowhere/.test(error.message)); });",
    "test('a path the exports do not list is refused', () => { assert.throws(() => require('dep/subs/one.js'), (error) => error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' && /does not export/.test(error.message)); });",
  ),
  '/repo/meta.test.mjs': lines(
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "const loaded = await import('./lib/waits.ts');",
    "test('import.meta', () => {",
    "  assert.equal(import.meta.url, 'file:///repo/meta.test.mjs');",
    "  assert.equal(import.meta.filename, '/repo/meta.test.mjs');",
    "  assert.equal(import.meta.dirname, '/repo');",
    "  assert.equal(import.meta.resolve('./lib/plain.mjs'), 'file:///repo/lib/plain.mjs');",
    '});',
    "test('top-level await, here and in a module imported', () => { assert.equal(loaded.waited, 'waited'); });",
  ),
  '/repo/builtins.test.ts': lines(
    "import assert from 'node:assert/strict';",
    "import fs from 'node:fs';",
    "import { readFile, writeFile, mkdir, readdir, rm, stat } from 'node:fs/promises';",
    "import path from 'node:path';",
    "import { EventEmitter, once } from 'node:events';",
    "import util from 'node:util';",
    "import os from 'node:os';",
    "import { fileURLToPath, pathToFileURL } from 'node:url';",
    "import { createHash, randomBytes } from 'node:crypto';",
    "import { test } from 'node:test';",
    "test('fs reads and writes the workspace', async () => {",
    "  assert.equal(fs.readFileSync('/repo/lib/data.json', 'utf8').trim(), '{ \"answer\": 42 }');",
    "  await mkdir('/repo/out/deep', { recursive: true });",
    "  await writeFile('/repo/out/deep/a.txt', 'written');",
    "  fs.writeFileSync('/repo/out/b.txt', Buffer.from('bytes'));",
    "  assert.equal(await readFile('/repo/out/deep/a.txt', 'utf8'), 'written');",
    "  assert.deepEqual((await readdir('/repo/out')).sort(), ['b.txt', 'deep']);",
    "  assert.equal((await stat('/repo/out/b.txt')).size, 5);",
    "  assert.equal(fs.existsSync('/repo/out/nothing'), false);",
    "  await rm('/repo/out/deep', { recursive: true });",
    "  assert.equal(fs.existsSync('/repo/out/deep'), false);",
    "  assert.throws(() => fs.readFileSync('/repo/missing.txt'), (error) => error.code === 'ENOENT');",
    "  assert.equal(process.cwd(), '/repo');",
    "  assert.equal(fs.readFileSync('lib/data.json', 'utf8').length > 0, true);",
    '});',
    "test('path, url, util, events, os and crypto', async () => {",
    "  assert.equal(path.join('/a/b', '../c', 'd.ts'), '/a/c/d.ts');",
    "  assert.equal(path.relative('/a/b', '/a/c'), '../c');",
    "  assert.equal(fileURLToPath(pathToFileURL('/x y/z')), '/x y/z');",
    "  assert.equal(util.format('%s=%d %j', 'a', 1, { b: 2 }), 'a=1 {\"b\":2}');",
    "  assert.equal(util.inspect({ a: [1, 'x'] }), \"{ a: [ 1, 'x' ] }\");",
    "  const emitter = new EventEmitter();",
    "  setTimeout(() => emitter.emit('ready', 7), 10);",
    "  assert.deepEqual(await once(emitter, 'ready'), [7]);",
    "  assert.match(os.hostname(), /sandbox/);",
    "  assert.equal(createHash('sha256').update('abc').digest('hex'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');",
    '  assert.equal(randomBytes(100000).length, 100000);',
    "  assert.deepEqual([new URL('http://[0:0:0:0:0:0:0:1]/').host, new URL('http://[::ffff:1.2.3.4]/').hostname, new URL('http://[1:0:0:2:0:0:0:3]/').hostname], ['[::1]', '[::ffff:102:304]', '[1:0:0:2::3]']);",
    "  assert.deepEqual([URL.canParse('http://[1:2:3]/'), URL.canParse('http://[::1::]/'), URL.canParse('http://[1.2.3.4]/')], [false, false, false]);",
    "  assert.deepEqual([atob(' aGk= '), atob('aGk')], ['hi', 'hi']);",
    "  assert.throws(() => atob('ab.c'), (error: Error) => error.name === 'InvalidCharacterError');",
    '});',
    "test('a function the sandbox lacks throws saying so', () => { assert.throws(() => fs.watch('/repo'), /not available in the sandbox/); });",
    "test('process.exit fails the test that calls it', () => { process.exit(3); });",
    "test('the next test still runs', () => {});",
    "test('Error.captureStackTrace, and process.argv can be set', () => {",
    "  class Coded extends Error { constructor(message: string) { super(message); Error.captureStackTrace(this, this.constructor); } }",
    "  assert.match(new Coded('x').stack ?? '', /^Error: x/);",
    '  const hold = process.argv;',
    "  process.argv = ['node', 'script.js', 'user'];",
    "  assert.deepEqual(process.argv.slice(2), ['user']);",
    '  process.argv = hold;',
    '});',
  ),
  '/repo/refused.test.ts': "import { Script } from 'node:vm';\nimport { test } from 'node:test';\ntest('never', () => { void Script; });\n",
  '/repo/processes.test.ts': lines(
    "import assert from 'node:assert/strict';",
    "import { execSync, spawn } from 'node:child_process';",
    "import cluster from 'node:cluster';",
    "import { isMainThread, parentPort, Worker } from 'node:worker_threads';",
    "import { test } from 'node:test';",
    "test('processes and threads import, and what starts one fails', () => {",
    '  assert.equal(isMainThread, true);',
    '  assert.equal(parentPort, null);',
    '  assert.equal(cluster.isPrimary, true);',
    "  assert.throws(() => spawn('ls'), { code: 'ERR_NOT_IN_SANDBOX', message: /^child_process\\.spawn\\(\\) is not available in the sandbox: the sandbox has no processes$/ });",
    "  assert.throws(() => execSync('ls'), { code: 'ERR_NOT_IN_SANDBOX' });",
    "  assert.throws(() => cluster.fork(), { code: 'ERR_NOT_IN_SANDBOX' });",
    "  assert.throws(() => new Worker('./worker.js'), { code: 'ERR_NOT_IN_SANDBOX', message: /the sandbox has no threads/ });",
    '});',
  ),
  '/repo/refused-net.test.mjs': "import 'node:http';\n",
  '/repo/timers.test.ts': lines(
    "import assert from 'node:assert/strict';",
    "import { setTimeout as sleep } from 'node:timers/promises';",
    "import { test } from 'node:test';",
    "test('timers run on a virtual clock', async () => {",
    '  const started = Date.now();',
    '  const order: string[] = [];',
    "  setTimeout(() => order.push('late'), 50);",
    "  setTimeout(() => order.push('early'), 10);",
    "  setImmediate(() => order.push('immediate'));",
    "  queueMicrotask(() => order.push('micro'));",
    "  process.nextTick(() => order.push('tick'));",
    '  await sleep(1000);',
    "  assert.deepEqual([order.slice(0, 2).sort(), order.slice(2)], [['micro', 'tick'], ['immediate', 'early', 'late']]);",
    '  assert.ok(Date.now() - started >= 1000);',
    '});',
    "test('a test that never settles times out', { timeout: 200 }, () => new Promise(() => {}));",
    "test('structuredClone, TextEncoder and Buffer', () => {",
    '  const value = { date: new Date(0), map: new Map([[1, 2]]) };',
    '  assert.deepEqual(structuredClone(value), value);',
    "  assert.deepEqual([...new TextEncoder().encode('é')], [195, 169]);",
    "  assert.equal(Buffer.from('hi').toString('base64'), 'aGk=');",
    "  // Node bounds base64 by the string's length, as it allocates.",
    "  assert.deepEqual([Buffer.byteLength('T\\nQ==', 'base64'), Buffer.byteLength('abc', 'hex'), Buffer.byteLength('é')], [2, 1, 2]);",
    '});',
    "globalThis.leaked = 'leaked';",
  ),
  '/repo/hooks.test.ts': lines(
    "import assert from 'node:assert/strict';",
    "import { after, afterEach, before, beforeEach, describe, it, test } from 'node:test';",
    'const seen: string[] = [];',
    "before(() => seen.push('before'));",
    "beforeEach(() => seen.push('each'));",
    "afterEach(() => seen.push('after each'));",
    "describe('suite', () => {",
    "  before(() => seen.push('suite before'));",
    "  after(() => seen.push('suite after'));",
    "  it('one', () => { seen.push('one'); });",
    "  it('two', () => { seen.push('two'); });",
    '});',
    "test('order', () => { assert.deepEqual(seen, ['before', 'suite before', 'each', 'one', 'after each', 'each', 'two', 'after each', 'suite after', 'each']); });",
    "test('a context runs its own subtests and hooks', async (t) => {",
    "  t.beforeEach(() => seen.push('sub each'));",
    "  await t.test('sub', () => {});",
    "  assert.equal(seen.at(-1), 'sub each');",
    '});',
    "describe('a failing hook', () => { before(() => { throw new Error('hook broke'); }); it('inside', () => {}); });",
  ),
  '/repo/cond/tsconfig.base.json': JSON.stringify({ compilerOptions: { customConditions: ['source'] } }),
  '/repo/cond/tsconfig.json': '// a comment, as tsconfig allows\n{ "extends": "./tsconfig.base.json" }\n',
  '/repo/cond/package.json': JSON.stringify({ name: 'cond-pkg', exports: { '.': { source: './src/index.ts', default: './dist/index.js' } } }),
  '/repo/cond/src/index.ts': "export const from = 'source';\n",
  '/repo/node_modules/built/package.json': JSON.stringify({ name: 'built', main: 'dist/built.js' }),
  '/repo/cond/cond.test.ts': lines(
    "import assert from 'node:assert/strict';",
    "import { createRequire } from 'node:module';",
    "import { test } from 'node:test';",
    "import { from } from 'cond-pkg';",
    "const require = createRequire(import.meta.url);",
    "test('the conditions tsconfig names pick the export', () => { assert.equal(from, 'source'); });",
    "test('a package whose main is not built says so', () => { assert.throws(() => require('built'), /main \\/repo\\/node_modules\\/built\\/dist\\/built\\.js is not there/); });",
  ),
  '/repo/clean.test.ts': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('a global one file set is gone in the next', () => { assert.equal((globalThis as Record<string, unknown>).leaked, undefined); });\n",
};

const ORDER = [
  '/repo/resolve.test.ts',
  '/repo/meta.test.mjs',
  '/repo/builtins.test.ts',
  '/repo/refused.test.ts',
  '/repo/processes.test.ts',
  '/repo/refused-net.test.mjs',
  '/repo/timers.test.ts',
  '/repo/hooks.test.ts',
  '/repo/cond/cond.test.ts',
  '/repo/clean.test.ts',
];

const fs = memoryFs(FILES);
const ran = runTestsInEngine(fs, '/repo', ORDER);

async function outcomes(path: string): Promise<Array<[string, string, string]>> {
  const found = (await ran).report.files.find((entry) => entry.path === path);
  if (found === undefined) assert.fail(`no report for ${path}`);
  if (!found.loaded) assert.fail(`${path} did not load: ${found.problem}`);
  return found.tests.map((one) => [one.name, one.outcome, one.message]);
}

function passedAll(found: Array<[string, string, string]>): void {
  assert.deepEqual(
    found.filter(([, outcome]) => outcome !== 'Passed'),
    [],
  );
}

test('a test file finds its modules as Node does: extensions, directories, JSON, its own name, #imports and node_modules', async () => {
  const found = await outcomes('/repo/resolve.test.ts');
  passedAll(found);
  assert.equal(found.length, 5);
});

test('import.meta and top-level await work, in the test file and in what it imports', async () => {
  const found = await outcomes('/repo/meta.test.mjs');
  passedAll(found);
  assert.equal(found.length, 2);
});

test('the built-in modules work on the workspace, and process.exit fails only the test that called it', async () => {
  const found = await outcomes('/repo/builtins.test.ts');
  assert.deepEqual(
    found.map(([name, outcome]) => [name, outcome]),
    [
      ['fs reads and writes the workspace', 'Passed'],
      ['path, url, util, events, os and crypto', 'Passed'],
      ['a function the sandbox lacks throws saying so', 'Passed'],
      ['process.exit fails the test that calls it', 'Failed'],
      ['the next test still runs', 'Passed'],
      ['Error.captureStackTrace, and process.argv can be set', 'Passed'],
    ],
  );
  assert.match(found[3]?.[2] ?? '', /process\.exit\(3\) was called/);
  assert.equal(fs.text('/repo/out/b.txt'), 'bytes');
});

test('a module the sandbox does not have stops its file loading, with the reason', async () => {
  const files = (await ran).report.files;
  const refused = files.find((entry) => entry.path === '/repo/refused.test.ts');
  assert.equal(refused?.loaded, false);
  assert.match(refused?.problem ?? '', /cannot import "node:vm" in the sandbox: the sandbox does not run code in a new context/);
  const net = files.find((entry) => entry.path === '/repo/refused-net.test.mjs');
  assert.equal(net?.loaded, false);
  assert.match(net?.problem ?? '', /cannot import "node:http" in the sandbox/);
});

test('processes and threads can be imported, and starting one fails saying why', async () => {
  passedAll(await outcomes('/repo/processes.test.ts'));
});

test('timers run on a virtual clock, a test that never settles times out, and the web globals are there', async () => {
  const found = await outcomes('/repo/timers.test.ts');
  assert.deepEqual(
    found.map(([name, outcome]) => [name, outcome]),
    [
      ['timers run on a virtual clock', 'Passed'],
      ['a test that never settles times out', 'Failed'],
      ['structuredClone, TextEncoder and Buffer', 'Passed'],
    ],
  );
  assert.match(found[1]?.[2] ?? '', /Timeout of 200ms exceeded/);
  assert.ok((await ran).clock >= 1200);
});

test("node:test's hooks run in order, a context has its own, and a failing hook fails what it guards", async () => {
  const found = await outcomes('/repo/hooks.test.ts');
  const byName = new Map(found.map(([name, outcome, message]) => [name, { outcome, message }]));
  for (const name of ['suite > one', 'suite > two', 'order', 'a context runs its own subtests and hooks', 'a context runs its own subtests and hooks > sub']) {
    assert.equal(byName.get(name)?.outcome, 'Passed', name);
  }
  assert.equal(byName.get('a failing hook > inside')?.outcome, 'Failed');
  assert.match(byName.get('a failing hook > inside')?.message ?? '', /hook broke/);
});

test("tsconfig's customConditions choose among a package's exports, and an unbuilt main is named", async () => {
  const found = await outcomes('/repo/cond/cond.test.ts');
  passedAll(found);
  assert.equal(found.length, 2);
});

test('a global set by one file is gone in the next', async () => {
  passedAll(await outcomes('/repo/clean.test.ts'));
});
