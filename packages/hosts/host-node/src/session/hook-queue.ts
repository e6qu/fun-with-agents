// Program hooks on a thread of their own (H3), apart from how a host makes the
// thread: a worker thread on Node and Deno (hook-thread.ts), a Worker the
// agent's Worker starts in the browser (host-browser's agent-hooks.ts). This
// module imports nothing of a platform, so the browser host bundles it.
//
// Hooks run on one thread, in the order they are asked for, while the thread
// that asked goes on. A hook's deadline is kept inside the thread, by QuickJS's
// interrupt check. Should an answer still not come the configuration's
// `processKillGraceMs` after it (the thread is stuck in something the check
// does not reach), the thread is ended, the hook answers that it timed out,
// and the next hook starts a new thread, as a workspace process is ended past a
// program's limit (S6). A thread that has not said it is ready (it is stuck
// compiling QuickJS, say) by the same time after the first waiting hook came
// to the head of the queue is ended the same way. A thread that fails answers
// each hook waiting for it with the reason, and the next hook starts a new one.

import { none, some } from '@fwa/core';
import type { HookName, Option, ProgramHookAnswer } from '@fwa/core';
import { wire } from '@fwa/codec';
import { runHookProgram, unknownHook } from '@fwa/ext';
import type { HookProgramOptions, HookSource } from '@fwa/ext';
import type { Hooks } from '@fwa/ports';

/** What a thread runs each hook with: QuickJS, compiled once there, and each instance's limits. */
export type { HookProgramOptions } from '@fwa/ext';

/** One hook to run, as the thread is sent it. */
export interface HookRunMessage {
  readonly id: number;
  readonly hook: HookName;
  readonly source: string;
  readonly eventJson: string;
  readonly deadlineMs: number;
}

/** What the thread sends: that it has QuickJS and takes hooks, or one hook's answer. */
export type HookThreadMessage = { readonly kind: 'Ready' } | { readonly kind: 'Answer'; readonly id: number; readonly answer: ProgramHookAnswer };

/** The thread's side: runs one hook it was sent and gives the reply, once it has compiled QuickJS. */
export function answerHookRun(program: HookProgramOptions, message: HookRunMessage): HookThreadMessage {
  return { kind: 'Answer', id: message.id, answer: runHookProgram(program, message.hook, message.source, message.eventJson, message.deadlineMs) };
}

/** What a thread tells the queue. */
export interface HookThreadEvents {
  readonly message: (message: HookThreadMessage) => void;
  /** The thread failed or ended by itself; `why` is the answer of each hook it could not run. */
  readonly failed: (why: string) => void;
}

/** One thread as the queue drives it. */
export interface HookThreadHandle {
  readonly send: (message: HookRunMessage) => void;
  /** Ends the thread at once, whatever it is running. */
  readonly terminate: () => Promise<void>;
  /** Whether a hook is waiting for the thread. On Node, a thread no hook waits for does not keep the process alive. */
  readonly waiting: (waiting: boolean) => void;
}

/** Starts a thread, which says `Ready` once it takes hooks. */
export type StartHookThread = (events: HookThreadEvents) => HookThreadHandle;

export interface HookQueueOptions {
  readonly start: StartHookThread;
  /** What a hook still waiting is answered when the queue is closed. */
  readonly closedReason: string;
}

interface Waiting {
  readonly message: HookRunMessage;
  /** How long past the hook's deadline its answer may be before the thread is ended. */
  readonly graceMs: number;
  readonly answer: (answer: ProgramHookAnswer) => void;
}

/** A hook and the timer that ends its thread if no answer, or no `Ready`, comes in time. */
interface Watched {
  readonly waiting: Waiting;
  readonly watchdog: ReturnType<typeof setTimeout>;
}

interface Running {
  readonly thread: HookThreadHandle;
  ready: boolean;
  /** Before `Ready`: the hook at the head of the queue, which the thread has until its deadline and grace to become ready for. */
  starting: Option<Watched>;
  /** After `Ready`: the hook the thread is running. */
  current: Option<Watched>;
}

export class HookQueue {
  private readonly options: HookQueueOptions;
  private readonly queue: Waiting[] = [];
  private running: Option<Running> = none;
  private nextId = 0;

  constructor(options: HookQueueOptions) {
    this.options = options;
  }

  /**
   * The hooks of one configuration, run on this queue's thread, each ended
   * `graceMs` past its deadline if it has not answered. The thread starts
   * now, so that the first hook does not wait for it.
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
    this.end(this.options.closedReason);
    if (running.kind === 'Some') await running.value.thread.terminate();
  }

  private thread(): Running {
    if (this.running.kind === 'Some') return this.running.value;
    // A thread reports asynchronously, so by its first report `started` is set. A thread already
    // replaced, ended past a deadline or closed, is not listened to.
    let started: Option<Running> = none;
    const current = (): Option<Running> => (started.kind === 'Some' && this.running.kind === 'Some' && this.running.value === started.value ? started : none);
    const thread = this.options.start({
      message: (message) => {
        const running = current();
        if (running.kind === 'None') return;
        if (message.kind === 'Ready') {
          running.value.ready = true;
          if (running.value.starting.kind === 'Some') clearTimeout(running.value.starting.value.watchdog);
          running.value.starting = none;
        } else if (running.value.current.kind === 'Some' && running.value.current.value.waiting.message.id === message.id) {
          clearTimeout(running.value.current.value.watchdog);
          const { waiting } = running.value.current.value;
          running.value.current = none;
          waiting.answer(message.answer);
        }
        this.next();
      },
      failed: (why) => {
        const running = current();
        if (running.kind === 'None') return;
        this.end(why);
        // A thread that reported a failure may still be running (a browser's Worker goes on after an uncaught error): it is not used again.
        void running.value.thread.terminate();
      },
    });
    const running: Running = { thread, ready: false, starting: none, current: none };
    started = some(running);
    this.running = some(running);
    thread.waiting(false);
    return running;
  }

  /** Sends the next hook, once the thread is ready and has none running. */
  private next(): void {
    if (this.queue.length === 0) {
      if (this.running.kind === 'Some' && this.running.value.current.kind === 'None') this.running.value.thread.waiting(false);
      return;
    }
    const running = this.thread();
    running.thread.waiting(true);
    if (!running.ready) {
      // The first hook to wait for a thread that is not ready gives it as long as it would give the thread to answer.
      const head = this.queue[0];
      if (running.starting.kind === 'Some' || head === undefined) return;
      running.starting = some({ waiting: head, watchdog: this.watchdog(running, head) });
      return;
    }
    if (running.current.kind === 'Some') return;
    const waiting = this.queue.shift();
    if (waiting === undefined) return;
    running.current = some({ waiting, watchdog: this.watchdog(running, waiting) });
    running.thread.send(waiting.message);
  }

  /**
   * Ends `running` once `waiting`'s deadline and grace have passed, unless
   * the thread has answered it, or become ready for it, by then. The hook is
   * answered as one that ran out of time, and the next one starts a new thread.
   */
  private watchdog(running: Running, waiting: Waiting): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      if (this.running.kind === 'None' || this.running.value !== running) return;
      // The hook's own check did not stop it, or the thread never said it was ready: the thread goes.
      running.current = none;
      running.starting = none;
      this.running = none;
      const queued = this.queue.indexOf(waiting);
      if (queued !== -1) this.queue.splice(queued, 1);
      void running.thread.terminate();
      waiting.answer({ kind: 'TimedOut' });
      this.next();
    }, waiting.message.deadlineMs + waiting.graceMs);
  }

  /** The thread is gone: what it was running and what waited for it are answered that they could not run. */
  private end(why: string): void {
    const running = this.running;
    this.running = none;
    const answers: Waiting[] = [];
    if (running.kind === 'Some' && running.value.starting.kind === 'Some') clearTimeout(running.value.starting.value.watchdog);
    if (running.kind === 'Some' && running.value.current.kind === 'Some') {
      clearTimeout(running.value.current.value.watchdog);
      answers.push(running.value.current.value.waiting);
    }
    answers.push(...this.queue.splice(0));
    for (const waiting of answers) waiting.answer({ kind: 'Threw', message: why });
  }
}
