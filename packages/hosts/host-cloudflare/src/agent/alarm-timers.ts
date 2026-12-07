// Wakeups on Cloudflare (7.3: "Wakeups: Alarms"). A timer is kept in memory
// while the object runs, and the object's alarm is set to the earliest one,
// so that an object the platform evicted or restarted is started again when
// a timer would have fired. Starting is recovery (K2): the session folds its
// log and sets its timers again from what the log says is pending (K9), so
// the alarm itself carries nothing but the time. The alarm is the object's
// one, shared with the sockets' deadlines (`ObjectAlarm`).

import { Millis } from '@fwa/core';
import type { Timers } from '@fwa/ports';
import type { ObjectAlarm } from './object-alarm.ts';

function now(): Millis {
  const value = Date.now();
  if (Millis.is(value)) return value;
  throw new Error('the system clock returned a time before 1970');
}

export function alarmTimers(alarm: ObjectAlarm): Timers {
  const due = new Map<number, number>();
  let next = 0;
  let armed: number | undefined;
  // The alarm says why it could not be set, and is tried again at the next change.
  const arm = (): void => {
    const earliest = due.size === 0 ? undefined : Math.min(...due.values());
    if (earliest === armed) return;
    armed = earliest;
    void alarm.session(earliest);
  };
  return {
    now,
    after: (delayMs, fire) => {
      const id = next++;
      due.set(id, Date.now() + delayMs);
      arm();
      const handle = setTimeout(() => {
        due.delete(id);
        arm();
        fire();
      }, delayMs);
      return () => {
        clearTimeout(handle);
        due.delete(id);
        arm();
      };
    },
  };
}
