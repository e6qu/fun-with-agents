// The hook Worker as the hook Worker's tests build it (`hook-worker.test.ts`):
// the shipped one, or, at `hooks.js?stand-in=stuck`, one stuck in a hook named
// "stuck" where QuickJS's interrupt check does not reach, in a loop of its own
// code. Any other hook it allows.

import type { HookThreadMessage } from '@fwa/host-node/hook-queue';
import { startHookWorker } from '../../src/web/hook-worker.ts';
import { workerScope } from '../../src/web/worker-api.ts';

const self = workerScope();

if (new URL(self.location.href).searchParams.get('stand-in') === 'stuck') {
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
} else {
  startHookWorker();
}
