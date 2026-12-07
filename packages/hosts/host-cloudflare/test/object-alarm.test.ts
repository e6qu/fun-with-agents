// The agent object's one alarm (7.3, 21.4): the session's timers and the
// sockets' deadlines to present the token share it. Checked against a store
// that keeps the alarm as the platform does: one time, or none.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consoleTelemetry, observer } from '@fwa/runtime';
import { ObjectAlarm } from '../src/agent/object-alarm.ts';

function store(initial: number | null): { alarm: number | null; readonly setAlarm: (at: number) => Promise<void>; readonly getAlarm: () => Promise<number | null>; readonly deleteAlarm: () => Promise<void> } {
  const kept = {
    alarm: initial,
    setAlarm: async (at: number): Promise<void> => {
      kept.alarm = at;
    },
    getAlarm: async (): Promise<number | null> => kept.alarm,
    deleteAlarm: async (): Promise<void> => {
      kept.alarm = null;
    },
  };
  return kept;
}

const log = observer(consoleTelemetry(console, 1), 'host', Date.now);

test('21.4 on Cloudflare: a socket\'s deadline sets the alarm, which outlives the instance; an instance without the session keeps an earlier alarm and deletes none', async () => {
  // A new instance, after an earlier one set the alarm for the session's timer at 5000.
  const kept = store(5_000);
  const alarm = new ObjectAlarm(kept, log);
  await alarm.sockets(3_000);
  assert.equal(kept.alarm, 3_000, 'an earlier deadline takes the alarm; the alarm opens the session, which sets its timers again');
  const later = store(5_000);
  await new ObjectAlarm(later, log).sockets(9_000);
  assert.equal(later.alarm, 5_000, 'what the session may have set is not put off');
  const none = store(5_000);
  await new ObjectAlarm(none, log).sockets(undefined);
  assert.equal(none.alarm, 5_000, 'an alarm this instance cannot account for is never deleted');
  const empty = store(null);
  await new ObjectAlarm(empty, log).sockets(4_000);
  assert.equal(empty.alarm, 4_000);
});

test('7.3, 21.4 on Cloudflare: with the session open, the alarm is the earlier of its timers and the sockets\' deadlines, and none when neither waits', async () => {
  const kept = store(null);
  const alarm = new ObjectAlarm(kept, log);
  await alarm.session(8_000);
  assert.equal(kept.alarm, 8_000);
  await alarm.sockets(6_000);
  assert.equal(kept.alarm, 6_000);
  // The socket presented the token: the session's timer is next.
  await alarm.sockets(undefined);
  assert.equal(kept.alarm, 8_000);
  await alarm.session(undefined);
  assert.equal(kept.alarm, null, 'nothing waits, so nothing wakes the object');
});

test('7.3, 21.4 on Cloudflare: in the alarm handler the alarm that fired is spent, so the next deadline is set even when the store still names it', async () => {
  // The platform may still report the alarm that is firing, and deletes it once the handler returns.
  const kept = store(3_000);
  const alarm = new ObjectAlarm(kept, log);
  alarm.fired(3_000);
  await alarm.sockets(13_000);
  assert.equal(kept.alarm, 13_000);
  const open = store(3_000);
  const withSession = new ObjectAlarm(open, log);
  withSession.fired(3_000);
  await withSession.session(20_000);
  assert.equal(open.alarm, 20_000);
});

test('7.3 on Cloudflare: changes asked for one after another are applied in order, and the last one holds', async () => {
  const kept = store(null);
  const alarm = new ObjectAlarm(kept, log);
  const asked = [alarm.session(9_000), alarm.sockets(2_000), alarm.sockets(undefined), alarm.session(7_000)];
  await Promise.all(asked);
  assert.equal(kept.alarm, 7_000);
});
