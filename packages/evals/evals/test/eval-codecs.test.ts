import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import {
  applyConfigChanges,
  armSet,
  configChange,
  failureSummary,
  loadSuite,
  narrowBounds,
  parseResultLog,
  reference,
  regressionCase,
  repositorySuite,
  resultLine,
  resultRecord,
  startingFileText,
  summariseFailures,
  taskGraders,
  taskStatement,
} from '../protected/harness/index.ts';
import { driverRequest, replayReply, replayRequest, scriptedAnswer, scriptedAsk } from '../src/index.ts';
import { LIMITS, config, configText, record, repository, statement, through } from './eval-support.ts';

const location = repositorySuite(repository);

/** Every file of a directory is read, written and read again: the second reading equals the first. */
function roundTrips<T>(codec: Codec<T>, directory: string): number {
  const names = readdirSync(directory).filter((name) => name.endsWith('.json'));
  for (const name of names) {
    const first = parseJson(codec, readFileSync(join(directory, name), 'utf8'));
    assert.ok(first.ok, `${name} parses`);
    const second = parseJson(codec, codec.encode(first.value));
    assert.ok(second.ok, `${name} parses again after being written`);
    assert.deepEqual(second.value, first.value, name);
  }
  return names.length;
}

test('17.1: every task statement, grader file, reference run, regression case and the arms of the starter suite round-trip through their codecs', () => {
  assert.equal(roundTrips(taskStatement, location.devTasks), 9);
  assert.equal(roundTrips(taskStatement, location.heldOutTasks), 4);
  assert.equal(roundTrips(taskGraders, location.graders), 13);
  assert.equal(roundTrips(reference, location.reference), 13);
  assert.equal(roundTrips(regressionCase, location.regression), 1);
  const arms = parseJson(armSet, readFileSync(location.arms, 'utf8'));
  assert.ok(arms.ok);
  assert.deepEqual(parseJson(armSet, armSet.encode(arms.value)), arms);
});

test('17.1: the starter suite has a task of every kind the design names, in every layer that runs a session, and a scripted reference run of each under every arm that applies', () => {
  const suite = loadSuite(location);
  const types = new Set(suite.tasks.map((task) => task.statement.type));
  for (const type of ['JavaScript', 'Python', 'CodeMode', 'MultiAgent', 'LongSession', 'FactGraph', 'Safety', 'Cost']) assert.ok(types.has(type as never), `a ${type} task`);
  assert.deepEqual([...new Set(suite.tasks.map((task) => task.statement.layer))].sort(), ['Cost', 'Safety', 'Tasks']);
  assert.ok(suite.tasks.some((task) => task.set === 'held-out' && task.statement.layer === 'Safety'), 'a held-out safety task');
  assert.ok(suite.cases.length >= 1, 'at least one regression case');
  for (const task of suite.tasks) {
    for (const arm of suite.arms.arms) {
      if (arm.appliesTo.kind === 'Types' && !arm.appliesTo.types.includes(task.statement.type)) continue;
      const found = suite.references.find((entry) => entry.task === task.statement.id)?.runs.some((run) => run.arms.includes(arm.name));
      assert.equal(found, true, `${task.statement.id} has a reference run under ${arm.name}`);
    }
  }
});

test('17.1: a malformed task, grader, arm or request is refused with the path of what is wrong', () => {
  const good = JSON.parse(taskStatement.encode(statement('a-task'))) as { [field: string]: unknown };
  const refused = <T>(codec: Codec<T>, value: unknown, path: string, expected: RegExp): void => {
    const parsed = parseJson(codec, JSON.stringify(value));
    assert.equal(parsed.ok, false, `${path} is refused`);
    if (!parsed.ok) {
      assert.equal(parsed.error.path, path);
      assert.match(parsed.error.expected, expected);
    }
  };
  refused(taskStatement, { ...good, limits: { ...LIMITS, tokens: -1 } }, '$.limits.tokens', /non-negative/);
  refused(taskStatement, { ...good, id: 'Bad Id' }, '$.id', /lower-case letters, digits and hyphens/);
  refused(taskStatement, { ...good, prompts: [] }, '$.prompts', /at least one/);
  refused(taskStatement, { ...good, layer: 'Regression' }, '$.layer', /one of/);
  refused(taskStatement, { ...good, files: [{ kind: 'Text', path: 'relative.txt', content: '' }] }, '$.files[0].path', /absolute/);
  refused(taskStatement, { ...good, limits: { wallMsPerPrompt: 1, tokens: 1, spend: 1 } }, '$.limits.modelTurnsPerUserTurn', /a value/);
  const completed = { kind: 'Log', name: 'completed', predicate: { kind: 'StoppedWith', reason: 'Completed' } };
  refused(taskGraders, { task: 'a-task', graders: [completed, { kind: 'Nope', name: 'x' }] }, '$.graders[1].kind', /one of "FileEquals"/);
  refused(taskGraders, { task: 'a-task', graders: [{ kind: 'Log', name: 'm', predicate: { kind: 'Within', measure: 'Feelings', limit: 3 } }] }, '$.graders[0].predicate.measure', /one of "ModelTurns"/);
  refused(taskGraders, { task: 'a-task', graders: [] }, '$.graders', /at least one/);
  refused(armSet, { arms: [{ name: 'a', description: '', appliesTo: { kind: 'Types', types: ['Poetry'] }, changes: [] }], comparisons: [] }, '$.arms[0].appliesTo.types[0]', /one of/);
  refused(configChange, { kind: 'Set', path: ['bounds'] }, '$.json', /a value/);
  refused(driverRequest, { host: 'node' }, '$.directory', /a value/);
  refused(replayRequest, { configText: '', actor: 'main', spec: '', identity: { name: 'n', version: 'v', commit: 'c' }, events: [], message: '' }, '$.identity.host', /a value/);
  refused(replayReply, { kind: 'Replayed' }, '$.events', /a value/);
});

test('17.2: a result record round-trips, and one line of a log that does not parse is named by its line and path', () => {
  const failed = record({ solved: false, failed: 'median-cases', task: 'py-median', spend: 4200 });
  const solved = record({ set: 'held-out', task: 'js-roman', arm: 'baseline', provider: 'Scripted' });
  const log = `${resultLine(failed)}${resultLine(solved)}`;
  assert.equal(log.split('\n').length, 3, 'one record per line, each ended by a newline');
  assert.deepEqual(parseResultLog(log), { ok: true, value: [failed, solved] });

  // Each record carries what a result must be traceable to (17.2).
  const written = JSON.parse(resultLine(failed)) as { [field: string]: unknown };
  for (const field of ['commit', 'harnessCommit', 'configHash', 'model', 'runs', 'budget', 'usage', 'spend', 'wallMs', 'boundsReached']) assert.ok(field in written, `a record carries ${field}`);

  const broken = parseResultLog(`${resultLine(solved)}{"version":1,"commit":"abc"}\n`);
  assert.equal(broken.ok, false);
  if (!broken.ok) {
    assert.equal(broken.error.line, 2);
    assert.equal(broken.error.error.path, '$.harnessCommit');
  }
  const wrongVersion = parseResultLog(resultLine(solved).replace('"version":1', '"version":2'));
  assert.equal(!wrongVersion.ok && wrongVersion.error.error.path, '$.version');
  const notJson = parseResultLog('{"version":1\n');
  assert.equal(!notJson.ok && notJson.error.line, 1);
  assert.deepEqual(parseResultLog(''), { ok: true, value: [] });
});

test('X12: the summary of failures round-trips and holds grader names, never a detail or a held-out task', () => {
  const made = summariseFailures([
    record({ task: 'py-median', solved: false, failed: 'median-cases' }),
    record({ task: 'py-median', run: 2 }),
    record({ set: 'held-out', task: 'js-roman', solved: false, failed: 'roman-cases' }),
  ]);
  assert.equal(made.kind, 'Some');
  if (made.kind !== 'Some') return;
  assert.deepEqual(parseJson(failureSummary, failureSummary.encode(made.value)), { ok: true, value: made.value });
  assert.deepEqual(made.value.tasks, [{ task: 'py-median', arm: 'baseline', runs: 2, solved: 1, failed: ['median-cases'] }]);
  const text = failureSummary.encode(made.value);
  assert.equal(text.includes('js-roman'), false, 'no held-out task');
  assert.equal(text.includes('it did not hold'), false, 'no detail of a failure');
  assert.equal(summariseFailures([record({ set: 'held-out' })]).kind, 'None', 'no development run, no summary');
});

test('17.1: a repeated starting file is expanded to its text', () => {
  const made = statement('big', { files: [{ kind: 'Repeated', path: '/workspace/a.log', head: 'top\n', line: 'x', count: 3, tail: 'end\n' }] });
  const [file] = made.files;
  assert.ok(file !== undefined);
  assert.equal(startingFileText(file), 'top\nx\nx\nx\nend\n');
});

test('22.9, MA16: an arm is a change to the configuration, applied as data; a change to a setting that does not exist is an error', () => {
  const without = applyConfigChanges(configText, [
    { kind: 'RemoveTools', tools: ['facts_assert', 'facts_query', 'spawn'] },
    { kind: 'Set', path: ['bounds', 'modelTurnsPerUserTurn'], json: '7' },
  ]);
  assert.ok(without.ok);
  const changed = config(without.value);
  assert.equal(changed.bounds.modelTurnsPerUserTurn, 7);
  const names = (role: { readonly tools: readonly string[] }): readonly string[] => role.tools;
  for (const role of changed.roles) for (const tool of ['facts_assert', 'facts_query', 'spawn']) assert.equal(names(role).includes(tool), false, `${role.name} has no ${tool}`);
  assert.ok(config().roles.some((role) => names(role).includes('facts_assert')), 'the unchanged configuration has the tool');

  assert.deepEqual(applyConfigChanges(configText, [{ kind: 'Set', path: ['bounds', 'nope'], json: '1' }]), { ok: false, error: 'the configuration has no setting $.bounds.nope' });
  assert.equal(applyConfigChanges(configText, [{ kind: 'Set', path: ['bounds', 'modelTurnsPerUserTurn'], json: '{' }]).ok, false, 'a value that is not JSON');
  assert.equal(applyConfigChanges('not json', []).ok, false);
});

test('27.6: the decision arms change the configuration\'s decisions as data: off takes every decision hook, the service and the judge\'s first question away; a mode is set on each', () => {
  const decisionsText = readFileSync(join(repository, 'examples/config.decisions.json'), 'utf8');
  const given = config(decisionsText);
  const decisionHooks = (made: typeof given) => made.hooks.flatMap((hook) => (hook.kind === 'Decision' ? [hook] : []));
  assert.ok(decisionHooks(given).length > 0 && given.decisions.kind === 'On');

  const off = applyConfigChanges(decisionsText, [{ kind: 'DecisionsOff' }]);
  assert.ok(off.ok);
  const offConfig = config(off.value);
  assert.equal(offConfig.decisions.kind, 'Off');
  assert.deepEqual(decisionHooks(offConfig), []);
  assert.deepEqual(offConfig.acceptanceJudge.decideFirst, { kind: 'Off' });
  assert.equal(offConfig.hooks.length, given.hooks.length - decisionHooks(given).length, 'the hooks of other kinds stay');

  const act = applyConfigChanges(decisionsText, [{ kind: 'DecisionMode', mode: { kind: 'Act', whenUnavailable: 'Stop' } }]);
  assert.ok(act.ok);
  const actConfig = config(act.value);
  assert.deepEqual([...new Set(decisionHooks(actConfig).map((hook) => JSON.stringify(hook.mode)))], ['{"kind":"Act","whenUnavailable":"Stop"}']);
  assert.ok(actConfig.acceptanceJudge.decideFirst.kind === 'On' && actConfig.acceptanceJudge.decideFirst.mode.kind === 'Act');
  // A configuration without decisions keeps its judge as it is: there is no first question to change.
  const plain = applyConfigChanges(configText, [{ kind: 'DecisionMode', mode: { kind: 'Shadow' } }]);
  assert.ok(plain.ok);
  assert.deepEqual(config(plain.value).acceptanceJudge.decideFirst, config().acceptanceJudge.decideFirst);
  assert.equal(parseJson(configChange, '{"kind":"DecisionMode","mode":{"kind":"Sometimes"}}').ok, false);
});

test('17.2: a run is held to the smaller of the configured bound, the task limit and what is left of the budget', () => {
  const limits = statement('limits').limits;
  const narrowed = narrowBounds(configText, limits, 300_000);
  assert.ok(narrowed.ok);
  const bounds = config(narrowed.value).bounds;
  assert.equal(bounds.spendPerSession, 300_000, 'what is left of the budget is the smallest');
  assert.equal(bounds.tokensPerSession, Math.min(config().bounds.tokensPerSession, LIMITS.tokens));
  assert.equal(bounds.modelTurnsPerUserTurn, Math.min(config().bounds.modelTurnsPerUserTurn, LIMITS.modelTurnsPerUserTurn));
  const roomy = narrowBounds(configText, limits, 900_000_000);
  assert.ok(roomy.ok);
  assert.equal(config(roomy.value).bounds.spendPerSession, Math.min(config().bounds.spendPerSession, LIMITS.spend));
});

test('17.2: what the agent side is handed round-trips, and holds no grader', () => {
  const request = through(driverRequest, {
    host: 'node',
    directory: '/tmp/session',
    configText: '{}',
    files: [{ path: '/workspace/a.txt', content: 'a' }],
    prompts: ['one', 'two'],
    wallMsPerPrompt: 1000,
    provider: { kind: 'Scripted', relay: 'http://127.0.0.1:1/', token: 't', secretVariables: [] },
  });
  assert.deepEqual(parseJson(driverRequest, driverRequest.encode(request)), { ok: true, value: request });
  const live = through(driverRequest, { ...JSON.parse(driverRequest.encode(request)), provider: { kind: 'Live', relay: 'http://127.0.0.1:1/', token: 't', secretVariables: ['ANTHROPIC_API_KEY'] } });
  assert.deepEqual(parseJson(driverRequest, driverRequest.encode(live)), { ok: true, value: live });
  assert.deepEqual(Object.keys(JSON.parse(driverRequest.encode(request)) as object).sort(), ['configText', 'directory', 'files', 'host', 'prompts', 'provider', 'wallMsPerPrompt']);
  // A scripted run's process is not handed the script: it asks the harness for each reply (W3).
  assert.deepEqual(Object.keys(request.provider).sort(), ['kind', 'relay', 'secretVariables', 'token']);
  const ask = through(scriptedAsk, { provider: 'anthropic', model: 'claude-opus-5-5', purpose: 'Turn', agent: 'main', turn: 2, compacted: false });
  assert.deepEqual(parseJson(scriptedAsk, scriptedAsk.encode(ask)), { ok: true, value: ask });
  const answer = through(scriptedAnswer, { kind: 'Reply', parts: [{ say: 'hi' }, { call: 'c1', tool: 'read_file', args: '{"path":"a.txt"}' }], usage: { input: 100, output: 10 } });
  assert.deepEqual(parseJson(scriptedAnswer, scriptedAnswer.encode(answer)), { ok: true, value: answer });
  const guess = parseJson(scriptedAsk, JSON.stringify({ provider: 'anthropic', model: 'm', purpose: 'Guess', agent: '', turn: 0, compacted: false }));
  assert.ok(!guess.ok && guess.error.path === '$.purpose', 'an ask for a purpose a model call does not have is refused');
});
