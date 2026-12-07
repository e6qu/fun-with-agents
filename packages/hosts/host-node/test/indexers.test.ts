// The code indexers through the real realm (22.7, D35): a small TypeScript
// project and a small Python project are written into a workspace, indexed by
// the fixed programs inside the sandbox, and the facts are compared exactly.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, ToolName, ToolSource, WorkspacePath, jsonPayload, none, some, textPayload } from '@fwa/core';
import type { ExecRequest, IndexedLanguage, LayerId, ProcessLimits, ToolDescriptor } from '@fwa/core';
import { generatePrelude } from '@fwa/codemode';
import { parseJson } from '@fwa/codec';
import { factsOfFile, indexReportCodec, indexerFor, indexerOutputCodec } from '@fwa/facts/pure';
import type { GraphNode, IndexReport } from '@fwa/facts/pure';
import { NodeWorkspace } from '../src/index.ts';
import { host, tempDirectory, workspaceOptions } from './support.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}
const path = (text: string) => must(WorkspacePath.parse(text));
const count = (n: number) => must(Count.parse(n));

const lookup: ToolDescriptor = {
  name: must(ToolName.parse('lookup')),
  source: must(ToolSource.parse('builtin')),
  description: 'Look something up',
  input: { kind: 'Fields', fields: [{ name: 'q', shape: { kind: 'String' }, presence: 'Required', description: '' }] },
  output: { kind: 'Unknown' },
  access: 'ReadOnly',
  polling: { kind: 'NotPolling' },
  loading: 'Upfront',
};

const directory = tempDirectory('indexers');
// A long grace before the hard kill: loading the TypeScript compiler into the engine is one step
// that cannot be interrupted, and the test below needs the indexer's own time limit to end the run,
// not the kill, however slow the machine is.
const opened = await NodeWorkspace.open(workspaceOptions(directory, generatePrelude([lookup]), { hardKillGraceMs: 120_000 }));
const { workspace, root } = opened;
after(() => workspace.terminate());

async function write(layer: LayerId, file: string, text: string): Promise<void> {
  const ancestors: WorkspacePath[] = [];
  for (let at = WorkspacePath.parent(path(file)); at !== WorkspacePath.root; at = WorkspacePath.parent(at)) ancestors.unshift(at);
  for (const ancestor of ancestors) {
    const made = await workspace.fs({ kind: 'MakeDirectory', layer, path: ancestor });
    assert.ok(made.kind === 'DirectoryMade' || (made.kind === 'FsFailed' && made.error.kind === 'AlreadyExists'), JSON.stringify(made));
  }
  const written = await workspace.fs({ kind: 'Write', layer, path: path(file), content: textPayload(text), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
  assert.equal(written.kind, 'Written');
}

let runs = 0;
const ROOMY: ProcessLimits = { wallMs: count(60_000), memoryBytes: count(256 * 1024 * 1024), outputBytes: count(64 * 1024), hostCalls: count(10) };
function request(language: IndexedLanguage, files: readonly string[], limits: ProcessLimits = ROOMY, readable: readonly string[] = ['/']): ExecRequest {
  return {
    execution: must(EffectId.parse(`main#${++runs}:index`)),
    layer: root,
    cwd: path('/workspace'),
    program: { kind: 'Index', language, files: files.map(path), within: none },
    access: { readable: readable.map(path), writable: [], protected: [] },
    limits,
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 1 },
  };
}

async function report(req: ExecRequest): Promise<IndexReport> {
  const result = await workspace.exec(req, () => assert.fail('an indexer makes no tool calls'));
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.equal(result.value.kind, 'Some');
  return must(parseJson(indexReportCodec, result.value.kind === 'Some' ? result.value.value : ''));
}

function show(node: GraphNode): string {
  switch (node.kind) {
    case 'File':
      return node.path;
    case 'Symbol':
      return `<${node.name}>`;
    case 'Concept':
      return `"${node.label}"`;
    default:
      return node.kind;
  }
}

/** The facts of every file that was read, as lines; and what became of the others. */
function facts(language: IndexedLanguage, found: IndexReport): { readonly lines: readonly string[]; readonly others: readonly string[] } {
  const lines: string[] = [];
  const others: string[] = [];
  for (const file of found.files) {
    if (file.reading.kind !== 'Read') {
      others.push(`${file.path}: ${file.reading.kind}`);
      continue;
    }
    const output = must(parseJson(indexerOutputCodec, file.reading.output));
    if (output.kind !== 'Parsed') {
      others.push(`${file.path}: ${output.kind}: ${output.detail}`);
      continue;
    }
    const indexed = must(factsOfFile(indexerFor(language), file.path, file.reading.hash, output.items));
    assert.equal(indexed.contentHash, file.reading.hash);
    for (const triple of indexed.triples) lines.push(`${show(triple.subject)} ${triple.predicate} ${show(triple.object)}`);
  }
  return { lines, others };
}

test('the TypeScript indexer says what a small project defines, imports, calls, references and tests', async () => {
  await write(
    root,
    '/workspace/ts/src/math.ts',
    [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      'export function double(x: number): number {',
      '  return add(x, x);',
      '}',
      'export const LIMIT = 10;',
      'export type Pair = [number, number];',
      'export const sum = (pair: Pair): number => add(pair[0], pair[1]) + LIMIT;',
    ].join('\n'),
  );
  await write(
    root,
    '/workspace/ts/src/shape.ts',
    [
      "import { add, LIMIT } from './math.ts';",
      "import * as fs from 'node:fs';",
      "export { double } from './math.ts';",
      'export interface Shape {',
      '  area(): number;',
      '}',
      'export class Square implements Shape {',
      '  side: number;',
      '  constructor(side: number) {',
      '    this.side = side;',
      '  }',
      '  area(): number {',
      '    return this.scale(add(this.side, 0));',
      '  }',
      '  scale(n: number): number {',
      '    return n * n > LIMIT ? LIMIT : n * n;',
      '  }',
      '  static unit(): Square {',
      '    return new Square(1);',
      '  }',
      '}',
      'export function describe(shape: Shape): string {',
      '  // A local named like an import is the local: nothing is said about it.',
      '  const add = 1;',
      '  return String(shape.area() + add) + fs.readFileSync.name + Square.unit().area();',
      '}',
      'export async function lazy(): Promise<unknown> {',
      "  return import('../lib/extra.js');",
      '}',
    ].join('\n'),
  );
  await write(root, '/workspace/ts/src/shape.test.ts', ["import { test } from 'node:test';", "import { Square } from './shape.ts';", "test('unit', () => {", '  Square.unit();', '});'].join('\n'));
  await write(root, '/workspace/ts/src/broken.ts', 'export function (');
  await write(root, '/workspace/ts/src/empty.js', '');

  const found = await report(
    request('TypeScript', [
      '/workspace/ts/src/math.ts',
      '/workspace/ts/src/shape.ts',
      '/workspace/ts/src/shape.test.ts',
      '/workspace/ts/src/broken.ts',
      '/workspace/ts/src/empty.js',
      '/workspace/ts/src/missing.ts',
      '/workspace/ts/src',
    ]),
  );
  assert.equal(found.version, indexerFor('TypeScript').version);
  const { lines, others } = facts('TypeScript', found);
  const indexer = `"typescript indexer ${indexerFor('TypeScript').version}"`;
  assert.deepEqual(lines, [
    `/workspace/ts/src/math.ts indexed_by ${indexer}`,
    '/workspace/ts/src/math.ts part_of /workspace/ts/src',
    '/workspace/ts/src/math.ts defines <add>',
    '/workspace/ts/src/math.ts defines <double>',
    '/workspace/ts/src/math.ts defines <LIMIT>',
    '/workspace/ts/src/math.ts defines <Pair>',
    '/workspace/ts/src/math.ts defines <sum>',
    '<double> calls <add>',
    '<sum> references <Pair>',
    '<sum> calls <add>',
    '<sum> references <LIMIT>',

    `/workspace/ts/src/shape.ts indexed_by ${indexer}`,
    '/workspace/ts/src/shape.ts part_of /workspace/ts/src',
    '/workspace/ts/src/shape.ts imports /workspace/ts/src/math.ts',
    '/workspace/ts/src/shape.ts imports "node:fs"',
    '/workspace/ts/src/shape.ts defines <Shape>',
    '/workspace/ts/src/shape.ts defines <Square>',
    '/workspace/ts/src/shape.ts defines <Square.side>',
    '<Square.side> part_of <Square>',
    '/workspace/ts/src/shape.ts defines <Square.constructor>',
    '<Square.constructor> part_of <Square>',
    '/workspace/ts/src/shape.ts defines <Square.area>',
    '<Square.area> part_of <Square>',
    '/workspace/ts/src/shape.ts defines <Square.scale>',
    '<Square.scale> part_of <Square>',
    '/workspace/ts/src/shape.ts defines <Square.unit>',
    '<Square.unit> part_of <Square>',
    '/workspace/ts/src/shape.ts defines <describe>',
    '/workspace/ts/src/shape.ts defines <lazy>',
    '<Square> references <Shape>',
    '<Square.area> calls <Square.scale>',
    '<Square.area> references /workspace/ts/src/math.ts',
    '<Square.scale> references /workspace/ts/src/math.ts',
    '<Square.unit> references <Square>',
    '<Square.unit> calls <Square>',
    '<describe> references <Shape>',
    '<describe> references "node:fs"',
    '<describe> calls <Square.unit>',
    '/workspace/ts/src/shape.ts imports /workspace/ts/lib/extra.js',
    '<lazy> references /workspace/ts/lib/extra.js',

    `/workspace/ts/src/shape.test.ts indexed_by ${indexer}`,
    '/workspace/ts/src/shape.test.ts part_of /workspace/ts/src',
    '/workspace/ts/src/shape.test.ts imports "node:test"',
    '/workspace/ts/src/shape.test.ts imports /workspace/ts/src/shape.ts',
    '/workspace/ts/src/shape.test.ts tests /workspace/ts/src/shape.ts',

    `/workspace/ts/src/empty.js indexed_by ${indexer}`,
    '/workspace/ts/src/empty.js part_of /workspace/ts/src',
  ]);
  assert.deepEqual(others, [
    "/workspace/ts/src/broken.ts: Unparsable: line 1: Identifier expected.",
    '/workspace/ts/src/missing.ts: NotReadable',
    '/workspace/ts/src: NotAFile',
  ]);
});

test('the Python indexer says what a small project defines, imports, calls, references and tests', async () => {
  await write(
    root,
    '/workspace/py/pkg/geometry.py',
    [
      'import math',
      'from . import units',
      'from .helpers import clamp as limit',
      'from ..shared.config import SCALE',
      '',
      'LIMIT = 10',
      '',
      'def area(side):',
      '    return limit(side * side, LIMIT) * SCALE',
      '',
      'class Square:',
      '    sides = 4',
      '',
      '    def __init__(self, side):',
      '        self.side = side',
      '',
      '    def area(self):',
      '        return area(self.side) + self.perimeter() + math.floor(units.METRE)',
      '',
      '    def perimeter(self):',
      '        import os.path',
      '        math = 0  # a local named like an import is the local',
      '        return Square.sides * self.side + math',
      '',
      'def build():',
      '    return Square(1)',
    ].join('\n'),
  );
  await write(root, '/workspace/py/pkg/test_geometry.py', ['from .geometry import Square', 'import unittest', '', 'def test_area():', '    assert Square(1).area() > 0'].join('\n'));
  await write(root, '/workspace/py/pkg/broken.py', 'def (:\n');

  const found = await report(request('Python', ['/workspace/py/pkg/geometry.py', '/workspace/py/pkg/missing.py', '/workspace/py/pkg/test_geometry.py', '/workspace/py/pkg/broken.py']));
  assert.equal(found.version, indexerFor('Python').version);
  const { lines, others } = facts('Python', found);
  const indexer = `"python indexer ${indexerFor('Python').version}"`;
  assert.deepEqual(lines, [
    `/workspace/py/pkg/geometry.py indexed_by ${indexer}`,
    '/workspace/py/pkg/geometry.py part_of /workspace/py/pkg',
    '/workspace/py/pkg/geometry.py imports "math"',
    '/workspace/py/pkg/geometry.py imports /workspace/py/pkg/units.py',
    '/workspace/py/pkg/geometry.py imports /workspace/py/pkg/helpers.py',
    '/workspace/py/pkg/geometry.py imports /workspace/py/shared/config.py',
    '/workspace/py/pkg/geometry.py defines <LIMIT>',
    '/workspace/py/pkg/geometry.py defines <area>',
    '/workspace/py/pkg/geometry.py defines <Square>',
    '/workspace/py/pkg/geometry.py defines <Square.sides>',
    '<Square.sides> part_of <Square>',
    '/workspace/py/pkg/geometry.py defines <Square.__init__>',
    '<Square.__init__> part_of <Square>',
    '/workspace/py/pkg/geometry.py defines <Square.area>',
    '<Square.area> part_of <Square>',
    '/workspace/py/pkg/geometry.py defines <Square.perimeter>',
    '<Square.perimeter> part_of <Square>',
    '/workspace/py/pkg/geometry.py defines <build>',
    '<area> references /workspace/py/pkg/helpers.py',
    '<area> references <LIMIT>',
    '<area> references /workspace/py/shared/config.py',
    '<Square.area> calls <area>',
    '<Square.area> calls <Square.perimeter>',
    '<Square.area> references "math"',
    '<Square.area> references /workspace/py/pkg/units.py',
    '/workspace/py/pkg/geometry.py imports "os.path"',
    '<Square.perimeter> references "os.path"',
    '<Square.perimeter> references <Square>',
    '<build> calls <Square>',

    `/workspace/py/pkg/test_geometry.py indexed_by ${indexer}`,
    '/workspace/py/pkg/test_geometry.py part_of /workspace/py/pkg',
    '/workspace/py/pkg/test_geometry.py imports /workspace/py/pkg/geometry.py',
    '/workspace/py/pkg/test_geometry.py tests /workspace/py/pkg/geometry.py',
    '/workspace/py/pkg/test_geometry.py imports "unittest"',
    '/workspace/py/pkg/test_geometry.py defines <test_area>',
    '<test_area> references /workspace/py/pkg/geometry.py',
  ]);
  assert.deepEqual(others, ['/workspace/py/pkg/missing.py: NotReadable', '/workspace/py/pkg/broken.py: Unparsable: line 1: invalid syntax']);
});

test('an indexer reads only what its caller may read (O1)', async () => {
  await write(root, '/workspace/secret/key.ts', 'export const key = 1;');
  await write(root, '/workspace/open/a.ts', 'export const a = 1;');
  for (const language of ['TypeScript', 'Python'] as const) {
    const found = await report(request(language, ['/workspace/secret/key.ts', '/workspace/open/a.ts'], ROOMY, ['/workspace/open']));
    assert.deepEqual(
      found.files.map((file) => `${file.path}: ${file.reading.kind}`),
      ['/workspace/secret/key.ts: NotReadable', '/workspace/open/a.ts: Read'],
    );
  }
});

test('an indexer that runs out of time or memory ends with the limit, and returns nothing (S7)', async () => {
  const files = ['/workspace/open/a.ts'];
  const starved = await workspace.exec(request('TypeScript', files, { ...ROOMY, memoryBytes: count(16 * 1024 * 1024) }), () => undefined);
  assert.deepEqual(starved.end, { kind: 'LimitExceeded', limit: 'Memory' });
  assert.deepEqual(starved.value, none);
  const hurried = await workspace.exec(request('TypeScript', files, { ...ROOMY, wallMs: count(1) }), () => undefined);
  assert.deepEqual(hurried.end, { kind: 'LimitExceeded', limit: 'Time' });
  assert.deepEqual(hurried.value, none);
  const python = await workspace.exec(request('Python', files, { ...ROOMY, memoryBytes: count(16 * 1024 * 1024) }), () => undefined);
  assert.deepEqual(python.end, { kind: 'LimitExceeded', limit: 'Memory' });
  assert.deepEqual(python.value, none);
});

test('a program that asks for an index gets it while it waits; one that did not ask waits its turn (22.7)', async () => {
  const waiting = must(EffectId.parse('main#900:exec'));
  const order: string[] = [];
  let inside: Promise<unknown> = Promise.resolve();
  const program = workspace
    .exec(
      {
        execution: waiting,
        layer: root,
        cwd: path('/workspace'),
        program: { kind: 'JavaScript', code: 'return await tools.lookup({ q: "x" });' },
        access: { readable: [path('/')], writable: [], protected: [] },
        limits: ROOMY,
        seed: { time: must(Millis.parse(1_700_000_000_000)), random: 1 },
      },
      (call) => {
        // The program is now waiting for this call. An index asked for from inside it must not wait for the program.
        const nested = request('TypeScript', ['/workspace/open/a.ts']);
        inside = workspace.exec({ ...nested, program: { kind: 'Index', language: 'TypeScript', files: [path('/workspace/open/a.ts')], within: some(waiting) } }, () => undefined).then((result) => {
          order.push('index inside');
          assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
          workspace.hostReturn(waiting, call.index, 0, { kind: 'Returned', content: jsonPayload('"done"') });
        });
      },
    )
    .then((result) => {
      order.push('program');
      return result;
    });
  const behind = workspace.exec(request('TypeScript', ['/workspace/open/a.ts']), () => undefined).then(() => order.push('index behind'));
  const result = await program;
  await inside;
  await behind;
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.deepEqual(order, ['index inside', 'program', 'index behind']);
});

// Only the Node realm reads its input while a program runs synchronously; Deno's cannot be read without waiting (7.1).
test('7.1: an agent\'s kill stops a running indexer promptly, reported as killed; the realm indexes again', { timeout: 180_000, skip: host.name === 'node' ? false : 'the Deno realm reads no kill while a program runs' }, async () => {
  const sources = {
    TypeScript: ['/workspace/kill/many.ts', Array.from({ length: 200 }, (_, i) => `export function f${i}(x: number): number { return f${(i + 1) % 200}(x) + ${i}; }`).join('\n')],
    Python: ['/workspace/kill/many.py', Array.from({ length: 200 }, (_, i) => `def f${i}(x):\n    return f${(i + 1) % 200}(x) + ${i}\n`).join('\n')],
  } as const;
  for (const language of ['TypeScript', 'Python'] as const) {
    const [file, text] = sources[language];
    await write(root, file, text);
    // How long one file takes here, loading the indexer included: the long run below is surely indexing once that has passed.
    const started = Date.now();
    await report(request(language, [file]));
    const oneFileMs = Date.now() - started;
    const long = request(language, Array.from({ length: 20_000 }, () => file), { ...ROOMY, wallMs: count(120_000) });
    const running = workspace.exec(long, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, oneFileMs + 1_000));
    const killedAt = Date.now();
    workspace.kill(long.execution, 'Ask');
    const result = await running;
    const took = Date.now() - killedAt;
    assert.deepEqual(result.end, { kind: 'Killed', detail: 'the run was stopped' }, `${language}: ${JSON.stringify(result.end)}`);
    assert.deepEqual(result.value, none);
    assert.ok(took < 5_000, `${language}: the kill took ${took} ms`);
    await report(request(language, [file]));
  }
});
