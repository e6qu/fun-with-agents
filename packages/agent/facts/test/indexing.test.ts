// The agent side of the code indexers (22.7, D34): what an indexer says is
// parsed, turned into facts, and remembered by the content it was said about.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { WorkspacePath } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import {
  alreadyIndexed,
  arrayFactIndex,
  factsOfFile,
  indexerFor,
  indexerOutputCodec,
  indexerReads,
  indexInputCodec,
  indexReportCodec,
  isTestFile,
  readingsFor,
  SymbolName,
} from '../src/index.ts';
import { TYPESCRIPT_INDEXER_PROGRAM } from '../src/indexers/index.ts';
import type { GraphNode, IndexerItem, TripleDraft } from '../src/index.ts';
import { caller, concept, contentHash, draft, file, limits, must, mustFail, openMemory, tempDatabase } from './support.ts';
import type { TempDatabase } from './support.ts';

const databases: TempDatabase[] = [];
after(() => {
  for (const database of databases) database.remove();
});

const path = (text: string): WorkspacePath => must(WorkspacePath.parse(text));
const name = (text: string): SymbolName => must(SymbolName.parse(text));
const typescript = indexerFor('TypeScript');
const python = indexerFor('Python');

function show(node: GraphNode): string {
  return node.kind === 'File' ? node.path : node.kind === 'Symbol' ? `<${node.name}@${node.contentHash.slice(0, 4)}>` : node.kind === 'Concept' ? `"${node.label}"` : node.kind;
}
const lines = (triples: readonly TripleDraft[]): string[] => triples.map((triple) => `${show(triple.subject)} ${triple.predicate} ${show(triple.object)}`);

test('each indexer has a name, a version that names its parser, and the files it reads', () => {
  assert.equal(typescript.name, 'typescript');
  assert.equal(typescript.version, '2+ts6.0.3');
  assert.equal(python.name, 'python');
  assert.equal(python.version, '2+py3.14.2');
  assert.ok(indexerReads(typescript, path('/src/a.ts')));
  assert.ok(indexerReads(typescript, path('/src/a.test.tsx')));
  assert.ok(indexerReads(typescript, path('/src/a.mjs')));
  assert.ok(!indexerReads(typescript, path('/src/a.py')));
  assert.ok(!indexerReads(typescript, path('/src/.ts')));
  assert.ok(indexerReads(python, path('/src/a.py')));
  assert.ok(!indexerReads(python, path('/src/README.md')));
});

test('a file is a test by its name', () => {
  assert.ok(isTestFile('TypeScript', path('/src/a.test.ts')));
  assert.ok(isTestFile('TypeScript', path('/src/a.spec.mjs')));
  assert.ok(!isTestFile('TypeScript', path('/src/test.ts')));
  assert.ok(!isTestFile('TypeScript', path('/test/a.ts')));
  assert.ok(isTestFile('Python', path('/pkg/test_a.py')));
  assert.ok(isTestFile('Python', path('/pkg/a_test.py')));
  assert.ok(!isTestFile('Python', path('/pkg/a.py')));
});

test('what an indexer says is parsed; anything else is refused (19.2)', () => {
  const parsed = must(
    parseJson(
      indexerOutputCodec,
      '{"kind":"Parsed","items":[{"kind":"Defines","symbol":"f"},{"kind":"Imports","target":{"kind":"Relative","path":"./b.ts"}},{"kind":"Uses","from":"f","target":{"kind":"Module","name":"node:fs"}}]}',
    ),
  );
  assert.deepEqual(parsed, {
    kind: 'Parsed',
    items: [
      { kind: 'Defines', symbol: 'f' },
      { kind: 'Imports', target: { kind: 'Relative', path: './b.ts' } },
      { kind: 'Uses', from: 'f', target: { kind: 'Module', name: 'node:fs' } },
    ],
  });
  assert.deepEqual(must(parseJson(indexerOutputCodec, '{"kind":"Unparsable","detail":"line 1: no"}')), { kind: 'Unparsable', detail: 'line 1: no' });
  assert.deepEqual(must(parseJson(indexerOutputCodec, '{"kind":"Failed","detail":"RecursionError"}')), { kind: 'Failed', detail: 'RecursionError' });
  // A fact in the graph's own form is not something an indexer says.
  mustFail(parseJson(indexerOutputCodec, '{"kind":"Parsed","items":[{"subject":{"kind":"Agent","actor":"main"},"predicate":"relates_to","object":{"kind":"Agent","actor":"main"}}]}'));
  mustFail(parseJson(indexerOutputCodec, '{"kind":"Parsed","items":[{"kind":"Defines","symbol":""}]}'));
  mustFail(parseJson(indexerOutputCodec, '{"kind":"Parsed","items":[{"kind":"Defines","symbol":"a\\u0000b"}]}'));
  mustFail(parseJson(indexerOutputCodec, 'not json'));
  mustFail(parseJson(indexReportCodec, '{"version":"1","files":[{"path":"relative.ts","reading":{"kind":"NotText"}}]}'));
  mustFail(parseJson(indexReportCodec, '{"version":"1","files":[{"path":"/a.ts","reading":{"kind":"Read","hash":"abc","output":"{}"}}]}'));
});

test('the facts of a file: the marker, its directory, and one fact for each thing said, once', () => {
  const hash = contentHash('content one');
  const items: IndexerItem[] = [
    { kind: 'Imports', target: { kind: 'Relative', path: './b.ts' } },
    { kind: 'Imports', target: { kind: 'Relative', path: '../lib/c.ts' } },
    { kind: 'Imports', target: { kind: 'Module', name: 'node:fs' } },
    { kind: 'Imports', target: { kind: 'Relative', path: '../../../outside.ts' } },
    { kind: 'Defines', symbol: name('C') },
    { kind: 'Defines', symbol: name('C.m') },
    { kind: 'Member', symbol: name('C.m'), of: name('C') },
    { kind: 'Defines', symbol: name('f') },
    { kind: 'Calls', from: name('f'), to: name('C.m') },
    { kind: 'Calls', from: name('f'), to: name('C.m') },
    { kind: 'References', from: name('C.m'), to: name('f') },
    { kind: 'Uses', from: name('f'), target: { kind: 'Relative', path: './b.ts' } },
    { kind: 'Uses', from: name('f'), target: { kind: 'Module', name: 'node:fs' } },
  ];
  const facts = must(factsOfFile(typescript, path('/src/app/a.ts'), hash, items));
  assert.equal(facts.indexer, 'typescript');
  assert.equal(facts.version, typescript.version);
  assert.equal(facts.contentHash, hash);
  const h = hash.slice(0, 4);
  assert.deepEqual(lines(facts.triples), [
    '/src/app/a.ts indexed_by "typescript indexer 2+ts6.0.3"',
    '/src/app/a.ts part_of /src/app',
    '/src/app/a.ts imports /src/app/b.ts',
    '/src/app/a.ts imports /src/lib/c.ts',
    '/src/app/a.ts imports "node:fs"',
    // An import that leaves the workspace names no file in it: it is kept by its text.
    '/src/app/a.ts imports "../../../outside.ts"',
    `/src/app/a.ts defines <C@${h}>`,
    `/src/app/a.ts defines <C.m@${h}>`,
    `<C.m@${h}> part_of <C@${h}>`,
    `/src/app/a.ts defines <f@${h}>`,
    `<f@${h}> calls <C.m@${h}>`,
    `<C.m@${h}> references <f@${h}>`,
    `<f@${h}> references /src/app/b.ts`,
    `<f@${h}> references "node:fs"`,
  ]);
});

test('a file with nothing in it still has its marker, and a file at the root is part of the root', () => {
  const facts = must(factsOfFile(python, path('/setup.py'), contentHash(''), []));
  assert.deepEqual(lines(facts.triples), ['/setup.py indexed_by "python indexer 2+py3.14.2"', '/setup.py part_of /']);
});

test('a test file tests the files it imports, other tests aside', () => {
  const items: IndexerItem[] = [
    { kind: 'Imports', target: { kind: 'Relative', path: './a.ts' } },
    { kind: 'Imports', target: { kind: 'Relative', path: './helpers.test.ts' } },
    { kind: 'Imports', target: { kind: 'Module', name: 'node:test' } },
  ];
  const facts = must(factsOfFile(typescript, path('/src/a.test.ts'), contentHash('t'), items));
  assert.deepEqual(lines(facts.triples).slice(2), [
    '/src/a.test.ts imports /src/a.ts',
    '/src/a.test.ts tests /src/a.ts',
    '/src/a.test.ts imports /src/helpers.test.ts',
    '/src/a.test.ts imports "node:test"',
  ]);
  const plain = must(factsOfFile(typescript, path('/src/b.ts'), contentHash('t'), items));
  assert.ok(!lines(plain.triples).some((line) => line.includes(' tests ')));
});

test('output that mentions a symbol the file does not define, or a module that cannot be named, is refused whole', () => {
  const hash = contentHash('x');
  assert.match(mustFail(factsOfFile(typescript, path('/a.ts'), hash, [{ kind: 'Calls', from: name('f'), to: name('g') }])), /"f" is used but not defined/);
  assert.match(
    mustFail(factsOfFile(typescript, path('/a.ts'), hash, [{ kind: 'Defines', symbol: name('f') }, { kind: 'Member', symbol: name('f'), of: name('C') }])),
    /"C" is used but not defined/,
  );
  assert.match(mustFail(factsOfFile(typescript, path('/a.ts'), hash, [{ kind: 'Imports', target: { kind: 'Module', name: ' padded ' } }])), /cannot name a module/);
});

test('the readings of a run must be the files that were asked for, in order', () => {
  const asked = [path('/a.ts'), path('/b.ts')];
  const reading = { kind: 'NotText' } as const;
  assert.equal(must(readingsFor(asked, { version: '1', files: [{ path: path('/a.ts'), reading }, { path: path('/b.ts'), reading }] })).length, 2);
  assert.match(mustFail(readingsFor(asked, { version: '1', files: [{ path: path('/a.ts'), reading }] })), /2 files were asked for and 1 were reported/);
  assert.match(mustFail(readingsFor(asked, { version: '1', files: [{ path: path('/b.ts'), reading }, { path: path('/a.ts'), reading }] })), /file 0 of the report/);
});

test('a content is indexed once for each version of an indexer; a new content and a new version are not (D34)', () => {
  const database = tempDatabase();
  databases.push(database);
  const memory = openMemory(database.open(), limits(8, 6, 100));
  const a = path('/src/a.ts');
  const first = contentHash('first');
  const second = contentHash('second');
  assert.equal(memory.indexed(typescript, a, first), false);

  const added = must(memory.assertIndexed(must(factsOfFile(typescript, a, first, [{ kind: 'Defines', symbol: name('f') }])), caller(1, 100)));
  assert.deepEqual(
    added.results.map((result) => result.kind),
    ['Added', 'Added', 'Added'],
  );
  assert.equal(memory.indexed(typescript, a, first), true);
  assert.equal(memory.indexed(typescript, a, second), false);
  assert.equal(memory.indexed(typescript, path('/src/b.ts'), first), false);
  assert.equal(memory.indexed({ ...typescript, version: python.version }, a, first), false);
  assert.equal(memory.indexed(python, a, first), false);

  // The same content again adds nothing.
  const again = must(memory.assertIndexed(must(factsOfFile(typescript, a, first, [{ kind: 'Defines', symbol: name('f') }])), caller(2, 200)));
  assert.deepEqual(
    again.results.map((result) => result.kind),
    ['AlreadyKnown', 'AlreadyKnown', 'AlreadyKnown'],
  );

  // A new content has its own facts; the old content keeps its own.
  must(memory.assertIndexed(must(factsOfFile(typescript, a, second, [{ kind: 'Defines', symbol: name('g') }])), caller(3, 300)));
  assert.equal(memory.indexed(typescript, a, first), true);
  assert.equal(memory.indexed(typescript, a, second), true);
});

test('what an agent asserts by hand does not make a file indexed', () => {
  const database = tempDatabase();
  databases.push(database);
  const memory = openMemory(database.open(), limits(8, 6, 100));
  must(memory.assert({ facts: [{ ...draft(file('/src/a.ts'), 'indexed_by', concept('typescript indexer 2+ts6.0.3')) }] }, caller(1, 100)));
  assert.equal(memory.indexed(typescript, path('/src/a.ts'), contentHash('first')), false);
  assert.equal(alreadyIndexed(arrayFactIndex([]), typescript, path('/src/a.ts'), contentHash('first')), false);
});

test('facts.index takes absolute paths or a glob under a base', () => {
  assert.deepEqual(must(parseJson(indexInputCodec, '{"indexer":"TypeScript","files":{"kind":"Paths","paths":["/src/a.ts"]}}')), {
    indexer: 'TypeScript',
    files: { kind: 'Paths', paths: ['/src/a.ts'] },
  });
  assert.deepEqual(must(parseJson(indexInputCodec, '{"indexer":"Python","files":{"kind":"Glob","base":"/src","pattern":"**/*.py"}}')), {
    indexer: 'Python',
    files: { kind: 'Glob', base: '/src', pattern: '**/*.py' },
  });
  mustFail(parseJson(indexInputCodec, '{"indexer":"Ruby","files":{"kind":"Paths","paths":["/src/a.rb"]}}'));
  mustFail(parseJson(indexInputCodec, '{"indexer":"TypeScript","files":{"kind":"Paths","paths":[]}}'));
  mustFail(parseJson(indexInputCodec, '{"indexer":"TypeScript","files":{"kind":"Paths","paths":["src/a.ts"]}}'));
});

test('the TypeScript indexer keeps the imports of a declaration that is not a symbol: an ambient module, a name too long (22.7)', () => {
  // The program as the sandbox runs it, here on the compiler Node has, which is the pinned one.
  const ts: unknown = createRequire(import.meta.url)('typescript');
  const context: { ts: unknown; __fwaIndex?: (path: string, text: string) => unknown } = { ts };
  assert.equal(runInNewContext(TYPESCRIPT_INDEXER_PROGRAM, context), typescript.version);
  const index = context.__fwaIndex;
  assert.ok(index !== undefined);
  const long = 'x'.repeat(300);
  const source = [
    "declare module 'augmented' {",
    "  import { Base } from 'base-types';",
    "  export * from './re-exported';",
    '  export interface Extra extends Base {}',
    '}',
    `interface ${long} { field: typeof import('type-only') }`,
    `export const ${long}2 = require('by-require');`,
    'namespace Space {',
    "  import thing = require('inside-namespace');",
    '  export const used = thing;',
    '}',
  ].join('\n');
  const output = must(parseJson(indexerOutputCodec, JSON.stringify(index('/src/a.d.ts', source))));
  assert.ok(output.kind === 'Parsed');
  const imported = output.items.flatMap((item) => (item.kind === 'Imports' ? [item.target.kind === 'Module' ? item.target.name : item.target.path] : []));
  assert.deepEqual(imported.sort(), ['./re-exported', 'base-types', 'by-require', 'inside-namespace']);
  assert.ok(output.items.some((item) => item.kind === 'Uses' && item.from === 'Space'), 'the namespace uses what it imports');
});
