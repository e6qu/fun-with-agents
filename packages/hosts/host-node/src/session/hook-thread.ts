// Program hooks on a thread of their own (H3). A hook is a QuickJS function
// run to its answer or its deadline, and while it runs nothing else on its
// thread does. Run where the session runs, a hook that loops would hold the
// whole process until `deadlines.runHook`: a Ctrl-C typed at the terminal is
// not read, and on `serve` every other session's turn waits. Here hooks run on
// one worker thread of the process, in the order they are asked for, and the
// process goes on meanwhile.
//
// The queue, the deadlines and what a thread that fails or sticks is answered
// are `hook-queue.ts`, which the browser host shares; this file makes the
// thread. The thread never keeps the process alive when no hook is waiting
// for it.

import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { HookSource } from '@fwa/ext';
import type { Hooks } from '@fwa/ports';
import { HOOK_MEMORY_BYTES, QUICKJS_STACK_BYTES } from './assemble-session.ts';
import { HookQueue } from './hook-queue.ts';
import type { HookThreadMessage, StartHookThread } from './hook-queue.ts';
import { repoRoot } from './self-sources.ts';

export type { HookRunMessage, HookThreadMessage } from './hook-queue.ts';

export interface HookThreadData {
  /** QuickJS, which the thread compiles once for itself. */
  readonly quickjsPath: string;
  readonly memoryBytes: number;
  readonly stackBytes: number;
}

export interface HookThreadOptions {
  /** The thread's script: hook-thread-worker.ts, which a test may stand in for. */
  readonly script: URL;
  readonly data: HookThreadData;
}

function workerThread(options: HookThreadOptions): StartHookThread {
  return (events) => {
    const worker = new Worker(options.script, { workerData: options.data });
    worker.on('message', (message: HookThreadMessage) => events.message(message));
    worker.on('error', (cause: unknown) => events.failed(`the hook thread failed: ${cause instanceof Error ? cause.message : String(cause)}`));
    worker.on('exit', (code) => events.failed(`the hook thread ended with code ${code}`));
    return {
      send: (message) => worker.postMessage(message),
      terminate: async () => {
        await worker.terminate();
      },
      // Something is waiting for the thread, so the process stays for its answer.
      waiting: (waiting) => (waiting ? worker.ref() : worker.unref()),
    };
  };
}

export class HookThread {
  private readonly queue: HookQueue;

  constructor(options: HookThreadOptions) {
    this.queue = new HookQueue({ start: workerThread(options), closedReason: 'the hook thread was closed' });
  }

  /** The hooks of one configuration, run on this thread (`HookQueue.runner`). */
  runner(hooks: readonly HookSource[], graceMs: number): Hooks {
    return this.queue.runner(hooks, graceMs);
  }

  /** Ends the thread. A hook that was waiting is answered that it could not run. */
  close(): Promise<void> {
    return this.queue.close();
  }
}

let processThread: Option<HookThread> = none;

/**
 * The process's hook thread, made when first asked for: every session and
 * proxy of the process runs its hooks on it, one after another.
 */
export function processHookThread(): HookThread {
  if (processThread.kind === 'Some') return processThread.value;
  const thread = new HookThread({
    script: new URL('./hook-thread-worker.ts', import.meta.url),
    data: { quickjsPath: join(repoRoot, 'packages/sandbox/wasm-tools/dist/quickjs.wasm'), memoryBytes: HOOK_MEMORY_BYTES, stackBytes: QUICKJS_STACK_BYTES },
  });
  processThread = some(thread);
  return thread;
}
