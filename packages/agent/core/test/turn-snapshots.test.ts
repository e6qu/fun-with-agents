// When a root agent snapshots its workspace as a turn opens (30.4,
// `project.turnSnapshots`), and how its turns are listed from the log.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listTurns, makeAgent, none, some, turnSnapshotDue } from '../src/index.ts';
import type { AgentState, TurnSnapshots } from '../src/index.ts';
import { Driver, actorId, layer, millis, parameters, text, use, write } from './support.ts';

const RETENTION = { keepRecent: 2, olderEveryMs: 60_000, maxBytes: 1_000_000 };

/** One turn of a driver: the user's message at `at`, its snapshot answered when one is asked, and the model's answer. */
function turn(driver: Driver, at: number, words: string, sealed: string, opened: string): boolean {
  driver.now = at - 10;
  const asked = driver.user(words);
  const snapshot = asked.effects.find((effect) => effect.body.kind === 'WorkspaceOp');
  if (snapshot !== undefined) driver.fs(snapshot.id, { kind: 'Snapshotted', sealed: layer(sealed), opened: layer(opened) });
  driver.reply([text('done')]);
  return snapshot !== undefined;
}

function replay(driver: Driver): AgentState {
  const actor = makeAgent(driver.params, millis(0));
  return driver.log.reduce<AgentState>((state, event) => actor.apply(state, event), actor.initial);
}

test('30.4: turnSnapshotDue takes a snapshot never when Off, at every turn when EachTurn, and when Interval has passed since the last', () => {
  const interval: TurnSnapshots = { kind: 'Interval', minIntervalMs: 1_000 };
  assert.equal(turnSnapshotDue({ kind: 'Off' }, millis(5_000), none), false);
  assert.equal(turnSnapshotDue({ kind: 'EachTurn' }, millis(5_000), some(millis(4_999))), true);
  assert.equal(turnSnapshotDue(interval, millis(5_000), none), true);
  assert.equal(turnSnapshotDue(interval, millis(5_000), some(millis(4_001))), false);
  assert.equal(turnSnapshotDue(interval, millis(5_000), some(millis(4_000))), true);
});

test('30.4: with EachTurn every turn opens with a retained snapshot that carries project.retention', () => {
  const driver = new Driver(parameters({ turnSnapshots: { kind: 'EachTurn' }, retention: RETENTION }));
  const first = driver.user('one');
  assert.deepEqual(first.events.map((event) => event.kind), ['user_message', 'tool_call']);
  const op = driver.last('WorkspaceOp');
  assert.ok(op.body.kind === 'WorkspaceOp' && op.body.op.kind === 'Fs');
  assert.deepEqual(op.body.op.request, { kind: 'SnapshotRetained', layer: layer('L1'), label: 'turn 1', key: op.id, retention: RETENTION });
  driver.fs(op.id, { kind: 'Snapshotted', sealed: layer('S1'), opened: layer('L1') });
  driver.reply([text('done')]);
  assert.equal(turn(driver, 2_000, 'two', 'S2', 'L2'), true);
});

test('8.6, 30.4: a turn snapshot left unanswered by a restart is asked again as it was asked, retained under its key', () => {
  const driver = new Driver(parameters({ turnSnapshots: { kind: 'EachTurn' }, retention: RETENTION }));
  driver.user('one');
  const asked = driver.last('WorkspaceOp');
  const revived = new Driver(driver.params);
  revived.state = replay(driver);
  const again = revived.send({ kind: 'Resumed', at: millis(9_000), unanswered: [asked.id] });
  assert.deepEqual(again.events, []);
  assert.deepEqual(again.effects, [asked]);
});

test('30.4: with Off no turn is snapshotted, and every turn is still listed, with no snapshot to go back to', () => {
  const driver = new Driver(parameters({ turnSnapshots: { kind: 'Off' }, retention: RETENTION }));
  assert.equal(turn(driver, 1_000, 'one', 'S1', 'L1'), false);
  assert.equal(turn(driver, 2_000, 'two', 'S2', 'L2'), false);
  const turns = listTurns(driver.log);
  assert.deepEqual(
    turns.map((record) => [record.turn, record.opening, record.start.kind, record.state]),
    [
      [1, 'one', 'None', 'Kept'],
      [2, 'two', 'None', 'Kept'],
    ],
  );
});

test('30.4: Interval snapshots a turn by the logged time of its opening message, and the log replays to the same decisions', () => {
  const driver = new Driver(parameters({ turnSnapshots: { kind: 'Interval', minIntervalMs: 60_000 }, retention: RETENTION }));
  assert.equal(turn(driver, 1_000, 'one', 'S1', 'L1'), true);
  // The model's answer and the snapshot come later than the message; only the message's time counts.
  assert.equal(turn(driver, 30_000, 'two', 'S2', 'L2'), false);
  assert.equal(turn(driver, 60_990, 'three', 'S3', 'L3'), false);
  assert.equal(turn(driver, 61_010, 'four', 'S4', 'L4'), true);
  assert.equal(turn(driver, 70_000, 'five', 'S5', 'L5'), false);

  // Replayed from the log, with no clock, the state is the one the agent reached.
  const replayed = replay(driver);
  assert.deepEqual(replayed, driver.state);
  const snapshots = driver.log.filter((event) => event.kind === 'tool_call' && event.ref.kind === 'System' && event.ref.purpose === 'TurnSnapshot');
  assert.deepEqual(replayed.turnSnapshotAt, some(snapshots[snapshots.length - 1]?.at));

  const turns = listTurns(driver.log);
  assert.deepEqual(
    turns.map((record) => [record.turn, record.start.kind === 'Some' ? record.start.value : '-', record.through]),
    [
      [1, 'S1', 3],
      [2, '-', 2],
      [3, '-', 3],
      [4, 'S4', 5],
      [5, '-', 5],
    ],
  );
  // Turn 1's changes run up to the layer sealed as turn 4 opened: turns 2 and 3 are counted in with it.
  assert.deepEqual(turns[0]?.end, { kind: 'Sealed', layer: layer('S4') });
  assert.deepEqual(turns[3]?.end, { kind: 'Current' });
});

test('30.4: the turns listed from a log are the turns the agent counted: late input and a message during a model switch', () => {
  const late = new Driver(parameters());
  late.user('first');
  late.user('second, sent while the model is thinking');
  late.reply([text('answer to first')]);
  late.reply([text('answer to second')]);
  late.user('third');
  late.reply([text('answer to third')]);
  assert.deepEqual(listTurns(late.log).map((record) => record.opening), ['first', 'third']);
  assert.equal(listTurns(late.log).length, late.state.counters.userTurns);

  const switching = new Driver(parameters());
  switching.user('one');
  switching.reply([text('done')]);
  switching.send({ kind: 'ModelChanged', at: switching.at(), model: { ...switching.state.model } });
  switching.user('two');
  switching.user('three, while the summary is still written');
  switching.reply([text('summary of one')]);
  switching.reply([text('answer')]);
  assert.deepEqual(listTurns(switching.log).map((record) => record.opening), ['one', 'two']);
  assert.equal(listTurns(switching.log).length, switching.state.counters.userTurns);

  const stopped = new Driver(parameters());
  stopped.user('go');
  stopped.send({ kind: 'StopRequested', at: stopped.at() });
  stopped.send({ kind: 'Mail', at: stopped.at(), from: actorId('main.9'), body: { kind: 'Text', text: 'hello' } });
  stopped.user('again');
  assert.deepEqual(listTurns(stopped.log).map((record) => record.opening), ['go', 'again']);
  assert.equal(listTurns(stopped.log).length, stopped.state.counters.userTurns);
});

test('30.4, K4: a stop while a turn\'s snapshot is taken leaves the agent on the layer the snapshot opened, not on the one it sealed, so later turns can write', () => {
  const driver = new Driver(parameters({ turnSnapshots: { kind: 'EachTurn' }, retention: RETENTION }));
  driver.user('one');
  const first = driver.last('WorkspaceOp');
  driver.send({ kind: 'StopRequested', at: driver.at() });
  driver.user('two');
  const second = driver.last('WorkspaceOp');
  assert.ok(second.body.kind === 'WorkspaceOp' && second.body.op.kind === 'Fs' && second.body.op.request.kind === 'SnapshotRetained');
  assert.deepEqual(second.body.op.request.layer, layer('L1'));

  // The workspace took the first snapshot all the same: it sealed L1 and opened L2, and says so after the stop.
  const late = driver.fs(first.id, { kind: 'Snapshotted', sealed: layer('L1'), opened: layer('L2') });
  assert.deepEqual(late.events.map((event) => event.kind), ['layer_changed', 'error']);
  assert.deepEqual(driver.state.layer, layer('L2'));
  // The second turn's snapshot was of the layer the first sealed, and is refused.
  driver.fs(second.id, { kind: 'FsFailed', error: { kind: 'LayerSealed', layer: layer('L1') } }, 'layer is sealed: L1');
  const writing = driver.reply([use('w', write('/workspace/a.txt', 'x'))]);
  const op = writing.effects.find((effect) => effect.body.kind === 'WorkspaceOp');
  assert.ok(op?.body.kind === 'WorkspaceOp' && op.body.op.kind === 'Fs' && op.body.op.request.kind === 'Write', JSON.stringify(writing.effects));
  assert.deepEqual(op.body.op.request.layer, layer('L2'));
  // Turn two opened on what L1 holds: nothing was written between the stop and its opening.
  assert.deepEqual(listTurns(driver.log).map((record) => record.start), [none, some(layer('L1'))]);
});
