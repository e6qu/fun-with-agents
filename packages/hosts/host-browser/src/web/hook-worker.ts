// The hook Worker (H3, 7.3): program hooks run here, in a Worker the agent's
// Worker starts on the app origin, so that a hook that runs to its deadline
// holds nothing of the agent's: not what the page sends it, not its timers,
// not the realm's answers. It is started with QuickJS, compiles it once, says
// it is ready, and then runs each hook it is sent, one at a time, in a fresh
// instance under the hook's deadline. It fetches nothing; `fwa-browser serve`
// gives its script a policy that forbids every connection.
//
// The queue it serves, and what a Worker that fails or sticks is answered, are
// those of the Node host's hook thread (`@fwa/host-node/hook-queue`).

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { answerHookRun } from '@fwa/host-node/hook-queue';
import type { HookProgramOptions, HookRunMessage, HookThreadMessage } from '@fwa/host-node/hook-queue';
import { compileQuickJsNow } from '@fwa/wasm-tools';
import { readHookWorkerStart } from '../messages/messages.ts';
import { workerScope } from './worker-api.ts';

/** Serves hooks in this Worker. */
export function startHookWorker(): void {
  const self = workerScope();
  let program: Option<HookProgramOptions> = none;
  self.addEventListener('message', (event) => {
    if (program.kind === 'Some') {
      // From the agent's Worker, which started this one, as its `HookQueue` made it.
      self.postMessage(answerHookRun(program.value, event.data as HookRunMessage));
      return;
    }
    const start = readHookWorkerStart(event.data);
    // Thrown, it reaches the agent's Worker as this Worker's error, and each hook waiting is answered with it.
    if (typeof start === 'string') throw new Error(`the hook Worker's start: ${start}`);
    // On this thread, as the realm compiles it: WebKit's asynchronous compile in a Worker has been seen not to settle.
    program = some({ quickjs: compileQuickJsNow(new Uint8Array(start.quickjsWasm)), memoryBytes: start.memoryBytes, stackBytes: start.stackBytes, now: () => Date.now() });
    const ready: HookThreadMessage = { kind: 'Ready' };
    self.postMessage(ready);
  });
}
