import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SCRIPTED_NOTE, armReport, armSet, armTotals, renderArmReport, renderTotals } from '../src/index.ts';
import { record, runsOf, through } from './eval-support.ts';

const arms = through(armSet, {
  arms: [
    { name: 'baseline', description: '', appliesTo: { kind: 'AllTasks' }, changes: [] },
    { name: 'with-facts', description: '', appliesTo: { kind: 'Types', types: ['FactGraph'] }, changes: [] },
    { name: 'without-facts', description: '', appliesTo: { kind: 'Types', types: ['FactGraph'] }, changes: [{ kind: 'RemoveTools', tools: ['facts_query'] }] },
    { name: 'single', description: '', appliesTo: { kind: 'Types', types: ['MultiAgent'] }, changes: [] },
    { name: 'delegated', description: '', appliesTo: { kind: 'Types', types: ['MultiAgent'] }, changes: [] },
    { name: 'workflow', description: '', appliesTo: { kind: 'Types', types: ['MultiAgent'] }, changes: [] },
  ],
  comparisons: [
    { name: 'fact-graph', requirement: 'M3 exit, 22.9', arms: ['with-facts', 'without-facts'] },
    { name: 'delegation', requirement: 'M4 exit, MA16', arms: ['single', 'delegated', 'workflow'] },
  ],
});

test('22.9, MA16: cost per solved task is reported for each arm of a comparison, failed runs paid for', () => {
  const records = [
    // With the fact graph: 3 runs, 2 solved, 900 micro-dollars in all. Without: 3 runs, 3 solved, 1500 in all.
    ...runsOf({ task: 'chain', arm: 'with-facts', spend: 300, tokens: 30, toolCalls: 4 }, 3, 2),
    ...runsOf({ task: 'chain', arm: 'without-facts', spend: 500, tokens: 70, toolCalls: 2 }, 3, 3),
    ...runsOf({ task: 'modules', arm: 'single', spend: 100, tokens: 10 }, 2, 2),
    ...runsOf({ task: 'modules', arm: 'delegated', spend: 400, tokens: 40 }, 2, 1),
    ...runsOf({ task: 'modules', arm: 'workflow', spend: 250, tokens: 25 }, 2, 0),
    ...runsOf({ task: 'other', arm: 'baseline' }, 2, 2),
  ];
  const report = armReport(records, arms);
  assert.equal(report.provider, 'Live');
  const [facts, delegation] = report.comparisons;
  assert.ok(facts !== undefined && delegation !== undefined);
  assert.deepEqual(facts.tasks, ['chain']);
  assert.deepEqual(facts.arms.map((arm) => [arm.arm, arm.runs, arm.solved, arm.costPerSolved, arm.tokensPerSolved, arm.toolCallsPerSolved]), [
    ['with-facts', 3, 2, { kind: 'Some', value: 450 }, { kind: 'Some', value: 45 }, { kind: 'Some', value: 6 }],
    ['without-facts', 3, 3, { kind: 'Some', value: 500 }, { kind: 'Some', value: 70 }, { kind: 'Some', value: 2 }],
  ]);
  assert.deepEqual(delegation.arms.map((arm) => [arm.arm, arm.solved, arm.costPerSolved]), [
    ['single', 2, { kind: 'Some', value: 100 }],
    ['delegated', 1, { kind: 'Some', value: 800 }],
    ['workflow', 0, { kind: 'None' }],
  ]);

  const text = renderArmReport(report);
  assert.match(text, /fact-graph \(M3 exit, 22\.9\), over 1 task\(s\): chain/);
  assert.match(text, /with-facts: solved 2 of 3; micro-dollars per solved task 450; tokens per solved task 45; tool calls per solved task 6/);
  assert.match(text, /delegation \(M4 exit, MA16\), over 1 task\(s\): modules/);
  assert.match(text, /workflow: solved 0 of 2; micro-dollars per solved task none solved/);
  assert.equal(text.includes(SCRIPTED_NOTE), false, 'live results carry no note');
  assert.equal(renderTotals(records), '10 of 14 run(s) solved; 5900 micro-dollars by the agent and 0 by graders; 2450 tokens');
});

test('22.9: an arm is compared only over the tasks every arm of the comparison ran', () => {
  const records = [
    ...runsOf({ task: 'chain', arm: 'with-facts', spend: 300 }, 1, 1),
    ...runsOf({ task: 'chain', arm: 'without-facts', spend: 500 }, 1, 1),
    // Only one arm ran this task: counting it would make that arm look dearer for having done more.
    ...runsOf({ task: 'graph', arm: 'with-facts', spend: 9_000 }, 1, 1),
  ];
  const [facts, delegation] = armReport(records, arms).comparisons;
  assert.deepEqual(facts?.tasks, ['chain']);
  assert.deepEqual(facts?.arms.map((arm) => arm.spend), [300, 500]);
  assert.deepEqual(delegation?.tasks, []);
  assert.match(renderArmReport(armReport(records, arms)), /delegation \(M4 exit, MA16\): no task was run under every arm of this comparison/);
});

test('22.9: a report over scripted runs says that its numbers are the scripts\' and measure nothing', () => {
  const records = [record({ task: 'chain', arm: 'with-facts', provider: 'Scripted' }), record({ task: 'chain', arm: 'without-facts', provider: 'Scripted' })];
  const report = armReport(records, arms);
  assert.equal(report.provider, 'Scripted');
  const text = renderArmReport(report);
  assert.ok(text.startsWith(SCRIPTED_NOTE));
  assert.match(SCRIPTED_NOTE, /those of the scripts and of this machine, not of a model/);
  // One scripted record among live ones is enough for the note.
  assert.equal(armReport([...records, record({ task: 'chain', arm: 'with-facts', run: 2 })], arms).provider, 'Scripted');
});

test('22.9: totals of an arm with no run have no cost per solved task', () => {
  assert.deepEqual(armTotals('nobody', []), { arm: 'nobody', runs: 0, solved: 0, spend: 0, tokens: 0, toolCalls: 0, wallMs: 0, costPerSolved: { kind: 'None' }, tokensPerSolved: { kind: 'None' }, toolCallsPerSolved: { kind: 'None' } });
});
