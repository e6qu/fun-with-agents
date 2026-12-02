// Measurement for assumption V12: "The two code indexers can index a
// 1,000-file project inside the executor limits on every host."
//
//   node packages/evals/evals/bench/v12.ts [--files=1000]
//
// For each language it opens a real session on a temporary directory with the
// example configuration, writes a generated project into the workspace, and
// then measures, through the real path:
//
//   (a) the indexer alone: one `Index` program in the workspace realm, under
//       the configured process limits, and again under smaller memory ceilings
//       to find how much it needs;
//   (b) the `facts_index` tool, called by a scripted model: the look at every
//       file, the indexer run, the parsing of its report and the writing of
//       the facts into the project memory;
//   (c) the same call again, when nothing has changed.
//
// It prints the times, the size of the report that crossed the channel, the
// number of facts, the size of the fact database, and the peak resident
// memory of the realm process and of this process. Every number printed is
// from this run. Peak memory is read from /proc and is "unknown" elsewhere.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Count, ExecutionId, Millis, WorkspacePath, none, textPayload, utf8Decode } from '@fwa/core';
import type { ContextItem, IndexedLanguage, LayerId, ProcessLimits } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import { nodeHost, openNodeSession, silentTelemetry } from '@fwa/host-node';
import type { NodeSession } from '@fwa/host-node';

import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';

const MIB = 1024 * 1024;
const FILES = Number(process.argv.find((argument) => argument.startsWith('--files='))?.slice('--files='.length) ?? 1000);
const PER_DIRECTORY = 50;

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a workspace path: ${text}`);
}

function count(value: number): Count {
  if (Count.is(value)) return value;
  throw new Error(`not a count: ${value}`);
}

// --- the generated projects -------------------------------------------------------------

interface Generated {
  readonly path: string;
  readonly content: string;
}

/** A module of about a hundred lines: imports, an interface, constants, functions that call each other, a class. */
function typescriptFile(i: number): Generated {
  const directory = Math.floor(i / PER_DIRECTORY);
  const j = (i + 1) % FILES;
  const k = (i + 137) % FILES;
  const sibling = Math.floor(j / PER_DIRECTORY) === directory ? `./file${j}.ts` : `../m${Math.floor(j / PER_DIRECTORY)}/file${j}.ts`;
  const far = `../m${Math.floor(k / PER_DIRECTORY)}/file${k}.ts`;
  if (i % 10 === 9) {
    const subject = i - 1;
    return {
      path: `/workspace/project/m${directory}/file${subject}.test.ts`,
      content: [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        `import { Service${subject}, helper${subject} } from './file${subject}.ts';`,
        '',
        `function fixture(): Service${subject} {`,
        `  return new Service${subject}({ name: 'fixture', limit: 3 });`,
        '}',
        '',
        `test('helper${subject} adds one', () => {`,
        `  assert.equal(helper${subject}(1) > 0, true);`,
        `  assert.equal(fixture().run(2) > 0, true);`,
        '});',
        '',
      ].join('\n'),
    };
  }
  const filler: string[] = [];
  for (let n = 0; n < 8; n++) {
    filler.push(
      `export function step${i}_${n}(input: number, weights: readonly number[]): number {`,
      '  let total = input;',
      '  for (const weight of weights) {',
      `    total += weight * ${n + 1};`,
      `    if (total > LIMIT_${i}) total = total % LIMIT_${i};`,
      '  }',
      n === 0 ? `  return helper${i}(total);` : `  return step${i}_${n - 1}(total, weights);`,
      '}',
      '',
    );
  }
  return {
    path: `/workspace/project/m${directory}/file${i}.ts`,
    content: [
      "import { readFileSync } from 'node:fs';",
      `import { helper${j} } from '${sibling}';`,
      `import type { Options${k} } from '${far}';`,
      '',
      `export interface Options${i} {`,
      '  readonly name: string;',
      '  readonly limit: number;',
      '}',
      '',
      `export type Outcome${i} = { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: string };`,
      '',
      `export const LIMIT_${i} = ${1000 + i};`,
      `export const DEFAULTS_${i}: Options${i} = { name: 'file${i}', limit: LIMIT_${i} };`,
      '',
      `export function helper${i}(input: number): number {`,
      `  const scaled = input * ${(i % 7) + 2};`,
      `  return scaled > LIMIT_${i} ? helper${j}(scaled - LIMIT_${i}) : scaled + 1;`,
      '}',
      '',
      `export function parse${i}(text: string): Outcome${i} {`,
      '  const value = Number(text.trim());',
      "  if (Number.isNaN(value)) return { ok: false, error: `not a number: ${text}` };",
      `  return { ok: true, value: helper${i}(value) };`,
      '}',
      '',
      `export function widen${i}(other: Options${k}): Options${i} {`,
      `  return { name: other.name, limit: Math.max(other.limit, DEFAULTS_${i}.limit) };`,
      '}',
      '',
      ...filler,
      `export class Service${i} {`,
      `  private readonly options: Options${i};`,
      '  private calls = 0;',
      '',
      `  constructor(options: Options${i}) {`,
      '    this.options = options;',
      '  }',
      '',
      '  run(input: number): number {',
      '    this.calls += 1;',
      `    return this.bounded(helper${i}(input)) + step${i}_7(input, [1, 2, 3]);`,
      '  }',
      '',
      '  bounded(value: number): number {',
      '    return Math.min(value, this.options.limit);',
      '  }',
      '',
      '  load(file: string): Outcome' + i + ' {',
      `    return parse${i}(readFileSync(file, 'utf8'));`,
      '  }',
      '',
      '  describe(): string {',
      '    return `${this.options.name} after ${this.calls} calls`;',
      '  }',
      '}',
      '',
    ].join('\n'),
  };
}

function pythonFile(i: number): Generated {
  const directory = Math.floor(i / PER_DIRECTORY);
  const j = (i + 1) % FILES;
  const k = (i + 137) % FILES;
  const sibling = Math.floor(j / PER_DIRECTORY) === directory ? `.mod${j}` : `..pkg${Math.floor(j / PER_DIRECTORY)}.mod${j}`;
  const far = `..pkg${Math.floor(k / PER_DIRECTORY)}.mod${k}`;
  if (i % 10 === 9) {
    const subject = i - 1;
    return {
      path: `/workspace/project/pkg${directory}/test_mod${subject}.py`,
      content: [
        'import unittest',
        '',
        `from .mod${subject} import Service${subject}, helper${subject}`,
        '',
        '',
        'def fixture():',
        `    return Service${subject}({"name": "fixture", "limit": 3})`,
        '',
        '',
        `class Mod${subject}Test(unittest.TestCase):`,
        '    def test_helper(self):',
        `        self.assertTrue(helper${subject}(1) > 0)`,
        '',
        '    def test_run(self):',
        '        self.assertTrue(fixture().run(2) > 0)',
        '',
      ].join('\n'),
    };
  }
  const filler: string[] = [];
  for (let n = 0; n < 8; n++) {
    filler.push(
      `def step${i}_${n}(value, weights):`,
      '    total = value',
      '    for weight in weights:',
      `        total += weight * ${n + 1}`,
      `        if total > LIMIT_${i}:`,
      `            total = total % LIMIT_${i}`,
      n === 0 ? `    return helper${i}(total)` : `    return step${i}_${n - 1}(total, weights)`,
      '',
      '',
    );
  }
  return {
    path: `/workspace/project/pkg${directory}/mod${i}.py`,
    content: [
      `"""Module ${i} of the generated project."""`,
      '',
      'import json',
      'import os.path',
      '',
      `from ${sibling} import helper${j}`,
      `from ${far} import DEFAULTS_${k}`,
      '',
      `LIMIT_${i} = ${1000 + i}`,
      `DEFAULTS_${i} = {"name": "mod${i}", "limit": LIMIT_${i}}`,
      '',
      '',
      `def helper${i}(value):`,
      `    scaled = value * ${(i % 7) + 2}`,
      `    if scaled > LIMIT_${i}:`,
      `        return helper${j}(scaled - LIMIT_${i})`,
      '    return scaled + 1',
      '',
      '',
      `def parse${i}(text):`,
      '    try:',
      '        value = float(text.strip())',
      '    except ValueError as error:',
      '        return {"ok": False, "error": str(error)}',
      `    return {"ok": True, "value": helper${i}(value)}`,
      '',
      '',
      `def widen${i}(other=None):`,
      `    chosen = other if other is not None else DEFAULTS_${k}`,
      `    return {"name": chosen["name"], "limit": max(chosen["limit"], DEFAULTS_${i}["limit"])}`,
      '',
      '',
      ...filler,
      `class Service${i}:`,
      '    def __init__(self, options):',
      '        self.options = options',
      '        self.calls = 0',
      '',
      '    def run(self, value):',
      '        self.calls += 1',
      `        return self.bounded(helper${i}(value)) + step${i}_7(value, [1, 2, 3])`,
      '',
      '    def bounded(self, value):',
      '        return min(value, self.options["limit"])',
      '',
      '    def load(self, file):',
      '        if not os.path.exists(file):',
      '            return {"ok": False, "error": "missing"}',
      '        with open(file, encoding="utf-8") as handle:',
      `            return parse${i}(json.load(handle)["value"])`,
      '',
      '    def describe(self):',
      '        return f"{self.options[\'name\']} after {self.calls} calls"',
      '',
    ].join('\n'),
  };
}

// --- measuring ----------------------------------------------------------------------------

/** Peak resident memory of a process in bytes, from /proc. */
function peakRss(pid: number): string {
  const status = `/proc/${pid}/status`;
  if (!existsSync(status)) return 'unknown';
  const match = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(status, 'utf8'));
  return match === null ? 'unknown' : `${(Number(match[1]) / 1024).toFixed(0)} MiB`;
}

/** The realm is this process's one child that is a node process. */
function realmPid(): number | undefined {
  try {
    const listed = execFileSync('ps', ['-o', 'pid=', '--ppid', String(process.pid)], { encoding: 'utf8' });
    const pids = listed
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => pid > 0 && existsSync(`/proc/${pid}/status`));
    return pids[0];
  } catch {
    return undefined;
  }
}

async function settled(opened: NodeSession, timeoutMs: number): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (opened.session.stateOf(MAIN_AGENT).phase.kind === 'Stopped') return;
    if (Date.now() - started > timeoutMs) throw new Error(`the agent did not stop within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function lastToolResult(items: readonly ContextItem[]): string {
  let last = '(no tool result)';
  for (const item of items) {
    if (item.kind !== 'ToolResults') continue;
    for (const result of item.results) {
      const decoded = utf8Decode(result.content.bytes);
      last = `${result.status}: ${decoded.kind === 'Text' ? decoded.text : '<binary>'}`;
    }
  }
  return last;
}

async function measure(language: IndexedLanguage, generate: (i: number) => Generated, pattern: string): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), `fwa-v12-${language.toLowerCase()}-`));
  const selection = { indexer: language, files: { kind: 'Glob', base: '/workspace/project', pattern } };
  const script = scriptedProvider('anthropic', [reply(call('i1', 'facts_index', selection)), reply(say('Indexed.')), reply(call('i2', 'facts_index', selection)), reply(say('Nothing new.'))]);
  const opened = await openNodeSession({
    host: nodeHost(),
    directory,
    session: 'v12',
    configText: exampleConfig(DEFAULT_EXAMPLE),
    environment: {},
    fetch: async () => {
      throw new Error('this measurement must not reach the network');
    },
    providers: [script.provider],
    telemetry: silentTelemetry,
    evaluation: none,
    notify: () => undefined,
    diagnostics: (text) => process.stderr.write(text),
  });
  try {
    const layer: LayerId = opened.session.stateOf(MAIN_AGENT).layer;
    const limits: ProcessLimits = opened.config.processLimits;
    console.log(`\n== ${language}: ${FILES} files ==`);
    console.log(`process limits: ${limits.wallMs} ms, ${(limits.memoryBytes / MIB).toFixed(0)} MiB; tool deadline ${opened.config.deadlines.runTool} ms`);

    // The project is written the way any file is: through the workspace.
    const files: WorkspacePath[] = [];
    let bytes = 0;
    const made = new Set<string>();
    const wrote = performance.now();
    for (let i = 0; i < FILES; i++) {
      const file = generate(i);
      const at = path(file.path);
      const parent = WorkspacePath.parent(at);
      for (const ancestor of [WorkspacePath.parent(parent), parent]) {
        if (made.has(ancestor)) continue;
        made.add(ancestor);
        const reply = await opened.workspace.fs({ kind: 'MakeDirectory', layer, path: ancestor });
        if (reply.kind === 'FsFailed' && reply.error.kind !== 'AlreadyExists') throw new Error(`could not make ${ancestor}: ${reply.error.kind}`);
      }
      const reply = await opened.workspace.fs({ kind: 'Write', layer, path: at, content: textPayload(file.content), mode: 'Create', guard: { kind: 'Unguarded' } });
      if (reply.kind !== 'Written') throw new Error(`could not write ${at}`);
      files.push(at);
      bytes += file.content.length;
    }
    console.log(`project: ${(bytes / 1024).toFixed(0)} KiB of source in ${made.size - 1} directories, written in ${(performance.now() - wrote).toFixed(0)} ms`);

    // (a) The indexer alone, under the configured limits and then under less memory.
    let run = 0;
    const alone = async (memoryBytes: number): Promise<string> => {
      run += 1;
      const execution = `bench:${run}`;
      if (!ExecutionId.is(execution)) throw new Error('not an execution id');
      const time = Millis.parse(0);
      if (!time.ok) throw new Error('not a time');
      const started = performance.now();
      const result = await opened.workspace.exec(
        {
          execution,
          layer,
          cwd: path('/workspace'),
          program: { kind: 'Index', language, files, within: none },
          limits: { ...limits, memoryBytes: count(memoryBytes) },
          seed: { time: time.value, random: 0 },
          access: { readable: [path('/workspace')], writable: [] },
        },
        () => undefined,
      );
      const took = performance.now() - started;
      const ending = result.end.kind === 'Exited' ? `exited ${result.end.code}` : result.end.kind === 'LimitExceeded' ? `limit exceeded: ${result.end.limit}` : `killed: ${result.end.detail}`;
      const report = result.value.kind === 'Some' ? `, report ${(result.value.value.length / 1024).toFixed(0)} KiB` : '';
      return `${ending} after ${took.toFixed(0)} ms${report}`;
    };
    console.log(`(a) indexer alone, ${(limits.memoryBytes / MIB).toFixed(0)} MiB ceiling: ${await alone(limits.memoryBytes)}`);
    for (const ceiling of [128, 96, 64, 48, 32]) {
      if (ceiling * MIB >= limits.memoryBytes) continue;
      const outcome = await alone(ceiling * MIB);
      console.log(`    ${ceiling} MiB ceiling: ${outcome}`);
      if (!outcome.startsWith('exited 0')) break;
    }

    // (b) The whole tool, as an agent calls it.
    const first = performance.now();
    opened.session.send('Index the project.', 'Next');
    await settled(opened, 600_000);
    console.log(`(b) facts_index, first call: ${(performance.now() - first).toFixed(0)} ms`);
    console.log(`    ${lastToolResult(script.requests[1]?.items ?? []).slice(0, 400)}`);

    // (c) Again, with nothing changed.
    const second = performance.now();
    opened.session.send('Index the project again.', 'Next');
    await settled(opened, 600_000);
    console.log(`(c) facts_index, nothing changed: ${(performance.now() - second).toFixed(0)} ms`);
    console.log(`    ${lastToolResult(script.requests[3]?.items ?? []).slice(0, 400)}`);

    const database = join(directory, 'facts.sqlite');
    console.log(`fact database: ${existsSync(database) ? `${(statSync(database).size / MIB).toFixed(1)} MiB` : 'missing'}`);
    const realm = realmPid();
    console.log(`peak resident memory: realm process ${realm === undefined ? 'unknown' : peakRss(realm)}, this process ${peakRss(process.pid)}`);
  } finally {
    await opened.workspace.terminate();
    rmSync(directory, { recursive: true, force: true });
  }
}

console.log(`node ${process.version} on ${process.platform} ${process.arch}`);
await measure('TypeScript', typescriptFile, '**/*.ts');
await measure('Python', pythonFile, '**/*.py');
