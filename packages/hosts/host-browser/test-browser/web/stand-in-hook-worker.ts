// The hook Worker as the hook Worker's tests build it (`hook-worker.test.ts`):
// the shipped one; or, at `hooks.js?stand-in=stuck`, one stuck in a hook named
// "stuck" where QuickJS's interrupt check does not reach, in a loop of its own
// code; or, at `hooks.js?stand-in=never-ready`, one that never says it is
// ready the first time its agent starts it, as one whose compile of QuickJS
// never settles would not, and that ticks on a broadcast channel while it
// waits, so the test can see whether it was ended. Started again, and in the
// stuck stand-in, any other hook is allowed.

import type { HookThreadMessage } from '@fwa/host-node/hook-queue';
import { startHookWorker } from '../../src/web/hook-worker.ts';
import { workerScope } from '../../src/web/worker-api.ts';

/** The channel the never-ready stand-in ticks on; `hook-worker-agent.ts` listens on it. */
const NEVER_READY_TICKS = 'fwa-hook-worker-never-ready';

const self = workerScope();

/** Allows every hook but one named "stuck", in which it loops. */
function allowing(): void {
  self.addEventListener('message', (event) => {
    const hook: unknown = typeof event.data === 'object' && event.data !== null ? Reflect.get(event.data, 'hook') : undefined;
    const id: unknown = typeof event.data === 'object' && event.data !== null ? Reflect.get(event.data, 'id') : undefined;
    // The start message names no hook.
    if (typeof hook !== 'string' || typeof id !== 'number') return;
    if (hook === 'stuck') for (;;);
    const allowed: HookThreadMessage = { kind: 'Answer', id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } } };
    self.postMessage(allowed);
  });
  const ready: HookThreadMessage = { kind: 'Ready' };
  self.postMessage(ready);
}

const standIn = new URL(self.location.href).searchParams.get('stand-in');
// `agent-hooks.ts` names each hook Worker it starts `hooks-<n>`, from 1.
const first = Reflect.get(globalThis, 'name') === 'hooks-1';

if (standIn === 'stuck') {
  allowing();
} else if (standIn === 'never-ready' && first) {
  const ticks = new BroadcastChannel(NEVER_READY_TICKS);
  setInterval(() => ticks.postMessage('tick'), 10);
} else if (standIn === 'never-ready') {
  allowing();
} else {
  startHookWorker();
}
