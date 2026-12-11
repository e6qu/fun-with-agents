// The agent's Worker for the hook Worker's tests (`hook-worker.test.ts`): the
// scripted agent most browser tests run, and beside it `fwaHookWorker`, which
// runs hooks on hook Workers this Worker starts as `agent.ts` starts its own,
// and in place, as the Cloudflare host runs them, for the test to compare. The
// hook Worker's script is `stand-in-hook-worker.ts`.

import './scripted-agent.ts';
import { ActorId, HookName, RoleName, ToolName } from '@fwa/core';
import type { HookEvent, ProgramHookAnswer } from '@fwa/core';
import { HOOK_MEMORY_BYTES, QUICKJS_STACK_BYTES, hooksOnThisThread } from '@fwa/host-node/assemble';
import type { Hooks } from '@fwa/ports';
import { compileQuickJsNow } from '@fwa/wasm-tools';
import { PATHS } from '../../src/messages/messages.ts';
import { hookWorker } from '../../src/web/agent-hooks.ts';

/**
 * Where a hook is run: on the hook Worker, in place, on the stand-in that sticks, on the stand-in whose first
 * Worker never says it is ready, or on a Worker given bytes that are not QuickJS.
 */
export type HookPlace = 'worker' | 'here' | 'stuck' | 'never-ready' | 'broken';

/** A hook's answer, with a rewrite's arguments as text, and when it came. */
export interface TimedAnswer {
  readonly answer: unknown;
  /** Milliseconds since the call that asked for it began. */
  readonly at: number;
}

export interface HookWorkerTests {
  /** Asks each hook in turn, on `place`, with the shell command and deadline given. */
  readonly run: (place: HookPlace, asked: readonly (readonly [string, string, number])[]) => Promise<TimedAnswer[]>;
  /**
   * Asks every hook at once, in order, on `place`, and sets a timer of `timerMs` as they are asked.
   * Returns their answers and when the timer fired.
   */
  readonly together: (place: HookPlace, asked: readonly (readonly [string, string, number])[], timerMs: number) => Promise<{ readonly answers: TimedAnswer[]; readonly timerAt: number }>;
  /**
   * After a tenth of a second for ticks already sent to arrive, how many ticks of the never-ready stand-in's first
   * Worker had been heard, and how many more are heard in the next `ms`: none once it has been ended.
   */
  readonly neverReadyTicks: (ms: number) => Promise<{ readonly before: number; readonly during: number }>;
}

/** The channel the never-ready stand-in ticks on (`stand-in-hook-worker.ts`), listened to from the start. */
const NEVER_READY_TICKS = 'fwa-hook-worker-never-ready';
let neverReadyTicksHeard = 0;
new BroadcastChannel(NEVER_READY_TICKS).addEventListener('message', () => (neverReadyTicksHeard += 1));

const SOURCES = [
  { name: 'no-rm', source: 'return /rm -rf/.test(event.invocation.program.command) ? { kind: "Deny", reason: "destructive command" } : { kind: "Allow" };' },
  { name: 'throws', source: 'throw new TypeError("boom");' },
  { name: 'garbage', source: 'return { verdict: "yes" };' },
  { name: 'quote', source: 'return { kind: "Rewrite", reason: "quoted", arguments: { command: "ls -l" } };' },
  { name: 'slow', source: 'for (;;) {}' },
  { name: 'quick', source: 'return { kind: "Allow" };' },
  { name: 'stuck', source: '' },
  { name: 'fine', source: '' },
];

/** How long past a hook's deadline its Worker may take to answer: this Worker's `processKillGraceMs` in the tests. */
const GRACE_MS = 200;

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('a test value did not parse');
}

const name = (text: string): HookName => must(HookName.parse(text));
const sources = SOURCES.map((source) => ({ name: name(source.name), source: source.source }));
const event = (command: string): HookEvent => ({
  point: 'BeforeToolCall',
  agent: must(ActorId.parse('main')),
  role: must(RoleName.parse('lead')),
  invocation: { kind: 'Exec', tool: must(ToolName.parse('shell')), program: { kind: 'Shell', command } },
});

function shown(answer: ProgramHookAnswer): unknown {
  return answer.kind === 'Rewrite' ? { ...answer, arguments: new TextDecoder().decode(answer.arguments.bytes) } : answer;
}

let quickjs: Promise<Uint8Array> | undefined;
const places = new Map<HookPlace, Promise<Hooks>>();

/** The hooks on `place`, made when first asked for, with QuickJS as the host serves it. */
function hooksOn(place: HookPlace): Promise<Hooks> {
  quickjs ??= fetch(PATHS.quickjsWasm, { cache: 'no-cache', credentials: 'omit' }).then(async (response) => {
    if (!response.ok) throw new Error(`${PATHS.quickjsWasm}: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  });
  const made =
    places.get(place) ??
    quickjs.then((wasm) => {
      const limits = { memoryBytes: HOOK_MEMORY_BYTES, stackBytes: QUICKJS_STACK_BYTES };
      switch (place) {
        case 'worker':
          return hookWorker({ script: PATHS.hookWorker, quickjsWasm: wasm, ...limits }).runner(sources, GRACE_MS);
        case 'here':
          return hooksOnThisThread(compileQuickJsNow(wasm))(sources);
        case 'stuck':
          return hookWorker({ script: `${PATHS.hookWorker}?stand-in=stuck`, quickjsWasm: wasm, ...limits }).runner(sources, GRACE_MS);
        case 'never-ready':
          return hookWorker({ script: `${PATHS.hookWorker}?stand-in=never-ready`, quickjsWasm: wasm, ...limits }).runner(sources, GRACE_MS);
        case 'broken':
          // The real hook Worker, given four bytes that are not WebAssembly: it fails as it compiles them.
          return hookWorker({ script: PATHS.hookWorker, quickjsWasm: new Uint8Array([1, 2, 3, 4]), ...limits }).runner(sources, GRACE_MS);
      }
    });
  places.set(place, made);
  return made;
}

const tests: HookWorkerTests = {
  run: async (place, asked) => {
    const hooks = await hooksOn(place);
    const answers: TimedAnswer[] = [];
    for (const [hook, command, deadlineMs] of asked) {
      const started = Date.now();
      const answer = await hooks.run(name(hook), event(command), deadlineMs);
      answers.push({ answer: shown(answer), at: Date.now() - started });
    }
    return answers;
  },
  together: async (place, asked, timerMs) => {
    const hooks = await hooksOn(place);
    const started = Date.now();
    const answers = asked.map(([hook, command, deadlineMs]) => hooks.run(name(hook), event(command), deadlineMs).then((answer) => ({ answer: shown(answer), at: Date.now() - started })));
    const timerAt = await new Promise<number>((done) => setTimeout(() => done(Date.now() - started), timerMs));
    return { answers: await Promise.all(answers), timerAt };
  },
  neverReadyTicks: async (ms) => {
    await new Promise((done) => setTimeout(done, 100));
    const before = neverReadyTicksHeard;
    await new Promise((done) => setTimeout(done, ms));
    return { before, during: neverReadyTicksHeard - before };
  },
};

Object.defineProperty(globalThis, 'fwaHookWorker', { value: tests });
