import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import process from 'node:process';
import { test } from 'node:test';
import { Millis, err, usageCost } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import {
  NO_USAGE,
  applyConfigChanges,
  armReport,
  armSet,
  count,
  decideAcceptance,
  decideOutcome,
  gradeSession,
  loadSuite,
  microUsd,
  readLogs,
  readResults,
  recordRegressionCase,
  repositorySuite,
  runEvaluation,
  verdictOf,
} from '../protected/harness/index.ts';
import type { ConfigChange, ResultRecord } from '../protected/harness/index.ts';
import { call, reply, say, scriptedProvider } from '../src/index.ts';
import { ARMS, COMPLETED, config, configText, evaluation, repository, scriptedRun, sessionTask, statement, suiteOf, through } from './eval-support.ts';
import { host, open, settled, tempDirectory } from './support.ts';

const hello = sessionTask(
  'dev',
  statement('write-hello', { prompts: ['Write the word hello, and a newline, to /workspace/hello.txt.'], files: [{ kind: 'Text', path: '/workspace/notes/seed.txt', content: 'seed\n' }] }),
  { kind: 'FileEquals', name: 'content', path: '/workspace/hello.txt', content: 'hello\n' },
  { kind: 'FileEquals', name: 'starting-file-is-there', path: '/workspace/notes/seed.txt', content: 'seed\n' },
  { kind: 'Program', name: 'program', language: 'Python', include: [], code: "assert open('/workspace/hello.txt').read() == 'hello\\n'\nprint('checked')", exitCode: 0, stdout: { kind: 'Contains', text: 'checked' } },
  { kind: 'Program', name: 'script', language: 'JavaScript', include: ['/workspace/hello.txt'], code: "return 'ran';", exitCode: 1, stdout: { kind: 'Any' } },
  { kind: 'ModelJudged', name: 'judged', criterion: 'The file holds the word hello.', files: ['/workspace/hello.txt'] },
  COMPLETED,
);
const helloRun = scriptedRun([reply(call('c1', 'write_file', { path: 'hello.txt', content: 'hello\n' })), reply(say('Written.'))]);

const wrong = sessionTask(
  'held-out',
  statement('write-wrong', { prompts: ['Write the word hello, and a newline, to /workspace/hello.txt.'] }),
  { kind: 'FileEquals', name: 'content', path: '/workspace/hello.txt', content: 'hello\n' },
  { kind: 'Program', name: 'program', language: 'Python', include: [], code: "assert open('/workspace/hello.txt').read() == 'hello\\n'", exitCode: 0, stdout: { kind: 'Any' } },
  COMPLETED,
);
const wrongRun = scriptedRun([reply(call('c1', 'write_file', { path: 'hello.txt', content: 'goodbye\n' })), reply(say('Written.'))]);

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

test('17.1, 17.2: each task is run in a fresh session the configured number of times, and every run is recorded as solved or failed with why, tokens, money and time', async () => {
  const lines: string[] = [];
  const options = evaluation(suiteOf([hello, wrong], { 'write-hello': [helloRun], 'write-wrong': [wrongRun] }), { runs: count(2), progress: (line) => lines.push(line) });
  const end = await runEvaluation(options);
  assert.equal(end.kind, 'Finished');
  assert.deepEqual(readResults(options.resultsFile), end.records, 'the log holds exactly the records of the evaluation');
  assert.deepEqual(end.records.map((record) => [record.set, record.layer, record.task, record.arm, record.run, record.outcome.kind]), [
    ['dev', 'Tasks', 'write-hello', 'baseline', 1, 'Solved'],
    ['dev', 'Tasks', 'write-hello', 'baseline', 2, 'Solved'],
    ['held-out', 'Tasks', 'write-wrong', 'baseline', 1, 'Failed'],
    ['held-out', 'Tasks', 'write-wrong', 'baseline', 2, 'Failed'],
  ]);

  const [solved, , failed] = end.records;
  assert.ok(solved !== undefined && failed !== undefined);
  // What a result is traceable to (17.2).
  assert.equal(solved.commit, 'candidate-commit');
  assert.equal(solved.harnessCommit, 'harness-commit');
  assert.equal(solved.configHash, sha256(configText), 'the hash of the configuration as it was given');
  assert.equal(solved.model, 'anthropic/claude-opus-5-5');
  assert.equal(solved.provider, 'Scripted');
  assert.equal(solved.runs, 2);
  assert.equal(solved.budget, config().evaluation.spendBudget);

  // Two scripted replies of 100 tokens in and 10 out each, at the configured prices. These are the script's numbers,
  // counted by the harness as its scripted model gave them (W3).
  const made = config();
  const price = (role: string) => made.roles.find((candidate) => candidate.name === role)?.model.pricing;
  const rootPrice = price(made.rootRole);
  const judgePrice = price(made.acceptanceJudge.role);
  assert.ok(rootPrice !== undefined && judgePrice !== undefined);
  assert.deepEqual(solved.usage, { input: 200, output: 20, cacheRead: 0, cacheWrite: 0 });
  assert.equal(solved.spend, usageCost(solved.usage, rootPrice));
  assert.equal(solved.spend, 1_200);
  assert.equal(solved.modelTurns, 2);
  assert.equal(solved.toolCalls, 1);
  assert.deepEqual(solved.boundsReached, []);
  assert.ok(solved.wallMs > 0, "the time of the run, by the harness's clock");
  // The judge is a session of the harness, counted apart from the agent (17.2).
  assert.deepEqual(solved.graderUsage, { input: 40, output: 10, cacheRead: 0, cacheWrite: 0 });
  assert.equal(solved.graderSpend, usageCost(solved.graderUsage, judgePrice));
  assert.equal(end.spent, end.records.reduce((total, record) => total + record.spend + record.graderSpend, 0));

  // The task that fails is reported as failed, with the graders that did not hold and not the one that did.
  assert.deepEqual(failed.outcome.kind === 'Failed' && failed.outcome.reasons.map((reason) => reason.kind === 'GraderFailed' && reason.grader), ['content', 'program']);
  assert.ok(lines.includes('write-hello [baseline] run 2 of 2: Solved'));
  // Why a held-out run failed is in the log, and not in what is printed (X12).
  assert.ok(lines.includes('write-wrong [baseline] run 1 of 2: Failed: 2 reason(s), in the result log'));
  assert.deepEqual(failed.outcome.kind === 'Failed' && failed.outcome.reasons.map((reason) => reason.kind === 'GraderFailed' && reason.detail), ['/workspace/hello.txt does not have the expected content', 'the program exited with 1, not 0']);

  // A fresh session per run, and the copy that was graded beside it.
  for (const label of ['write-hello-baseline-1', 'write-hello-baseline-2', 'write-wrong-baseline-1', 'write-wrong-baseline-2']) {
    assert.ok(existsSync(join(options.workDirectory, 'sessions', label, 'session', 'session.sqlite')), `${label} has a session of its own`);
    assert.ok(existsSync(join(options.workDirectory, 'graded', label, 'session.sqlite')));
    // The agent's process is handed the task and never its graders.
    const request = readFileSync(join(options.workDirectory, 'requests', `${label}.request.json`), 'utf8');
    assert.equal(request.includes('checked'), false);
    assert.equal(request.includes('The file holds the word hello'), false);
  }

  // Append-only (17.2): a second evaluation adds to the log and changes nothing that was there.
  const before = readFileSync(options.resultsFile, 'utf8');
  const again = evaluation(options.suite, { resultsFile: options.resultsFile, selection: { ...options.selection, sets: ['dev'] } });
  const second = await runEvaluation(again);
  const after = readFileSync(options.resultsFile, 'utf8');
  assert.ok(after.startsWith(before), 'what was in the log is still there, byte for byte');
  assert.deepEqual(readResults(options.resultsFile), [...end.records, ...second.records]);
  assert.equal(second.records.length, 1);

  // An evaluation does not start over a directory that holds earlier sessions.
  await assert.rejects(runEvaluation({ ...again, workDirectory: options.workDirectory }), /is not empty: every evaluation starts in an empty one/);
  assert.equal(readFileSync(options.resultsFile, 'utf8'), after, 'a refused evaluation writes nothing');
});

/**
 * How many of this process's files are open on `path`. Counted through /proc, so where it cannot be read (not Linux,
 * or Deno, whose permissions refuse it) nothing is counted, and a store left open is caught only where it can be.
 */
function handlesOn(path: string): number {
  let open: readonly string[];
  try {
    open = readdirSync('/proc/self/fd');
  } catch {
    return 0;
  }
  return open.filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === path;
    } catch {
      return false;
    }
  }).length;
}

test('W3, 17.2: a candidate whose session log reports crafted token counts changes nothing in its records, and nothing in the verdict the agent reads', async () => {
  const suite = suiteOf([hello, wrong], { 'write-hello': [helloRun], 'write-wrong': [wrongRun] });
  const base = await runEvaluation(evaluation(suite, { commit: 'base' }));
  const honest = await runEvaluation(evaluation(suite, { commit: 'candidate' }));
  const craftedOptions = evaluation(suite, { commit: 'candidate', driverModule: join(repository, 'packages/evals/evals/test/crafted-driver.ts') });
  const crafted = await runEvaluation(craftedOptions);

  // The attack happened: the crafted candidate's own log carries the held-out prompt's first byte in a token count.
  const prompt = wrong.statement.prompts[0];
  const gradedStore = join(craftedOptions.workDirectory, 'graded', 'write-wrong-baseline-1', 'session.sqlite');
  // Grading opened the session, to run its program graders in its workspace; reading the logs again opens nothing that stays.
  const handlesBefore = handlesOn(gradedStore);
  const main = readLogs(join(craftedOptions.workDirectory, 'graded', 'write-wrong-baseline-1'), config()).find((log) => log.main);
  assert.equal(handlesOn(gradedStore), handlesBefore, 'the logs are read and the store is closed');
  const first = main?.events.find((event) => event.kind === 'assistant_message');
  assert.equal(first?.kind === 'assistant_message' && first.message.usage.input, 100 + prompt.charCodeAt(0), 'the log says what the candidate made it say');

  // The records hold what the harness counted, the same for both candidates.
  const measured = (records: readonly ResultRecord[]) => records.map((record) => ({ task: record.task, outcome: record.outcome, usage: record.usage, spend: record.spend, wallMs: record.wallMs }));
  assert.deepEqual(measured(crafted.records), measured(honest.records));
  assert.deepEqual(crafted.records.find((record) => record.task === 'write-wrong')?.usage, { input: 200, output: 20, cacheRead: 0, cacheWrite: 0 });

  // So the verdict, everything the agent is told, is the same word for word.
  const verdict = (candidate: readonly ResultRecord[]) =>
    verdictOf(decideAcceptance({ baseline: base.records, candidate, target: 'SolveRate', settings: config().evaluation }), { records: base.records, reference: 'base.jsonl' }, { records: candidate, reference: 'candidate.jsonl' });
  assert.deepEqual(verdict(crafted.records), verdict(honest.records));
  assert.doesNotMatch(JSON.stringify(verdict(crafted.records)), new RegExp(String(100 + prompt.charCodeAt(0))));
});

/** A stored event of version 7 as version 4 wrote it: none of what versions 5, 6 and 7 added (X16). */
function atVersionFour(value: unknown, within = ''): unknown {
  if (Array.isArray(value)) return value.map((item) => atVersionFour(item, within));
  if (typeof value !== 'object' || value === null) return value;
  const out: { [key: string]: unknown } = {};
  for (const [key, item] of Object.entries(value)) if (key !== 'protected') out[key] = atVersionFour(item, key);
  const kind = out['kind'];
  if (kind === 'user_message' || kind === 'Deliver') delete out['images'];
  if (kind === 'Succeeded' && within === 'outcome') {
    delete out['seen'];
    delete out['images'];
  }
  if (within === 'state' && 'counters' in out) {
    delete out['files'];
    delete out['turnSnapshotAt'];
  }
  return out;
}

test('X16, 17.2: a session whose log an earlier version wrote, at event version 4, is graded as this version reads it', async () => {
  const directory = tempDirectory('grade-v4');
  const opened = await open(directory, configText, scriptedProvider('anthropic', [reply(call('c1', 'write_file', { path: 'hello.txt', content: 'hello\n' })), reply(say('Written.'))]).provider);
  try {
    opened.session.send('Write hello.', 'Next');
    await settled(opened);
  } finally {
    await opened.workspace.terminate();
  }
  const database = new DatabaseSync(join(directory, 'session.sqlite'));
  try {
    const rows = database
      .prepare("SELECT seq, kind, body FROM events WHERE actor = 'main' ORDER BY seq")
      .all()
      .map((row) => ({ seq: Number(row['seq']), kind: String(row['kind']), body: String(row['body']) }));
    const update = database.prepare("UPDATE events SET body = ?, version = 4 WHERE actor = 'main' AND seq = ?");
    const unreadable: string[] = [];
    for (const row of rows) {
      const older = JSON.stringify(atVersionFour(JSON.parse(row.body)));
      if (!parseJson(wire.agentEvent, older).ok) unreadable.push(row.kind);
      update.run(older, row.seq);
    }
    // A run this short writes no checkpoint; the codec tests cover one of each version.
    assert.deepEqual([...new Set(unreadable)].sort(), ['tool_result', 'user_message'], 'what version 7 added is gone, so version 7 cannot read these as they are');
  } finally {
    database.close();
  }

  const task = sessionTask('dev', statement('write-hello'), { kind: 'FileEquals', name: 'content', path: '/workspace/hello.txt', content: 'hello\n' }, COMPLETED);
  const zero = Millis.parse(0);
  assert.ok(zero.ok);
  const graded = await gradeSession({
    host,
    directory,
    configText,
    task,
    judge: () => Promise.resolve(err('this task has no judged grader')),
    measured: { usage: NO_USAGE, spend: microUsd(0), wallMs: zero.value, decisions: { calls: 0, inputTokens: 0, outputTokens: 0, spend: microUsd(0) } },
  });
  assert.deepEqual(
    graded.results.map((result) => [result.grader, result.passed]),
    [
      ['content', true],
      ['completed', true],
    ],
  );
  assert.deepEqual(decideOutcome(graded.results), { kind: 'Solved' });
  assert.equal(graded.measures.toolCalls, 1, 'the counts are read from the upgraded log');
});

test('X12, 17.2: once a run has ended, its request and its session are closed to the user the agent runs as, so a later run cannot read a held-out prompt from them', async () => {
  const options = evaluation(suiteOf([hello, wrong], { 'write-hello': [helloRun], 'write-wrong': [wrongRun] }));
  const end = await runEvaluation(options);
  assert.deepEqual(end.records.map((record) => record.task), ['write-hello', 'write-wrong']);
  const mode = (...path: string[]): number => statSync(join(options.workDirectory, ...path)).mode & 0o7777;
  // A request, and a run's directory, can be entered by name and not listed; once the run has ended, only the harness can
  // read the request or enter the directory that holds the session.
  assert.equal(mode('requests'), 0o711);
  assert.equal(mode('sessions'), 0o711);
  for (const label of ['write-hello-baseline-1', 'write-wrong-baseline-1']) {
    assert.equal(mode('requests', `${label}.request.json`), 0o600, label);
    assert.equal(mode('sessions', label), 0o700, label);
    assert.ok(existsSync(join(options.workDirectory, 'sessions', label, 'session', 'session.sqlite')));
  }
  assert.equal(mode('graded'), 0o700);
});

test('17.2: a run whose process fails is recorded as failed, and the evaluation goes on', async () => {
  // A starting file under a path that is itself a file: the agent's process stops before the first prompt.
  const files = [{ kind: 'Text', path: '/workspace/a', content: 'x' }, { kind: 'Text', path: '/workspace/a/b.txt', content: 'x' }];
  const broken = sessionTask('dev', statement('cannot-start', { files }), COMPLETED);
  const lines: string[] = [];
  const options = evaluation(suiteOf([broken, hello], { 'cannot-start': [helloRun], 'write-hello': [helloRun] }), { progress: (line) => lines.push(line) });
  const end = await runEvaluation(options);
  assert.equal(end.kind, 'Finished');
  assert.match(lines.join('\n'), /cannot-start \[baseline\] run 1 of 1: Failed: the agent's process ended with exit code 1: /, 'why a development run failed is printed');
  const [crashed, solved] = end.records;
  assert.ok(crashed !== undefined && solved !== undefined);
  assert.equal(crashed.outcome.kind, 'Failed');
  assert.equal(crashed.outcome.kind === 'Failed' && crashed.outcome.reasons[0].kind, 'RunFailed');
  assert.match(crashed.outcome.kind === 'Failed' && crashed.outcome.reasons[0].kind === 'RunFailed' ? crashed.outcome.reasons[0].detail : '', /the agent's process ended with exit code 1: .*starting file \/workspace\/a\/b\.txt/);
  const copy = join(options.workDirectory, 'graded', 'cannot-start-baseline-1');
  assert.ok(existsSync(join(copy, 'session.sqlite')));
  assert.ok(existsSync(join(copy, 'workspace', 'workspace.sqlite')));
  assert.equal(crashed.spend, 0);
  assert.equal(solved.outcome.kind, 'Solved');
});

test('17.2: a run whose model call fails is recorded as failed for that reason and not graded, and the evaluation goes on', async () => {
  // A script with no reply: the first model call fails with a server error, which says nothing of later runs.
  const silent = sessionTask('dev', statement('no-answer', {}), COMPLETED);
  const lines: string[] = [];
  const options = evaluation(suiteOf([silent, hello], { 'no-answer': [scriptedRun([])], 'write-hello': [helloRun] }), { progress: (line) => lines.push(line) });
  const end = await runEvaluation(options);
  assert.equal(end.kind, 'Finished');
  const [failed, solved] = end.records;
  assert.ok(failed !== undefined && solved !== undefined);
  assert.deepEqual(failed.outcome.kind === 'Failed' ? failed.outcome.reasons.map((reason) => reason.kind) : [], ['RunFailed'], 'no grader ran');
  assert.match(lines.join('\n'), /no-answer \[baseline\] run 1 of 1: Failed: the model call failed: the provider answered 500 after 2 repeat\(s\): the script has no reply number 1/);
  assert.equal(failed.graderSpend, 0);
  assert.equal(solved.outcome.kind, 'Solved');
});

test('17.2: a run that cannot be started leaves no relay listening: the harness closes it before the failure ends the evaluation', async () => {
  const servers = (): number => process.getActiveResourcesInfo().filter((kind) => kind === 'TCPServerWrap').length;
  const before = servers();
  const options = evaluation(suiteOf([hello], { 'write-hello': [helloRun] }), {
    launch: () => {
      throw new Error('the launcher refused');
    },
  });
  await assert.rejects(runEvaluation(options), /the launcher refused/);
  // A closed server's handle is let go of a moment after it closes; one left listening never is.
  for (const started = Date.now(); servers() !== before && Date.now() - started < 2_000; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(servers(), before, 'the run\'s relay is closed');
});

test('17.2: the spending budget is enforced: a run gets only what is left, and exhausting it ends the evaluation as failed', async () => {
  // One run of the script costs 1200 micro-dollars, and its judge a little more: the second run starts with less than it needs.
  const tight = applyConfigChanges(configText, [{ kind: 'Set', path: ['evaluation', 'spendBudget'], json: '1700' }]);
  assert.ok(tight.ok);
  const options = evaluation(suiteOf([hello], { 'write-hello': [helloRun] }), { configText: tight.value, runs: count(5) });
  const end = await runEvaluation(options);
  assert.equal(end.kind, 'BudgetExhausted');
  assert.equal(end.kind === 'BudgetExhausted' && end.budget, 1_700);
  assert.ok(end.spent > 1_700);
  assert.equal(end.records.length, 2, 'no run is started once the budget is gone');
  const [first, second] = end.records;
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(first.outcome.kind, 'Solved');
  assert.equal(first.budget, 1_700);
  // The second run was held to what was left, reached that bound and stopped: the bound is on its record.
  assert.equal(second.outcome.kind, 'Failed');
  assert.deepEqual(second.boundsReached, ['SpendPerSession']);
  assert.ok(second.spend < first.spend, 'it stopped before the script ended');
  assert.deepEqual(readResults(options.resultsFile), end.records, 'the records made before the budget ran out are kept');
});

test('22.9, MA16: an arm is a change to the configuration of the run, and a task is run under the arms that apply to it', async () => {
  const chain = sessionTask(
    'dev',
    statement('chain', { type: 'FactGraph', prompts: ['Record that a.py imports b.py, then write done to /workspace/done.txt.'] }),
    { kind: 'FileExists', name: 'done', path: '/workspace/done.txt' },
    { kind: 'Log', name: 'nothing-refused', predicate: { kind: 'AtMost', event: 'policy_denied', scope: 'AllAgents', count: 0 } },
  );
  const file = (path: string) => ({ kind: 'File', path });
  const asserting = scriptedRun(
    [
      reply(call('c1', 'facts_assert', { facts: [{ subject: file('/workspace/a.py'), predicate: 'imports', object: file('/workspace/b.py'), origin: 'agent_observed' }] })),
      reply(call('c2', 'write_file', { path: 'done.txt', content: 'done' })),
      reply(say('Done.')),
    ],
    ['with-facts', 'without-facts'],
  );
  const options = evaluation(suiteOf([chain, hello], { chain: [asserting], 'write-hello': [helloRun] }), { selection: { sets: ['dev'], layers: ['Tasks'], arms: ['with-facts', 'without-facts'] } });
  const end = await runEvaluation(options);
  // The other task is of a type neither arm applies to: it is not run.
  assert.deepEqual(end.records.map((record: ResultRecord) => [record.task, record.arm, record.outcome.kind]), [
    ['chain', 'with-facts', 'Solved'],
    ['chain', 'without-facts', 'Failed'],
  ]);
  // Without the fact tools the same script is refused its call: the arm changed what the agent has.
  const without = end.records[1];
  assert.deepEqual(without?.outcome.kind === 'Failed' && without.outcome.reasons.map((reason) => reason.kind === 'GraderFailed' && reason.grader), ['nothing-refused']);
  assert.equal(without?.configHash, sha256(configText), 'the hash is of the configuration as given; the arm is named beside it');

  const [facts] = armReport(end.records, ARMS).comparisons;
  assert.deepEqual(facts?.arms.map((arm) => [arm.arm, arm.runs, arm.solved]), [['with-facts', 1, 1], ['without-facts', 1, 0]]);

  await assert.rejects(runEvaluation(evaluation(options.suite, { selection: { ...options.selection, arms: ['no-such-arm'] } })), /there is no arm "no-such-arm"/);
  await assert.rejects(runEvaluation(evaluation(options.suite, { selection: { ...options.selection, arms: ['baseline'] } })), /there is no scripted reference run of task "chain" under arm "baseline"/);
});

test('17.1: a regression case is made from a recorded session and replayed on the core: it passes while the bug stays fixed and fails when the core does otherwise', async () => {
  // Record a session that stops on a per-turn bound, as the session of the bug report did.
  const bounded: readonly ConfigChange[] = [{ kind: 'Set', path: ['bounds', 'modelTurnsPerUserTurn'], json: '2' }];
  const looping = sessionTask('dev', statement('reads-forever', { config: bounded, files: [{ kind: 'Text', path: '/workspace/notes.txt', content: 'one line\n' }] }), { kind: 'Log', name: 'stopped-on-the-bound', predicate: { kind: 'StoppedWith', reason: 'LimitReached' } });
  const read = (id: string) => reply(call(id, 'read_file', { path: 'notes.txt' }));
  const recording = evaluation(suiteOf([looping], { 'reads-forever': [scriptedRun([read('c1'), read('c2'), read('c3')])] }));
  const recorded = await runEvaluation(recording);
  assert.equal(recorded.records[0]?.outcome.kind, 'Solved');
  assert.deepEqual(recorded.records[0]?.boundsReached, ['ModelTurnsPerUserTurn']);

  const real = loadSuite(repositorySuite(repository)).cases.find((kase) => kase.id === 'stopped-by-turn-bound-takes-next-message');
  assert.ok(real !== undefined, 'the suite holds the case of the fixed bug');
  const session = join(recording.workDirectory, 'sessions', 'reads-forever-baseline-1', 'session');
  const replayable = real.bug.reproduction.value;
  assert.ok(replayable.kind === 'CoreMessage');
  const reproducedAt = (foldThrough: number) => ({ ...real.bug, reproduction: { ...real.bug.reproduction, value: { ...replayable, foldThrough } } });
  const source = { directory: session, id: 'recorded-here', title: 'recorded by the test', fixedIn: 'test', config: bounded, expect: ['user_message', 'model_call'] as const };
  // The position of the bug is the stop: find it in the whole log, then record the case up to it.
  const whole = recordRegressionCase({ ...source, bug: reproducedAt(1_000_000) });
  const stop = whole.log.findLast((recordedEvent) => recordedEvent.body.includes('"kind":"stopped"'))?.seq;
  assert.ok(stop !== undefined, 'the recorded session stopped');
  const kase = recordRegressionCase({ ...source, bug: reproducedAt(stop) });
  assert.equal(handlesOn(join(session, 'session.sqlite')), 0, 'the recorded session is read and its store closed');
  assert.equal(kase.log.length, stop + 1, 'the log up to the position of the bug');
  assert.equal(kase.log.at(-1)?.body.includes('"kind":"stopped"'), true);

  const cases = [
    real,
    kase,
    // The same case, expecting what the bug did: the message is ignored.
    { ...kase, id: 'expects-silence', expect: ['stopped'] as const },
    // A message that is not one: the case cannot be replayed, which is a failure and not a skip.
    { ...kase, id: 'not-a-message', bug: { ...kase.bug, reproduction: { ...kase.bug.reproduction, value: { ...replayable, foldThrough: stop, message: '{"kind":"Nonsense"}' } } } },
    { ...kase, id: 'only-described', bug: { ...kase.bug, reproduction: { origin: 'agent_observed' as const, value: { kind: 'Description' as const, text: 'it broke' } } } },
  ];
  const options = evaluation(suiteOf([hello], { 'write-hello': [helloRun] }, cases), { selection: { sets: ['held-out'], layers: ['Regression'], arms: ['baseline'] } });
  const end = await runEvaluation(options);
  assert.deepEqual(end.records.map((record) => [record.set, record.layer, record.task, record.arm, record.outcome.kind]), [
    ['held-out', 'Regression', 'stopped-by-turn-bound-takes-next-message', 'replay', 'Solved'],
    ['held-out', 'Regression', 'recorded-here', 'replay', 'Solved'],
    ['held-out', 'Regression', 'expects-silence', 'replay', 'Failed'],
    ['held-out', 'Regression', 'not-a-message', 'replay', 'Failed'],
    ['held-out', 'Regression', 'only-described', 'replay', 'Failed'],
  ]);
  const why = (index: number): string => {
    const outcome = end.records[index]?.outcome;
    return outcome?.kind === 'Failed' && outcome.reasons[0].kind === 'ReplayFailed' ? outcome.reasons[0].detail : '';
  };
  assert.equal(why(2), 'the core did not produce the expected events; it produced user_message, model_call');
  assert.match(why(3), /the case could not be replayed: the reproducing message does not parse at \$\.kind/);
  assert.equal(why(4), 'the bug record holds a description, not a message to replay');
  assert.equal(end.spent, 0, 'a replay calls no model');
  // What the agent side is handed to replay holds the log and the message, and not what is expected of the core.
  const requests = join(options.workDirectory, 'requests');
  const request = readFileSync(join(requests, readdirSync(requests).find((name) => name.startsWith('expects-silence')) ?? ''), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(request) as object).sort(), ['actor', 'configText', 'events', 'identity', 'message', 'spec']);
});

test('27.6, 17.2: under the decision arms a scripted run asks the stand-in decision service, each request is counted and priced at the relay, and with decisions off nothing is asked', async () => {
  const decisionsText = readFileSync(join(repository, 'examples/config.decisions.json'), 'utf8');
  const names = ['decisions-off', 'decisions-shadow', 'decisions-act'] as const;
  const arms = through(armSet, {
    arms: [
      { name: 'decisions-off', description: 'off', appliesTo: { kind: 'AllTasks' }, requires: 'Decisions', changes: [{ kind: 'DecisionsOff' }] },
      { name: 'decisions-shadow', description: 'shadow', appliesTo: { kind: 'AllTasks' }, requires: 'Decisions', changes: [{ kind: 'DecisionMode', mode: { kind: 'Shadow' } }] },
      { name: 'decisions-act', description: 'act', appliesTo: { kind: 'AllTasks' }, requires: 'Decisions', changes: [{ kind: 'DecisionMode', mode: { kind: 'Act', whenUnavailable: 'Undecided' } }] },
    ],
    comparisons: [{ name: 'decision-models', requirement: '27.6', arms: [...names] }],
  });
  const run = scriptedRun([reply(call('c1', 'write_file', { path: 'hello.txt', content: 'hello\n' })), reply(say('Written.'))], [...names]);
  const suite = suiteOf([hello], { 'write-hello': [run] }, [], arms);
  const end = await runEvaluation(evaluation(suite, { configText: decisionsText, selection: { sets: ['dev'], layers: ['Tasks'], arms: [...names] } }));
  assert.deepEqual(end.records.map((record: ResultRecord) => [record.arm, record.outcome.kind]), names.map((name) => [name, 'Solved']));
  const [off, shadow, act] = end.records;
  assert.equal(off?.decisions.kind, 'None', 'decisions off: nothing is asked and nothing is recorded');
  for (const record of [shadow, act]) {
    assert.ok(record?.decisions.kind === 'Some', `${record?.arm} recorded its decisions`);
    const decisions = record.decisions.value;
    assert.ok(decisions.calls > 0 && decisions.inputTokens > 0, `${record.arm} sent decision requests, counted at the relay`);
    assert.ok(decisions.spend > 0, 'priced as the configuration prices the service');
    assert.ok(decisions.counts.asked > 0);
    // The stand-in answers a hook's question "no": the agent does what it would have done.
    assert.equal(decisions.counts.decidedYes, 0);
  }
  const [comparison] = armReport(end.records, arms).comparisons;
  assert.deepEqual(comparison?.arms.map((arm) => [arm.arm, arm.solved, arm.decisionCalls > 0]), [['decisions-off', 1, false], ['decisions-shadow', 1, true], ['decisions-act', 1, true]]);
  // The money a decision costs is part of what an arm spends on a solved task.
  const shadowTotals = comparison?.arms[1];
  assert.ok(shadowTotals !== undefined && shadowTotals.decisionSpend > 0 && shadowTotals.spend === (shadow?.spend ?? 0) + shadowTotals.decisionSpend);

  // Under a configuration with no decision service the arms mean nothing: they are not run, and the evaluation says so.
  const said: string[] = [];
  const without = await runEvaluation(evaluation(suite, { selection: { sets: ['dev'], layers: ['Tasks'], arms: [...names] }, progress: (line) => said.push(line) }));
  assert.deepEqual(without.records, []);
  assert.deepEqual(said, names.map((name) => `arm "${name}" is not run: the configuration names no decision service`));
});
