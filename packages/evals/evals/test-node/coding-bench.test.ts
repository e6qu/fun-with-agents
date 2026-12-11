// The coding benchmark (17.1): tasks from real repositories, the estimate and
// the budget's gate before a live run, and the dry run of the command the owner
// runs (the scripted model applies the reference to one task and changes
// nothing in the other). Every part is real except the model: the sandbox, the
// graders and the result log.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { agentProcessReaching } from '@fwa/host-node/testing';
import { applyPatch, estimate, withinBudget } from '../protected/pure/index.ts';
import { benchArms, benchMain, chosenTasks, codingDirectory, loadCodingBench, planRuns, readResults, tarFiles } from '../protected/harness/index.ts';
import type { CommandHost } from '../protected/harness/index.ts';
import { host, offline, tempDirectory } from '../test/support.ts';
import { repository } from '../test/eval-support.ts';

const HAIKU = readFileSync(join(repository, 'examples/config.haiku.json'), 'utf8');
const OPUS = readFileSync(join(repository, 'examples/config.claude.json'), 'utf8');
const bench = loadCodingBench(codingDirectory(repository));
const arms = benchArms(repository);
const baselineArm = arms.arms.filter((arm) => arm.name === 'baseline');
/** Two tomli tasks, the quickest to grade: one is solved by the reference, the other is left as it starts. */
const SOLVED = 'tomli-hex-escape';
const LEFT = 'tomli-optional-seconds';

function commandHost(lines: string[]): CommandHost {
  return {
    host,
    launch: agentProcessReaching,
    repository,
    revision: () => 'test-revision',
    environment: {},
    fetch: offline,
    providers: [],
    now: () => Date.now(),
    print: (line) => lines.push(line),
  };
}

test('the coding tasks load: each starts from a pinned commit of a real repository, and its reference changes the files it starts with', () => {
  assert.equal(bench.tasks.length, 13);
  assert.equal(bench.tasks.filter((task) => task.set === 'dev').length, 9);
  assert.equal(bench.tasks.filter((task) => task.set === 'held-out').length, 4);
  assert.deepEqual([...new Set(bench.tasks.map((task) => task.repository.name))].sort(), ['more-itertools', 'simplejson', 'tomli']);
  assert.deepEqual([...new Set(bench.tasks.map((task) => task.definition.kind))].sort(), ['BugFix', 'Feature', 'Implement', 'Refactor']);
  for (const task of bench.tasks) {
    const changed = [...task.solved].filter(([path, content]) => task.start.get(path) !== content);
    assert.ok(changed.length > 0, `${task.definition.id}: the reference changes nothing`);
    assert.ok(task.definition.checks.some((check) => check.kind === 'Suite'), `${task.definition.id}: the repository's suite is not run`);
    assert.equal(task.session.graders.length, task.definition.checks.length);
  }
});

test('the estimate is tasks × runs × arms × expected tokens × the configured price, and a run over the budget is refused', () => {
  const tasks = chosenTasks(bench, 'all', ['dev', 'held-out']);
  const haiku = planRuns(HAIKU, tasks, baselineArm, 3, 'Root');
  assert.equal(haiku.made.runs, 39);
  assert.deepEqual(haiku.models, ['anthropic/claude-haiku-5-5']);
  // Ten tasks expected to use 20,000 tokens in, 8,000 out, 600,000 read from the cache and 80,000 written to it, three to use more, at Haiku's prices.
  assert.equal(haiku.made.expected, 3 * (10 * 22_000 + 3 * 31_500));
  assert.equal(haiku.made.budget, 20_000_000);
  assert.ok(withinBudget(haiku.made).ok);

  const opus = planRuns(OPUS, tasks, baselineArm, 3, 'Root');
  assert.equal(opus.made.expected, 3 * (10 * 760_000 + 3 * 1_080_000));
  const refused = withinBudget(opus.made);
  assert.ok(!refused.ok);
  assert.match(refused.error, /\$32\.52, is over the configured budget of \$20\.00/);
  // One run of each fits.
  assert.ok(withinBudget(planRuns(OPUS, tasks, baselineArm, 1, 'Root').made).ok);
  // The ceiling is each run at its cap: the task's spending limit, or less when the configuration allows less.
  assert.equal(estimate([], 5).ceiling, 0);
  assert.equal(haiku.made.ceiling, 39 * 3_000_000);
});

/** One tar entry: a ustar header and its data, padded to 512 bytes. */
function tarEntry(name: string, type: string, data: string): Uint8Array {
  const body = new TextEncoder().encode(data);
  const header = new Uint8Array(512);
  const put = (text: string, at: number): void => header.set(new TextEncoder().encode(text), at);
  put(name, 0);
  put('0000644\0', 100);
  put(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  put(type, 156);
  put('ustar\0', 257);
  const entry = new Uint8Array(512 + Math.ceil(body.length / 512) * 512);
  entry.set(header);
  entry.set(body, 512);
  return entry;
}

function tarGz(...entries: readonly Uint8Array[]): Uint8Array {
  const all = new Uint8Array(entries.reduce((total, entry) => total + entry.length, 0) + 1024);
  let at = 0;
  for (const entry of entries) {
    all.set(entry, at);
    at += entry.length;
  }
  return gzipSync(all);
}

test('a snapshot\'s archive is read in memory: its files, a long name from its pax record, no directory, and a link refused', () => {
  const long = `repo-1/${'d'.repeat(120)}/file.py`;
  const record = `path=${long}\n`;
  const pax = `${record.length + 4} ${record}`;
  const files = tarFiles(tarGz(tarEntry('pax_global_header', 'g', '52 comment=0000000000000000000000000000000000000000\n'), tarEntry('repo-1/', '5', ''), tarEntry('repo-1/a.py', '0', 'x = 1\n'), tarEntry('PaxHeader', 'x', pax), tarEntry('ignored', '0', 'y = 2\n')));
  assert.deepEqual(
    files.map((file) => [file.path, new TextDecoder().decode(file.data)]),
    [
      ['repo-1/a.py', 'x = 1\n'],
      [long, 'y = 2\n'],
    ],
  );
  assert.throws(() => tarFiles(tarGz(tarEntry('repo-1/link', '2', ''))), /neither a file nor a directory/);
});

test('a patch that does not apply is an error', () => {
  const files = new Map([['a.py', 'x = 1\n']]);
  assert.ok(!applyPatch(files, '--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 2\n+x = 3\n').ok);
  assert.ok(!applyPatch(files, '--- a/b.py\n+++ b/b.py\n@@ -1 +1 @@\n-x = 1\n+x = 3\n').ok);
});

test('bench live --dry-run: the estimate, the gate, then the scripted model solves one task and leaves the other, and the report says so', { timeout: 600_000 }, async () => {
  const work = tempDirectory('bench-dry');
  const results = join(work, 'results.jsonl');
  const lines: string[] = [];
  const code = await benchMain(
    ['live', '--config', join(repository, 'examples/config.haiku.json'), '--set', 'all', '--tasks', `${SOLVED},${LEFT}`, '--arm', 'baseline', '--runs', '1', '--results', results, '--work', join(work, 'work'), '--isolation', 'none', '--dry-run'],
    commandHost(lines),
  );
  const said = lines.join('\n');
  assert.equal(code, 0, said);
  assert.match(said, /Estimate for 2 run\(s\) on anthropic\/claude-haiku-5-5/);
  assert.match(said, /OK: the estimate is within the budget/);
  assert.match(said, /Dry run passed: 2 run\(s\)/);
  assert.match(said, new RegExp(`${SOLVED} \\(tomli, Feature, dev\\) \\[baseline\\]: solved 1 of 1, [0-9]+ micro-dollars$`, 'm'));
  // A held-out task's failure is reported by the names of its checks, and its reasons stay in the log.
  assert.match(said, new RegExp(`${LEFT} \\(tomli, Feature, held-out\\) \\[baseline\\]: solved 0 of 1, [0-9]+ micro-dollars; failed: hidden-tests$`, 'm'));
  const records = readResults(results);
  assert.deepEqual(
    records.map((record) => [record.task, record.outcome.kind]),
    [
      [SOLVED, 'Solved'],
      [LEFT, 'Failed'],
    ],
  );

  // Over the budget, nothing runs.
  const refusedLines: string[] = [];
  const refused = await benchMain(
    ['live', '--config', join(repository, 'examples/config.claude.json'), '--set', 'all', '--tasks', 'all', '--arm', 'baseline', '--runs', '3', '--results', join(work, 'refused.jsonl'), '--work', join(work, 'refused'), '--isolation', 'none', '--dry-run'],
    commandHost(refusedLines),
  );
  assert.equal(refused, 2);
  assert.match(refusedLines.join('\n'), /REFUSED: the estimate, \$32\.52, is over the configured budget/);
});
