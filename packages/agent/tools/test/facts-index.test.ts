// `facts_index` against a sandbox that does not behave (19.2): whatever the
// indexer run says is parsed before anything is recorded, and a run that did
// not end well records nothing.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { CallId, EffectId, LayerId, RoleName, WorkspacePath, jsonPayload, none, some, utf8Decode, utf8Encode } from '@fwa/core';
import type { EntryInfo, FsReply, FsRequest, Sha256 } from '@fwa/core';
import { indexerFor, indexerOutputCodec, indexReportCodec, SymbolName } from '@fwa/facts/pure';
import type { FileReading, IndexerItem } from '@fwa/facts/pure';
import type { ProjectMemory } from '@fwa/facts';
import { factsIndexTool } from '../src/index.ts';
import type { CallContext, FactsPort, IndexHost, IndexerRun } from '../src/index.ts';
import { parameters } from '../../core/test/support.ts';
import { actor, contentHash, limits, millis, must, openMemory, pattern, n, v, file, seq, tempDatabase } from '../../facts/test/support.ts';
import type { TempDatabase } from '../../facts/test/support.ts';

const databases: TempDatabase[] = [];
after(() => {
  for (const database of databases) database.remove();
});

const path = (text: string): WorkspacePath => must(WorkspacePath.parse(text));
const typescript = indexerFor('TypeScript');
const A = path('/workspace/a.ts');
const B = path('/workspace/b.ts');

const call: CallContext = {
  agent: actor('main'),
  role: must(RoleName.parse('lead')),
  caller: { kind: 'Model', call: must(CallId.parse('c1')) },
  layer: must(LayerId.parse('L1')),
  at: millis(1_000),
  seq: seq(7),
  effect: must(EffectId.parse('main#7:tool-0')),
  fetch: () => {
    throw new Error('the indexing tool does not use the network');
  },
  egress: {
    request: () => {
      throw new Error('the indexing tool does not use the network');
    },
    handOut: () => {
      throw new Error('the indexing tool hands out no token');
    },
  },
  parameters: parameters(),
  signal: new AbortController().signal,
  recordEgress: () => undefined,
};

interface World {
  /** The content hash of each file that is there. */
  readonly files: ReadonlyMap<WorkspacePath, Sha256>;
  readonly run: (files: readonly WorkspacePath[]) => IndexerRun;
  readonly facts?: (memory: ProjectMemory) => FactsPort;
}

function world(options: World): { readonly host: IndexHost; readonly memory: ProjectMemory; readonly runs: (readonly WorkspacePath[])[] } {
  const database = tempDatabase();
  databases.push(database);
  const memory = openMemory(database.open(), limits(8, 6, 100));
  const runs: (readonly WorkspacePath[])[] = [];
  const info = (at: WorkspacePath, hash: Sha256): EntryInfo => ({ path: at, kind: 'File', size: 1, mode: 0o644, mtime: millis(0), content: { kind: 'FileContent', hash } });
  const fs = async (request: FsRequest): Promise<FsReply> => {
    if (request.kind !== 'Stat') throw new Error(`this test's workspace was not expected to be asked for ${request.kind}`);
    const hash = options.files.get(request.path);
    return hash === undefined ? { kind: 'FsFailed', error: { kind: 'NotFound', path: request.path } } : { kind: 'Statted', info: info(request.path, hash) };
  };
  const host: IndexHost = {
    facts: options.facts === undefined ? memory : options.facts(memory),
    sandbox: {
      access: () => ({ readable: [path('/workspace')], writable: [], protected: [] }),
      fs,
      index: async (_call, _language, files) => {
        runs.push(files);
        return options.run(files);
      },
    },
  };
  return { host, memory, runs };
}

const parsedOutput = (items: readonly IndexerItem[]): string => indexerOutputCodec.encode({ kind: 'Parsed', items });
const defines = (name: string): IndexerItem => ({ kind: 'Defines', symbol: must(SymbolName.parse(name)) });
const read = (content: string, output: string): FileReading => ({ kind: 'Read', hash: contentHash(content), output });
const ended = (value: string): IndexerRun => ({ kind: 'Ended', end: { kind: 'Exited', code: 0 }, value: some(value), stderr: new Uint8Array(0) });
const report = (version: string, files: readonly (readonly [WorkspacePath, FileReading])[]): string =>
  indexReportCodec.encode({ version, files: files.map(([at, reading]) => ({ path: at, reading })) });

async function index(host: IndexHost, paths: readonly WorkspacePath[]): Promise<string> {
  const outcome = await factsIndexTool.run(jsonPayload(JSON.stringify({ indexer: 'TypeScript', files: { kind: 'Paths', paths } })), host, call);
  const content = outcome.kind === 'Succeeded' ? outcome.content.bytes : outcome.kind === 'Failed' ? utf8Encode(outcome.message) : utf8Encode('');
  const decoded = utf8Decode(content);
  assert.ok(decoded.kind === 'Text');
  return `${outcome.kind}: ${decoded.text}`;
}

/** How many facts the memory holds about a file, whatever their state. */
function factsAbout(memory: ProjectMemory, at: WorkspacePath): number {
  const marked = must(memory.query({ patterns: [pattern(n(file(at)), 'indexed_by', v('i'))], include: 'All', cursor: none }));
  const defined = must(memory.query({ patterns: [pattern(n(file(at)), 'defines', v('s'))], include: 'All', cursor: none }));
  return marked.rows.length + defined.rows.length;
}

const both = new Map([
  [A, contentHash('a')],
  [B, contentHash('b')],
]);

test('each file of a report is taken by itself: good output becomes facts, anything else is that file\'s failure', async () => {
  const C = path('/workspace/c.ts');
  const D = path('/workspace/d.ts');
  const E = path('/workspace/e.ts');
  const { host, memory, runs } = world({
    files: new Map([...both, [C, contentHash('c')], [D, contentHash('d')], [E, contentHash('e')]]),
    run: () =>
      ended(
        report(typescript.version, [
          [A, read('a', parsedOutput([defines('f')]))],
          [B, read('b', 'not json')],
          // A fact in the graph's own form is not something an indexer says.
          [C, read('c', '{"kind":"Parsed","items":[{"subject":{"kind":"Agent","actor":"main"},"predicate":"relates_to","object":{"kind":"Agent","actor":"main"}}]}')],
          [D, read('d', '{"kind":"Parsed","items":[{"kind":"Calls","from":"f","to":"g"}]}')],
          [E, { kind: 'NotText' }],
        ]),
      ),
  });
  const result = await index(host, [A, B, C, D, E]);
  assert.deepEqual(runs, [[A, B, C, D, E]]);
  assert.ok(result.startsWith('Succeeded: '), result);
  const output = JSON.parse(result.slice('Succeeded: '.length));
  assert.deepEqual([output.indexed, output.unchanged, output.factsAdded], [1, 0, 3]);
  assert.deepEqual(
    output.failures.map((failure: { path: string; failure: { kind: string } }) => `${failure.path}: ${failure.failure.kind}`),
    ['/workspace/b.ts: MalformedOutput', '/workspace/c.ts: MalformedOutput', '/workspace/d.ts: MalformedOutput', '/workspace/e.ts: NotText'],
  );
  assert.match(output.failures[2].failure.detail, /"f" is used but not defined/);
  assert.equal(factsAbout(memory, A), 2);
  for (const other of [B, C, D, E]) assert.equal(factsAbout(memory, other), 0);
});

test('a run that did not end well, or whose report is not the report asked for, is a typed failure and records nothing', async () => {
  const good = read('a', parsedOutput([defines('f')]));
  const cases: (readonly [IndexerRun, RegExp])[] = [
    [{ kind: 'Ended', end: { kind: 'LimitExceeded', limit: 'Time' }, value: none, stderr: new Uint8Array(0) }, /^Failed: \{"kind":"LimitExceeded","limit":"Time"\}$/],
    // A report that came with a limit hit is not used.
    [{ kind: 'Ended', end: { kind: 'LimitExceeded', limit: 'Output' }, value: some(report(typescript.version, [[A, good]])), stderr: new Uint8Array(0) }, /^Failed: \{"kind":"LimitExceeded","limit":"Output"\}$/],
    [{ kind: 'Ended', end: { kind: 'Killed', detail: 'the realm ended' }, value: none, stderr: new Uint8Array(0) }, /^Failed: \{"kind":"IndexerStopped","detail":"the realm ended"\}$/],
    [{ kind: 'Ended', end: { kind: 'Exited', code: 1 }, value: some(report(typescript.version, [[A, good]])), stderr: utf8Encode('RecursionError') }, /^Failed: \{"kind":"IndexerStopped","detail":"the indexer exited with 1: RecursionError"\}$/],
    [{ kind: 'Abandoned' }, /^Failed: \{"kind":"IndexerStopped","detail":"the call was given up on/],
    [{ kind: 'Ended', end: { kind: 'Exited', code: 0 }, value: none, stderr: new Uint8Array(0) }, /^Failed: \{"kind":"MalformedReport","detail":"the indexer ended without a report"\}$/],
    [ended('{"version":'), /^Failed: \{"kind":"MalformedReport"/],
    [ended('{"version":"1","files":[{"path":"/workspace/a.ts","reading":{"kind":"Read","hash":"abc","output":"{}"}}]}'), /^Failed: \{"kind":"MalformedReport"/],
    // An indexer that says it is another version is not the one whose facts this build records (D34).
    [ended(report('2+ts9.9.9', [[A, good]])), /^Failed: \{"kind":"VersionMismatch","expected":"2\+ts6\.0\.3","found":"2\+ts9\.9\.9"\}$/],
    // The report must be about the files that were asked for.
    [ended(report(typescript.version, [[B, good]])), /^Failed: \{"kind":"MalformedReport","detail":"file 0 of the report is not the file that was asked for"\}$/],
    [ended(report(typescript.version, [])), /^Failed: \{"kind":"MalformedReport","detail":"1 files were asked for and 0 were reported"\}$/],
  ];
  for (const [run, expected] of cases) {
    const { host, memory } = world({ files: both, run: () => run });
    assert.match(await index(host, [A]), expected);
    assert.equal(factsAbout(memory, A), 0);
  }
});

test('files that cannot be indexed never reach the sandbox, and a file whose content was already read is not read again', async () => {
  const { host, memory, runs } = world({ files: both, run: (files) => ended(report(typescript.version, files.map((at) => [at, read(at === A ? 'a' : 'b', parsedOutput([defines('f')]))]))) });
  const first = JSON.parse((await index(host, [A, A, path('/workspace/gone.ts'), path('/workspace/notes.md'), path('/etc/passwd.ts')])).slice('Succeeded: '.length));
  assert.deepEqual(runs, [[A]], 'a file named twice is read once; the others are answered for without a run');
  assert.deepEqual(
    first.failures.map((failure: { path: string; failure: { kind: string } }) => `${failure.path}: ${failure.failure.kind}`),
    ['/workspace/gone.ts: NotReadable', '/workspace/notes.md: NotForIndexer', '/etc/passwd.ts: NotReadable'],
  );
  assert.deepEqual([first.indexed, first.unchanged], [1, 0]);

  const second = JSON.parse((await index(host, [A, B])).slice('Succeeded: '.length));
  assert.deepEqual(runs, [[A], [B]]);
  assert.deepEqual([second.indexed, second.unchanged, second.factsAdded], [1, 1, 3]);

  const third = JSON.parse((await index(host, [A, B])).slice('Succeeded: '.length));
  assert.deepEqual(runs, [[A], [B]], 'nothing has changed, so no indexer runs');
  assert.deepEqual([third.indexed, third.unchanged, third.factsAdded], [0, 2, 0]);
  assert.equal(factsAbout(memory, A), 2);
});

test('the facts belong to the content the indexer read, which may not be the content the file had when it was looked at', async () => {
  // The file changes between the look and the run, to a content that has been indexed before.
  const { host, memory, runs } = world({ files: new Map([[A, contentHash('later')]]), run: () => ended(report(typescript.version, [[A, read('earlier', parsedOutput([defines('g')]))]])) });
  const first = JSON.parse((await index(host, [A])).slice('Succeeded: '.length));
  assert.deepEqual([first.indexed, first.unchanged, first.factsAdded], [1, 0, 3]);
  assert.equal(memory.indexed(typescript, A, contentHash('earlier')), true);
  assert.equal(memory.indexed(typescript, A, contentHash('later')), false);
  const second = JSON.parse((await index(host, [A])).slice('Succeeded: '.length));
  assert.equal(runs.length, 2);
  assert.deepEqual([second.indexed, second.unchanged, second.factsAdded], [0, 1, 0]);
});

test('facts the project memory refuses are a typed failure that names the file', async () => {
  const { host } = world({
    files: both,
    run: () => ended(report(typescript.version, [[A, read('a', parsedOutput([defines('f')]))]])),
    facts: (memory) => ({
      assert: (input, caller) => memory.assert(input, caller),
      retract: (input, caller) => memory.retract(input, caller),
      verify: (input, caller) => memory.verify(input, caller),
      register: (input, caller) => memory.register(input, caller),
      query: (input) => memory.query(input),
      neighbours: (input) => memory.neighbours(input),
      path: (input) => memory.path(input),
      map: (input) => memory.map(input),
      search: (input) => memory.search(input),
      vocabulary: () => memory.vocabulary(),
      indexed: (which, at, hash) => memory.indexed(which, at, hash),
      // The role has no rule for writing facts (22.8).
      assertIndexed: (input, caller) => memory.assertIndexed(input, { ...caller, write: 'ReadOnly' }),
    }),
  });
  assert.equal(await index(host, [A]), 'Failed: {"kind":"FactsRefused","path":"/workspace/a.ts","error":{"kind":"WriteDenied","agent":"main"}}');
});
