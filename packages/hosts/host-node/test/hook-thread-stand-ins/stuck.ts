// A hook thread that never answers a hook named "stuck", as one stuck where
// QuickJS's interrupt check does not reach would not; any other it allows.

import { parentPort } from 'node:worker_threads';
import type { HookRunMessage, HookThreadMessage } from '../../src/session/hook-thread.ts';

const port = parentPort;
if (port === null) throw new Error('started as a worker thread');
port.on('message', (message: HookRunMessage) => {
  if (message.hook === 'stuck') return;
  const reply: HookThreadMessage = { kind: 'Answer', id: message.id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } } };
  port.postMessage(reply);
});
const ready: HookThreadMessage = { kind: 'Ready' };
port.postMessage(ready);
