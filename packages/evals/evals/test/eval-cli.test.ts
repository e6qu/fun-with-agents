import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '@fwa/codec';
import { agentProcessReaching } from '@fwa/host-node/testing';
import { EXIT, SCRIPTED_NOTE, appendResult, failureSummary, main, readResults } from '../protected/harness/index.ts';
import type { CommandHost } from '../protected/harness/index.ts';
import { record, repository, runsOf } from './eval-support.ts';
import { host, offline, tempDirectory } from './support.ts';

const CONFIG = join(repository, 'examples/config.claude.json');

function commands(environment: CommandHost['environment'] = {}): { readonly command: CommandHost; readonly printed: string[] } {
  const printed: string[] = [];
  let clock = 5_000;
  const command: CommandHost = {
    host,
    launch: agentProcessReaching,
    repository,
    revision: (checkout) => (checkout === repository ? 'revision-of-this-checkout' : `revision-of:${checkout}`),
    environment,
    fetch: offline,
    providers: [],
    now: () => clock++,
    print: (line) => printed.push(line),
  };
  return { command, printed };
}

const runOptions = (results: string, work: string, changes: { readonly [name: string]: string } = {}): string[] =>
  Object.entries({ config: CONFIG, provider: 'scripted', set: 'all', layer: 'Cost,Regression', arm: 'baseline', runs: '1', results, work, candidate: repository, 'candidate-commit': 'git', isolation: 'none', ...changes }).flatMap(([name, value]) => (value === '' ? [] : [`--${name}`, value]));

test('17.1 to 17.3: the commands run part of the starter suite with its scripted reference runs, report it, summarise it and compare it', async () => {
  const directory = tempDirectory('eval-cli');
  const results = join(directory, 'results.jsonl');
  const { command, printed } = commands();

  assert.equal(await main(['run', ...runOptions(results, join(directory, 'work'))], command), EXIT.ok);
  const records = readResults(results);
  // The cost task of the starter suite and its regression case, each once.
  assert.deepEqual(records.map((made) => [made.set, made.layer, made.task, made.arm, made.outcome.kind, made.commit, made.harnessCommit, made.runs]), [
    ['dev', 'Cost', 'cost-one-word', 'baseline', 'Solved', 'revision-of-this-checkout', 'revision-of-this-checkout', 1],
    ['held-out', 'Regression', 'stopped-by-turn-bound-takes-next-message', 'replay', 'Solved', 'revision-of-this-checkout', 'revision-of-this-checkout', 1],
  ]);
  assert.ok(printed.includes('cost-one-word [baseline] run 1 of 1: Solved'));
  // Whatever is printed of scripted runs says what its numbers are.
  assert.ok(printed.some((line) => line.startsWith(SCRIPTED_NOTE)));
  assert.ok(printed.some((line) => /^2 of 2 run\(s\) solved; /.test(line)));

  // Report: the same from the log alone.
  const reported = commands();
  assert.equal(await main(['report', '--results', results], reported.command), EXIT.ok);
  assert.ok(reported.printed[0]?.startsWith(SCRIPTED_NOTE));
  assert.match(reported.printed.join('\n'), /fact-graph \(M3 exit, 22\.9\): no task was run under every arm of this comparison/);

  // Summary (X12): development tasks only, and the result log is not what it writes to.
  const summaryFile = join(directory, 'summary.json');
  assert.equal(await main(['summary', '--results', results, '--out', summaryFile], commands().command), EXIT.ok);
  const summary = parseJson(failureSummary, readFileSync(summaryFile, 'utf8'));
  assert.ok(summary.ok);
  assert.deepEqual(summary.value.tasks, [{ task: 'cost-one-word', arm: 'baseline', runs: 1, solved: 1, failed: [] }]);
  const before = readFileSync(results, 'utf8');
  await assert.rejects(main(['summary', '--results', results, '--out', results], commands().command), /--out names the result log itself: a result log is only ever added to/);
  await assert.rejects(main(['summary', '--results', results, '--out', `${directory}/./results.jsonl`], commands().command), /a result log is only ever added to/);
  assert.equal(readFileSync(results, 'utf8'), before);

  // Compare: one scripted run of each is too few, and nothing improved. Rejected, with every reason, and the note.
  const compared = commands();
  assert.equal(await main(['compare', '--config', CONFIG, '--baseline', results, '--candidate', results, '--target', 'CostPerSolved'], compared.command), EXIT.rejected);
  assert.match(compared.printed[0] ?? '', /these results include scripted runs. Their numbers are those of the scripts, not measurements of a model/);
  const decision = compared.printed.slice(1).join('\n');
  assert.match(decision, /^rejected/);
  assert.match(decision, /too few runs: the unchanged agent has 1 of dev task cost-one-word under arm baseline, and 3 are required/);
  assert.match(decision, /the target did not improve beyond its threshold \(CostPerSolved on the dev tasks/);

  // A second run adds to the same log; a run into a work directory that is in use, or with the log inside it, is refused.
  await assert.rejects(main(['run', ...runOptions(results, join(directory, 'work'))], commands().command), /is not empty: every evaluation starts in an empty one/);
  await assert.rejects(main(['run', ...runOptions(join(directory, 'work-2', 'results.jsonl'), join(directory, 'work-2'))], commands().command), /is inside the work directory: a result log is only ever added to/);
  assert.equal(await main(['run', ...runOptions(results, join(directory, 'work-3'), { layer: 'Regression', set: 'held-out' })], commands().command), EXIT.ok);
  const after = readFileSync(results, 'utf8');
  assert.ok(after.startsWith(before) && readResults(results).length === 3);
});

test('17.3: compare accepts a candidate whose results pass the rule, with exit code 0, and rejects with 2', async () => {
  const directory = tempDirectory('eval-compare');
  const write = (name: string, records: readonly ReturnType<typeof record>[]): string => {
    const file = join(directory, name);
    for (const made of records) appendResult(file, made);
    return file;
  };
  const heldOut = runsOf({ set: 'held-out', task: 'task-h' }, 3, 3);
  const baseline = write('baseline.jsonl', [...runsOf({ task: 'task-a' }, 3, 1), ...heldOut]);
  const better = write('better.jsonl', [...runsOf({ task: 'task-a' }, 3, 3), ...heldOut]);
  const worse = write('worse.jsonl', [...runsOf({ task: 'task-a' }, 3, 3), ...runsOf({ set: 'held-out', task: 'task-h' }, 3, 1)]);

  const accepted = commands();
  assert.equal(await main(['compare', '--config', CONFIG, '--baseline', baseline, '--candidate', better, '--target', 'SolveRate'], accepted.command), EXIT.ok);
  assert.equal(accepted.printed[0]?.split('\n')[0], 'accepted', 'live results carry no note');
  assert.match(accepted.printed[0] ?? '', /SolveRate on the dev tasks: 1\/3 for the unchanged agent, 3\/3 for the candidate, threshold 500 basis points/);

  const rejected = commands();
  assert.equal(await main(['compare', '--config', CONFIG, '--baseline', baseline, '--candidate', worse, '--target', 'SolveRate'], rejected.command), EXIT.rejected);
  assert.match(rejected.printed.join('\n'), /a held-out metric regressed beyond its threshold \(SolveRate on the held-out tasks: 3\/3 for the unchanged agent, 1\/3 for the candidate/);

  await assert.rejects(main(['compare', '--config', CONFIG, '--baseline', baseline, '--candidate', better, '--target', 'Speed'], commands().command), /--target is one of SolveRate, CostPerSolved, TokensPerSolved, WallMsPerSolved/);
  await assert.rejects(main(['compare', '--config', CONFIG, '--baseline', baseline, '--target', 'SolveRate'], commands().command), /--candidate is required/);
});

test('17.2, principle 3: every option of a run is required, and a live run without the evaluation credential is refused before anything is run', async () => {
  const directory = tempDirectory('eval-usage');
  const results = join(directory, 'results.jsonl');
  const work = join(directory, 'work');
  const refused = (changes: { readonly [name: string]: string }, environment: CommandHost['environment'] = { PATH: '/usr/bin:/bin' }): Promise<number> => main(['run', ...runOptions(results, work, changes)], commands(environment).command);

  await assert.rejects(main([], commands().command), /usage: <run \| compare \| report \| summary \| verdict \| proposal>/);
  await assert.rejects(main(['delete'], commands().command), /usage: /);
  for (const name of ['config', 'provider', 'set', 'layer', 'arm', 'runs', 'results', 'work', 'candidate', 'candidate-commit', 'isolation']) {
    await assert.rejects(refused({ [name]: '' }), new RegExp(`--${name} is required`), `--${name} has no default`);
  }
  await assert.rejects(refused({ runs: '0' }), /--runs is "configured" or a whole number of at least 1/);
  await assert.rejects(refused({ provider: 'gateway' }), /--provider is "scripted" or "live"/);
  await assert.rejects(refused({ isolation: 'docker' }), /--isolation is "none" or "user:<name>"/);
  // W4: the harness's own user, named as another, is refused: it is "none", and the end of each run would kill this user's processes.
  await assert.rejects(refused({ isolation: `user:${spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim()}` }), /--isolation user:\S+ names the user the harness runs as; name another user, or say none/);
  await assert.rejects(refused({ 'candidate-commit': 'main' }), /--candidate-commit is "git" or a full commit id of 40 hexadecimal digits/);
  await assert.rejects(refused({ set: 'secret' }), /set "secret" is not one of dev, held-out, or "all"/);
  await assert.rejects(refused({ layer: 'Speed' }), /layer "Speed" is not one of Tasks, Safety, Regression, Cost, or "all"/);
  await assert.rejects(refused({ arm: 'no-such-arm' }), /there is no arm "no-such-arm"/);

  // No key here: the live path is complete, and says what it is missing.
  await assert.rejects(refused({ provider: 'live' }), /a live evaluation needs the evaluation credential: ANTHROPIC_API_KEY is not set/);
  await assert.rejects(refused({ provider: 'live', config: join(repository, 'examples/config.openai.json') }, { PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'x' }), /OPENAI_API_KEY is not set/);
  // The agent's process is given the harness's PATH and nothing else: without one there is nothing to give, and nothing is made up.
  await assert.rejects(refused({ provider: 'live' }, { ANTHROPIC_API_KEY: 'x' }), /PATH is not set/);
  assert.throws(() => readFileSync(results), /ENOENT/, 'nothing was recorded');
});

test('17.2: in the harness\'s source, only results.ts writes to the result log, and only by appending, and no module of it calls a function that removes, truncates, renames or reopens a file', () => {
  const harness = join(repository, 'packages/evals/evals/protected/harness');
  const sources = readdirSync(harness).map((name) => ({ name, text: readFileSync(join(harness, name), 'utf8') }));
  assert.ok(sources.length >= 9);
  for (const { name, text } of sources) {
    // A check of the names called, not of what each call does: `writeFileSync` replaces a file, and is allowed outside results.ts.
    assert.equal(/\b(rmSync|rmdirSync|unlinkSync|truncateSync|ftruncateSync|renameSync|copyFileSync|createWriteStream|openSync|writeSync)\b|node:fs\/promises/.test(text), false, `${name} calls none of the functions that remove, truncate, rename or reopen a file`);
    assert.equal(/appendFileSync/.test(text), name === 'results.ts', `${name}: only results.ts appends`);
    if (name === 'results.ts') assert.equal(/writeFileSync/.test(text), false, 'results.ts never replaces a file');
  }
  // The runner hands the log's path to that one function and to nothing else.
  const runner = sources.find((source) => source.name === 'run.ts')?.text ?? '';
  const uses = runner.split('\n').filter((line) => line.includes('resultsFile') && !line.trim().startsWith('//'));
  assert.deepEqual(
    uses.map((line) => line.trim().replace(/\(.*$/, '').trim()),
    ['readonly resultsFile: string;', 'if', 'appendResult'],
    'the declaration, the check that it is outside the work directory, and the append',
  );
  // What the commands write in place is the summary, and never where a log is.
  const cli = sources.find((source) => source.name === 'cli.ts')?.text ?? '';
  assert.equal(cli.split('writeFileSync(').length - 1, 1);
  assert.match(cli, /writeFileSync\(out, /);
});
