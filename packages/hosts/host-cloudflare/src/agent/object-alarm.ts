// The object's one alarm (7.3, 21.4). A Durable Object has a single alarm, and
// two kinds of wakeup need it: the session's timers (`alarmTimers`), and the
// deadline by which a socket that has not presented the token is closed. An
// alarm outlives the instance that set it; a timer in memory does not, and a
// hibernating socket stays open while the instance that would close it is
// evicted. So both are kept here, and the alarm is set to the earlier of them.
//
// What the session's timers want is known only to an instance that has the
// session open. One that has not keeps any alarm already set if it is
// earlier, since an earlier instance may have set it for the session, and
// never deletes it: the alarm opens the session, whose recovery sets its
// timers again from the log (K9), and this alarm with them.

import type { Observer } from '@fwa/runtime';
import type { DurableStorage } from '../platform/platform.ts';

type Alarms = Pick<DurableStorage, 'setAlarm' | 'getAlarm' | 'deleteAlarm'>;

function earliest(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

export class ObjectAlarm {
  readonly #storage: Alarms;
  readonly #log: Observer;
  /** The earliest of the session's timers, once this instance has the session open; until then, not known. */
  #session: { readonly known: false } | { readonly known: true; readonly at: number | undefined } = { known: false };
  /** The earliest deadline of a socket that has not presented the token. */
  #sockets: number | undefined;
  /** Each change is applied after the one before it, so that the last asked for is the one set. */
  #applying: Promise<void> = Promise.resolve();
  /** An alarm set for this time or before is the one that has fired: the platform deletes it once the handler returns. */
  #firedAt = Number.NEGATIVE_INFINITY;

  constructor(storage: Alarms, log: Observer) {
    this.#storage = storage;
    this.#log = log;
  }

  /** Called first in the alarm handler: the alarm that woke it is spent, whatever the storage still says of it. */
  fired(now: number): void {
    this.#firedAt = now;
  }

  /** The session's earliest timer, or none pending. Called only while the session is open in this instance. */
  session(at: number | undefined): Promise<void> {
    this.#session = { known: true, at };
    return this.#apply();
  }

  /** The earliest deadline of a socket waiting to present the token, or none. */
  sockets(at: number | undefined): Promise<void> {
    this.#sockets = at;
    return this.#apply();
  }

  #apply(): Promise<void> {
    this.#applying = this.#applying.then(() => this.#set()).catch((cause: unknown) => this.#log.error(`the alarm could not be set: ${cause instanceof Error ? cause.message : String(cause)}`));
    return this.#applying;
  }

  async #set(): Promise<void> {
    const stored = await this.#storage.getAlarm();
    const current = stored === null || stored <= this.#firedAt ? undefined : stored;
    const wanted = this.#session.known ? earliest(this.#session.at, this.#sockets) : earliest(current, this.#sockets);
    if (wanted === current) return;
    if (wanted === undefined) await this.#storage.deleteAlarm();
    else await this.#storage.setAlarm(wanted);
  }
}
