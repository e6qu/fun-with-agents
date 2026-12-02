// The code indexers end to end (22.7, F9): the model asks for files to be
// indexed, the indexer runs in the sandbox, and the facts it derived answer
// questions about the code.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Count, EffectId, Millis, WorkspacePath } from '@fwa/core';
import type { ExecRequest, Result } from '@fwa/core';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { mainState, open, settled, tempDirectory, toolResults } from './support.ts';
import type { Opened } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);
const file = (path: string) => ({ kind: 'File', path });
const write = (id: string, path: string, content: string) => call(id, 'write_file', { path, content });
const parsed = (result: string | undefined) => {
  assert.ok(result !== undefined && result.startsWith('Ok: '), result);
  return JSON.parse(result.slice('Ok: '.length));
};

const MATH = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function double(n: number): number {\n  return add(n, n);\n}\n';
const APP = "import { double } from './math.ts';\n\nexport function run(): number {\n  return double(21);\n}\n";
const APP_TEST = "import { run } from './app.ts';\n\nrun();\n";

test('the agent indexes a TypeScript project, answers a dependency question from the facts, and a file is read again only when it has changed', async () => {
  const directory = tempDirectory('indexing');
  const everything = { indexer: 'TypeScript', files: { kind: 'Glob', base: '/workspace', pattern: '**/*' } };
  const script = scriptedProvider('anthropic', [
    reply(
      call('d1', 'make_dir', { path: '/workspace/src' }),
      write('w1', '/workspace/src/math.ts', MATH),
      write('w2', '/workspace/src/app.ts', APP),
      write('w3', '/workspace/src/app.test.ts', APP_TEST),
      write('w4', '/workspace/src/broken.ts', 'export function (\n'),
      write('w5', '/workspace/src/notes.md', '# Notes\n'),
    ),
    reply(call('i1', 'facts_index', everything)),
    reply(
      // What depends on math.ts: the files that import it, and the files that import those.
      call('q1', 'facts_query', { patterns: [{ subject: '?file', predicate: 'imports', object: file('/workspace/src/math.ts') }], include: 'Current' }),
      call('q2', 'facts_query', {
        patterns: [
          { subject: '?user', predicate: 'imports', object: '?file' },
          { subject: '?file', predicate: 'imports', object: file('/workspace/src/math.ts') },
        ],
        include: 'Current',
      }),
      call('q3', 'facts_query', { patterns: [{ subject: '?test', predicate: 'tests', object: '?file' }], include: 'Current' }),
      call('q4', 'facts_query', { patterns: [{ subject: '?caller', predicate: 'calls', object: '?callee' }], include: 'Current' }),
      call('i2', 'facts_index', everything),
    ),
    reply(
      call('e1', 'edit_file', { path: '/workspace/src/math.ts', old_text: 'return add(n, n);', new_text: 'return n * 2;' }),
      call('i3', 'facts_index', {
        indexer: 'TypeScript',
        files: { kind: 'Paths', paths: ['/workspace/src/math.ts', '/workspace/src/app.ts', '/workspace/src/notes.md', '/workspace/src/gone.ts', '/workspace/src', '/elsewhere/secret.ts'] },
      }),
      call('q5', 'facts_query', { patterns: [{ subject: file('/workspace/src/math.ts'), predicate: 'defines', object: '?symbol' }], include: 'Current' }),
      call('q6', 'facts_query', { patterns: [{ subject: '?caller', predicate: 'calls', object: '?callee' }], include: 'Current' }),
    ),
    reply(say('app.ts depends on math.ts, and app.test.ts through it.')),
  ]);
  const opened = await open(directory, config, script.provider);
  try {
    opened.session.send('What depends on src/math.ts?', 'Next');
    await settled(opened);

    // Three files are read. The file that is not a program is a failure of its own, as data; the file that is not source is not selected by the pattern.
    const first = parsed(toolResults(script.requests[2]!.items)[6]);
    assert.deepEqual(
      { ...first, failures: first.failures.map((failure: { path: string; failure: { kind: string } }) => `${failure.path}: ${failure.failure.kind}`) },
      { indexer: 'typescript', version: '2+ts6.0.3', indexed: 3, unchanged: 0, factsAdded: 14, failures: ['/workspace/src/broken.ts: SyntaxError'] },
    );
    assert.match(first.failures[0].failure.detail, /^line 1: /);

    const results = toolResults(script.requests[3]!.items).slice(-5);
    const bound = (result: string | undefined, variable: number): string[] => parsed(result).rows.map((row: { bindings: { node: { path?: string; name?: string } }[] }) => row.bindings[variable]!.node.path ?? row.bindings[variable]!.node.name);
    assert.deepEqual(bound(results[0], 0), ['/workspace/src/app.ts']);
    assert.deepEqual(bound(results[1], 0), ['/workspace/src/app.test.ts']);
    assert.deepEqual(bound(results[2], 0), ['/workspace/src/app.test.ts']);
    assert.deepEqual(bound(results[2], 1), ['/workspace/src/app.ts']);
    assert.deepEqual([bound(results[3], 0), bound(results[3], 1)], [['double'], ['add']]);
    // Every fact says where it came from: the indexer, its version, and the content it read (D34).
    const importFact = parsed(results[0]).rows[0].facts[0];
    assert.deepEqual(importFact.origin, { kind: 'derived_by_indexer', indexer: 'typescript', version: '2+ts6.0.3' });
    assert.equal(importFact.validity.kind, 'AtContent');
    const oldContent: string = parsed(results[3]).rows[0].facts[0].validity.hash;
    // Nothing has changed, so nothing is read and nothing is added.
    const second = parsed(results[4]);
    assert.deepEqual([second.indexed, second.unchanged, second.factsAdded, second.failures.length], [0, 3, 0, 1]);

    const after = toolResults(script.requests[4]!.items).slice(-4);
    assert.match(after[0]!, /^Ok: /);
    // The changed file is read again; the other is not. What cannot be indexed is said, file by file.
    const third = parsed(after[1]);
    assert.deepEqual([third.indexed, third.unchanged], [1, 1]);
    assert.equal(third.factsAdded, 4, 'the marker, the directory and two definitions of the new content');
    assert.deepEqual(
      third.failures.map((failure: { path: string; failure: { kind: string } }) => `${failure.path}: ${failure.failure.kind}`),
      // A path outside the role's rules is, for the tool as for a program, not there (O1).
      ['/workspace/src/notes.md: NotForIndexer', '/workspace/src/gone.ts: NotReadable', '/workspace/src: NotForIndexer', '/elsewhere/secret.ts: NotReadable'],
    );
    // The facts of the old content stay, attached to the old content; the new content has its own.
    const defined = parsed(after[2]).rows.map((row: { bindings: { node: { name: string; contentHash: string } }[]; facts: { validity: { hash: string } }[] }) => ({
      name: row.bindings[0]!.node.name,
      hash: row.bindings[0]!.node.contentHash,
      validAt: row.facts[0]!.validity.hash,
    }));
    assert.deepEqual(defined.map((symbol: { name: string }) => symbol.name).sort(), ['add', 'add', 'double', 'double']);
    const hashes = [...new Set(defined.map((symbol: { hash: string }) => symbol.hash))];
    assert.equal(hashes.length, 2);
    assert.ok(hashes.includes(oldContent));
    for (const symbol of defined) assert.equal(symbol.hash, symbol.validAt);
    // The call from double to add was true of the old content only, and is still recorded for it.
    const calls = parsed(after[3]).rows;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].facts[0].validity.hash, oldContent);
  } finally {
    await opened.workspace.terminate();
  }
});

test('a program in code mode indexes a Python project and reads the facts in the same run', async () => {
  const directory = tempDirectory('indexing-code');
  const program = [
    'const out = await tools.facts_index({ indexer: "Python", files: { kind: "Glob", base: "/workspace/pkg", pattern: "*.py" } });',
    'const tests = await tools.facts_query({ patterns: [{ subject: "?test", predicate: "tests", object: "?file" }], include: "Current" });',
    'const calls = await tools.facts_query({ patterns: [{ subject: "?caller", predicate: "calls", object: "?callee" }], include: "Current" });',
    'const again = await tools.facts_index({ indexer: "Python", files: { kind: "Paths", paths: ["/workspace/pkg/geometry.py"] } });',
    'return {',
    '  version: out.version, indexed: out.indexed, failures: out.failures.map((f) => f.path + ": " + f.failure.kind),',
    '  tests: tests.rows.map((row) => row.bindings.map((b) => b.node.path).join(" tests ")),',
    '  calls: calls.rows.map((row) => row.bindings.map((b) => b.node.name).join(" calls ")),',
    '  again: [again.indexed, again.unchanged, again.factsAdded],',
    '};',
  ].join('\n');
  const script = scriptedProvider('anthropic', [
    reply(
      call('d1', 'make_dir', { path: '/workspace/pkg' }),
      write('w1', '/workspace/pkg/geometry.py', 'import math\n\n\ndef area(r):\n    return math.pi * square(r)\n\n\ndef square(x):\n    return x * x\n'),
      write('w2', '/workspace/pkg/test_geometry.py', 'from .geometry import area\n\n\ndef test_area():\n    assert area(1) > 3\n'),
      write('w3', '/workspace/pkg/broken.py', 'def broken(:\n    pass\n'),
    ),
    reply(call('c1', 'run_code', { code: program })),
    reply(say('Indexed.')),
  ]);
  const opened = await open(directory, config, script.provider);
  try {
    opened.session.send('Index the package.', 'Next');
    await settled(opened);
    const result = toolResults(script.requests[2]!.items)[4];
    assert.ok(result !== undefined && result.startsWith('Ok: returned: '), result);
    assert.deepEqual(JSON.parse(result.slice('Ok: returned: '.length)), {
      version: '2+py3.14.2',
      indexed: 2,
      failures: ['/workspace/pkg/broken.py: SyntaxError'],
      tests: ['/workspace/pkg/test_geometry.py tests /workspace/pkg/geometry.py'],
      calls: ['area calls square'],
      again: [0, 1, 0],
    });
  } finally {
    await opened.workspace.terminate();
  }
});

test('an indexer that runs into an executor limit is a typed failure and leaves no facts (S7)', async () => {
  const directory = tempDirectory('indexing-limit');
  const small = JSON.parse(config);
  // The compiler alone does not fit in this.
  small.processLimits.memoryBytes = 16 * 1024 * 1024;
  const script = scriptedProvider('anthropic', [
    reply(write('w1', '/workspace/a.ts', 'export const a = 1;\n')),
    reply(
      call('i1', 'facts_index', { indexer: 'TypeScript', files: { kind: 'Paths', paths: ['/workspace/a.ts'] } }),
      call('q1', 'facts_query', { patterns: [{ subject: file('/workspace/a.ts'), predicate: 'indexed_by', object: '?indexer' }], include: 'All' }),
      call('i2', 'facts_index', { indexer: 'TypeScript', files: { kind: 'Glob', base: '/elsewhere', pattern: '**/*.ts' } }),
      call('i3', 'facts_index', { indexer: 'TypeScript', files: { kind: 'Paths', paths: ['a.ts'] } }),
    ),
    reply(say('It did not fit.')),
  ]);
  const opened = await open(directory, JSON.stringify(small), script.provider);
  try {
    opened.session.send('Index a.ts.', 'Next');
    await settled(opened);
    const results = toolResults(script.requests[2]!.items).slice(-4);
    assert.equal(results[0], 'Error: {"kind":"LimitExceeded","limit":"Memory"}');
    assert.deepEqual(parsed(results[1]), { kind: 'Complete', rows: [] });
    // A directory outside the role's rules is not there for it (O1).
    assert.equal(results[2], 'Error: {"kind":"WorkspaceFailed","error":{"kind":"NotFound","path":"/elsewhere"}}');
    assert.match(results[3]!, /^Error: .*paths/, 'a path that is not absolute does not parse');
  } finally {
    await opened.workspace.terminate();
  }
});

function must<T>(result: Result<T, unknown>): T {
  if (!result.ok) throw new Error('a test value did not parse');
  return result.value;
}

/** Runs a program of no consequence in the session's realm, with no deadline: it ends after every program started before it. */
async function afterRunningPrograms(opened: Opened): Promise<void> {
  const count = (value: number) => must(Count.parse(value));
  const request: ExecRequest = {
    execution: must(EffectId.parse('test-after-running-programs')),
    layer: mainState(opened).layer,
    cwd: must(WorkspacePath.parse('/workspace')),
    program: { kind: 'JavaScript', code: 'return 1;' },
    limits: { wallMs: count(60_000), memoryBytes: count(64 * 1024 * 1024), outputBytes: count(1024), hostCalls: count(0) },
    seed: { time: must(Millis.parse(0)), random: 0 },
    access: { readable: [must(WorkspacePath.parse('/workspace'))], writable: [], protected: [] },
  };
  const ran = await opened.workspace.exec(request, () => undefined);
  assert.equal(ran.end.kind, 'Exited', 'the program after the indexer ran');
}

test('an indexer still running when its call is given up on records nothing afterwards (K4)', async () => {
  const directory = tempDirectory('indexing-deadline');
  const hurried = JSON.parse(config);
  // Less than the compiler takes to load in the sandbox.
  hurried.deadlines.runTool = 150;
  // A tool call's deadline must outlast a plugin call, a type check and their kill (D21): make those shorter still.
  hurried.extensions.plugins.wallMs = 10;
  hurried.typecheck.wallMs = 10;
  hurried.processKillGraceMs = 100;
  const marker = call('q1', 'facts_query', { patterns: [{ subject: file('/workspace/a.ts'), predicate: 'indexed_by', object: '?indexer' }], include: 'All' });
  const script = scriptedProvider('anthropic', [
    reply(write('w1', '/workspace/a.ts', 'export const a = 1;\n')),
    reply(call('i1', 'facts_index', { indexer: 'TypeScript', files: { kind: 'Paths', paths: ['/workspace/a.ts'] } })),
    reply(say('It took too long.')),
    reply(marker),
    reply(say('Nothing was recorded.')),
  ]);
  const opened = await open(directory, JSON.stringify(hurried), script.provider);
  try {
    opened.session.send('Index a.ts.', 'Next');
    await settled(opened);
    assert.match(toolResults(script.requests[2]!.items).at(-1)!, /^Error: outcome unknown/);
    // The run in the sandbox ends a little later. Programs run one at a time, so one started now ends after it.
    await afterRunningPrograms(opened);
    opened.session.send('Was anything recorded?', 'Next');
    await settled(opened);
    assert.deepEqual(parsed(toolResults(script.requests[4]!.items).at(-1)), { kind: 'Complete', rows: [] });
  } finally {
    await opened.workspace.terminate();
  }
});
