// A hook thread that, the first time it is started, never says it is ready, as
// one whose compile of QuickJS never settles would not; it counts on a timer
// while it waits, so the test can see whether it was ended. Started again, it
// says it is ready and allows every hook. `workerData.starts` is shared by
// every start: [how many threads were started, how many times the first ticked].

import { parentPort, workerData } from 'node:worker_threads';
import type { HookRunMessage, HookThreadMessage } from '../../src/session/hook-thread.ts';

const port = parentPort;
if (port === null) throw new Error('started as a worker thread');
const starts: unknown = Reflect.get(Object(workerData), 'starts');
if (!(starts instanceof Int32Array)) throw new Error('the stand-in is given `starts`, an Int32Array over shared memory');
if (Atomics.add(starts, 0, 1) === 0) {
  // A compile that never settles: the thread stays alive and answers nothing.
  setInterval(() => Atomics.add(starts, 1, 1), 10);
} else {
  port.on('message', (message: HookRunMessage) => {
    const reply: HookThreadMessage = { kind: 'Answer', id: message.id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } } };
    port.postMessage(reply);
  });
  const ready: HookThreadMessage = { kind: 'Ready' };
  port.postMessage(ready);
}
