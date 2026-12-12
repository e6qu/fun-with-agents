// Program hooks on a Worker of their own (H3): the agent's side. Run on the
// agent's Worker, a hook that loops would hold it until `deadlines.runHook`:
// what the page sends, the timers, the realm's answers would all wait. The
// agent's Worker starts one hook Worker (`hook-worker.ts`) and sends it the
// hooks in the order they are asked for, through the queue the Node host's
// hook thread uses (`@fwa/host-node/hook-queue`): a Worker with no answer, or
// not yet ready, `processKillGraceMs` past a hook's deadline is ended, the hook
// times out and the next hook starts a new Worker; one that fails answers each
// hook waiting for it with the reason.

import { HookQueue } from '@fwa/host-node/hook-queue';
import type { HookThreadMessage, StartHookThread } from '@fwa/host-node/hook-queue';
import type { HookWorkerStart } from '../messages/messages.ts';
import { startWorker } from './worker-api.ts';

export interface HookWorkerOptions {
  /** The Worker's script, relative to the agent's: `PATHS.hookWorker`, or a test's stand-in. */
  readonly script: string;
  /** QuickJS's bytes. Each Worker is given a copy, so a Worker that replaces one has its own. */
  readonly quickjsWasm: Uint8Array;
  readonly memoryBytes: number;
  readonly stackBytes: number;
}

function hookWorkerThread(options: HookWorkerOptions): StartHookThread {
  let started = 0;
  return (events) => {
    started += 1;
    const worker = startWorker(options.script, `hooks-${started}`);
    // The agent's own Worker, of its origin: what it posts is what `HookQueue` reads (messages.ts).
    worker.addEventListener('message', (event) => events.message(event.data as HookThreadMessage));
    worker.addEventListener('error', (event) => {
      // Handled here: not reported again as an error of the agent's Worker, which the page would take for the agent failing.
      event.preventDefault();
      const message = typeof event.message === 'string' && event.message !== '' ? event.message : 'its script could not be loaded or run';
      events.failed(`the hook Worker failed: ${message}`);
    });
    worker.addEventListener('messageerror', () => events.failed('the hook Worker failed: it sent a message that could not be read'));
    const quickjsWasm = options.quickjsWasm.slice().buffer;
    const start: HookWorkerStart = { quickjsWasm, memoryBytes: options.memoryBytes, stackBytes: options.stackBytes };
    worker.postMessage(start, [quickjsWasm]);
    return {
      send: (message) => worker.postMessage(message),
      terminate: () => {
        worker.terminate();
        return Promise.resolve();
      },
      // A Worker keeps nothing alive: it ends with the agent's.
      waiting: () => undefined,
    };
  };
}

/** The hook Worker of this agent: one, started when a configuration with program hooks is opened. */
export function hookWorker(options: HookWorkerOptions): HookQueue {
  return new HookQueue({ start: hookWorkerThread(options), closedReason: 'the hook Worker was closed' });
}
