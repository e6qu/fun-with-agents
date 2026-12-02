// The hook runner (H3, 26.3): each hook is run in a fresh QuickJS instance
// with no host functions, under a deadline. The same event and hook always
// give the same verdict: the instance has no clock, no randomness and no way
// to reach anything.

import type { HookName, ProgramHookAnswer } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import type { Hooks } from '@fwa/ports';
import { QuickJs } from '@fwa/wasm-tools';
import type { WasmModule } from '@fwa/wasm-tools';

export interface HookSource {
  readonly name: HookName;
  /** JavaScript: the body of a function of `event` that returns a verdict. */
  readonly source: string;
}

export interface HookRunnerOptions {
  readonly quickjs: WasmModule;
  readonly hooks: readonly HookSource[];
  readonly memoryBytes: number;
  readonly stackBytes: number;
  readonly now: () => number;
}

/** Removes the host-call primitives, so the hook has no capabilities at all (D47). */
const SEAL = 'delete globalThis.__hostCallSync; delete globalThis.__hostCallAsync; delete globalThis.console;';

export function createHookRunner(options: HookRunnerOptions): Hooks {
  const sources = new Map<string, string>();
  for (const hook of options.hooks) sources.set(hook.name, hook.source);

  const run = (hook: HookName, eventJson: string, deadlineMs: number): ProgramHookAnswer => {
    const source = sources.get(hook);
    if (source === undefined) return { kind: 'Threw', message: `there is no hook named "${hook}"` };
    const deadline = options.now() + deadlineMs;
    const engine = QuickJs.instantiate(
      options.quickjs,
      { memoryBytes: options.memoryBytes, stackBytes: options.stackBytes },
      {
        shouldInterrupt: () => (options.now() > deadline ? 'Interrupt' : 'Continue'),
        callSync: () => ({ kind: 'Threw', message: 'a hook has no capabilities' }),
        callAsync: () => undefined,
        log: () => undefined,
        // A hook is a pure function of its event: time and randomness are constants.
        nowMs: () => 0,
        random: () => 0,
      },
    );
    try {
      const sealed = engine.evalScript(SEAL, 'seal.js');
      if (sealed.kind !== 'Returned') return { kind: 'Threw', message: 'the hook sandbox could not be prepared' };
      const outcome = engine.evalScript(`(function (event) {\n${source}\n})(${eventJson})`, `${hook}.js`);
      switch (outcome.kind) {
        case 'Returned': {
          if (outcome.value.kind === 'NoJson') return { kind: 'Malformed', detail: 'the hook returned nothing' };
          const output = parseJson(wire.hookOutput, outcome.value.json);
          if (!output.ok) return { kind: 'Malformed', detail: `${output.error.path}: expected ${output.error.expected}, found ${output.error.found}` };
          return output.value.kind === 'Rewrite' ? output.value : { kind: 'Verdict', verdict: output.value };
        }
        case 'Threw':
          return { kind: 'Threw', message: `${outcome.error.name}: ${outcome.error.message}` };
        case 'Interrupted':
          return { kind: 'TimedOut' };
        case 'OutOfMemory':
          return { kind: 'Threw', message: 'the hook ran out of memory' };
        case 'StackOverflow':
          return { kind: 'Threw', message: 'the hook overflowed its stack' };
      }
    } finally {
      engine.dispose();
    }
  };

  return { run: async (hook, event, deadlineMs) => run(hook, wire.hookEvent.encode(event), deadlineMs) };
}
