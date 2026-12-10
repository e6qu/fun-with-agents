// Program hooks on a thread of their own (H3). A hook is a QuickJS function
// run to its answer or its deadline, and while it runs nothing else on its
// thread does. Run where the session runs, a hook that loops would hold the
// whole process until `deadlines.runHook`: a Ctrl-C typed at the terminal is
// not read, and on `serve` every other session's turn waits. Here hooks run on
// one worker thread of the process, in the order they are asked for, and the
// process goes on meanwhile.
//
// A hook's deadline is kept inside the thread, by QuickJS's interrupt check.
// Should an answer still not come the configuration's `processKillGraceMs`
// after it (the thread is stuck in something the check does not reach), the
// thread is ended, the hook answers that it timed out, and the next hook
// starts a new thread, as a workspace process is ended past a program's limit
// (S6). The thread never keeps the process alive when no hook is waiting for
// it.

import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { none, some } from '@fwa/core';
import type { HookName, Option, ProgramHookAnswer } from '@fwa/core';
import { wire } from '@fwa/codec';
import { unknownHook } from '@fwa/ext';
import type { HookSource } from '@fwa/ext';
import type { Hooks } from '@fwa/ports';
import { HOOK_MEMORY_BYTES, QUICKJS_STACK_BYTES } from './assemble-session.ts';
import { repoRoot } from './self-sources.ts';

export interface HookThreadData {
  /** QuickJS, which the thread compiles once for itself. */
  readonly quickjsPath: string;
  readonly memoryBytes: number;
  readonly stackBytes: number;
}

export interface HookRunMessage {
  readonly id: number;
  readonly hook: HookName;
  readonly source: string;
  readonly eventJson: string;
  readonly deadlineMs: number;
}

export type HookThreadMessage = { readonly kind: 'Ready' } | { readonly kind: 'Answer'; readonly id: number; readonly answer: ProgramHookAnswer };

export interface HookThreadOptions {
  /** The thread's script: hook-thread-worker.ts, which a test may stand in for. */
  readonly script: URL;
  readonly data: HookThreadData;
}

interface Waiting {
  readonly message: HookRunMessage;
  /** How long past the hook's deadline its answer may be before the thread is ended. */
  readonly graceMs: number;
  readonly answer: (answer: ProgramHookAnswer) => void;
}

interface Running {
  readonly worker: Worker;
  ready: boolean;
  current: Option<{ readonly waiting: Waiting; readonly watchdog: ReturnType<typeof setTimeout> }>;
}

export class HookThread {
  private readonly options: HookThreadOptions;
  private readonly queue: Waiting[] = [];
  private running: Option<Running> = none;
  private nextId = 0;

  constructor(options: HookThreadOptions) {
    this.options = options;
  }

  /**
   * The hooks of one configuration, run on this thread, each ended `graceMs`
   * past its deadline if it has not answered. The thread starts now, so that
   * the first hook does not wait for it.
   */
  runner(hooks: readonly HookSource[], graceMs: number): Hooks {
    const sources = new Map<string, string>();
    for (const hook of hooks) sources.set(hook.name, hook.source);
    if (sources.size > 0) this.thread();
    return {
      run: (hook, event, deadlineMs) => {
        const source = sources.get(hook);
        if (source === undefined) return Promise.resolve(unknownHook(hook));
        return new Promise<ProgramHookAnswer>((answer) => {
          this.queue.push({ message: { id: this.nextId++, hook, source, eventJson: wire.hookEvent.encode(event), deadlineMs }, graceMs, answer });
          this.next();
        });
      },
    };
  }

  /** Ends the thread. A hook that was waiting is answered that it could not run. */
  async close(): Promise<void> {
    const running = this.running;
    this.end('the hook thread was closed');
    if (running.kind === 'Some') await running.value.worker.terminate();
  }

  private thread(): Running {
    if (this.running.kind === 'Some') return this.running.value;
    const worker = new Worker(this.options.script, { workerData: this.options.data });
    const running: Running = { worker, ready: false, current: none };
    this.running = some(running);
    worker.unref();
    worker.on('message', (message: HookThreadMessage) => {
      if (this.running.kind === 'None' || this.running.value !== running) return;
      if (message.kind === 'Ready') {
        running.ready = true;
      } else if (running.current.kind === 'Some' && running.current.value.waiting.message.id === message.id) {
        clearTimeout(running.current.value.watchdog);
        const { waiting } = running.current.value;
        running.current = none;
        waiting.answer(message.answer);
      }
      this.next();
    });
    const failed = (why: string): void => {
      if (this.running.kind === 'Some' && this.running.value === running) this.end(why);
    };
    worker.on('error', (cause: unknown) => failed(`the hook thread failed: ${cause instanceof Error ? cause.message : String(cause)}`));
    worker.on('exit', (code) => failed(`the hook thread ended with code ${code}`));
    return running;
  }

  /** Sends the next hook, once the thread is ready and has none running. */
  private next(): void {
    if (this.queue.length === 0) {
      if (this.running.kind === 'Some' && this.running.value.current.kind === 'None') this.running.value.worker.unref();
      return;
    }
    const running = this.thread();
    // Something is waiting for the thread, so the process stays for its answer.
    running.worker.ref();
    if (!running.ready || running.current.kind === 'Some') return;
    const waiting = this.queue.shift();
    if (waiting === undefined) return;
    const watchdog = setTimeout(() => {
      if (this.running.kind === 'None' || this.running.value !== running) return;
      // The hook's own check did not stop it: the thread goes, and the hook is answered as one that ran out of time.
      running.current = none;
      this.running = none;
      void running.worker.terminate();
      waiting.answer({ kind: 'TimedOut' });
      this.next();
    }, waiting.message.deadlineMs + waiting.graceMs);
    running.current = some({ waiting, watchdog });
    running.worker.postMessage(waiting.message);
  }

  /** The thread is gone: what it was running and what waited for it are answered that they could not run. */
  private end(why: string): void {
    const running = this.running;
    this.running = none;
    const answers: Waiting[] = [];
    if (running.kind === 'Some' && running.value.current.kind === 'Some') {
      clearTimeout(running.value.current.value.watchdog);
      answers.push(running.value.current.value.waiting);
    }
    answers.push(...this.queue.splice(0));
    for (const waiting of answers) waiting.answer({ kind: 'Threw', message: why });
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
