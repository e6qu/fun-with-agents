// The conformance suite of the Hooks port (5.2, 26.3): a hook is a function of
// a typed event, run with no capabilities, no clock and no randomness, under a
// deadline. What it returns is a verdict, or is reported as a throw, a timeout
// or a malformed answer; nothing a hook does can reach the host (H2 to H4).

import { ActorId, HookName, RoleName, ToolName, textPayload } from '@fwa/core';
import type { HookEvent } from '@fwa/core';
import type { Hooks } from '../ports/ports.ts';
import { branded, caseList, check, equal } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

export interface HookProgram {
  readonly name: HookName;
  /** JavaScript: the body of a function of `event` that returns a verdict. */
  readonly source: string;
}

const name = (text: string): HookName => branded(HookName.parse, text);

const PROGRAMS: readonly HookProgram[] = [
  { name: name('no-rm'), source: 'if (event.invocation.kind === "Exec" && /rm -rf/.test(event.invocation.program.command)) return { kind: "Deny", reason: "destructive command" }; return { kind: "Allow" };' },
  { name: name('remind'), source: 'return { kind: "AddContext", text: "run the tests" };' },
  { name: name('echo-role'), source: 'return { kind: "AddContext", text: event.point + " " + event.agent + " " + event.role };' },
  { name: name('throws'), source: 'throw new TypeError("boom");' },
  { name: name('slow'), source: 'for (;;) {}' },
  { name: name('garbage'), source: 'return { verdict: "yes" };' },
  { name: name('nothing'), source: 'event.x = 1;' },
  { name: name('greedy'), source: 'const kept = []; for (;;) kept.push(new Array(1e5).fill(1));' },
  { name: name('deep'), source: 'const down = (n) => down(n + 1) + 1; return down(0);' },
  {
    name: name('reach'),
    source: 'return { kind: "AddContext", text: [typeof __hostCallSync, typeof __hostCallAsync, typeof fetch, typeof process, typeof require, typeof console, typeof Deno, typeof WebAssembly === "object" && typeof WebAssembly.instantiate, Date.now(), Math.random()].join(",") };',
  },
];

function shell(command: string): HookEvent {
  return {
    point: 'BeforeToolCall',
    agent: branded(ActorId.parse, 'main'),
    role: branded(RoleName.parse, 'lead'),
    invocation: { kind: 'Exec', tool: branded(ToolName.parse, 'shell'), program: { kind: 'Shell', command } },
  };
}

const OTHER: HookEvent = {
  point: 'BeforeToolCall',
  agent: branded(ActorId.parse, 'main.child-1'),
  role: branded(RoleName.parse, 'worker'),
  invocation: { kind: 'Opaque', tool: branded(ToolName.parse, 'lookup'), args: textPayload('{}') },
};

/** `make` builds the port over these hook programs. Its memory and stack limits are the host's: the session's are 16 MiB and 256 KiB. */
export function hooksConformanceCases(make: (programs: readonly HookProgram[]) => Hooks): readonly ConformanceCase[] {
  const { cases, add } = caseList();
  let hooks: Hooks | undefined;
  const port = (): Hooks => {
    hooks ??= make(PROGRAMS);
    return hooks;
  };

  add('Hooks: a hook is a function from a typed event to a verdict (H2)', async () => {
    equal(await port().run(name('no-rm'), shell('rm -rf /'), 2_000), { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'destructive command' } }, 'a denial');
    equal(await port().run(name('no-rm'), shell('ls'), 2_000), { kind: 'Verdict', verdict: { kind: 'Allow' } }, 'an allowance');
    equal(await port().run(name('no-rm'), OTHER, 2_000), { kind: 'Verdict', verdict: { kind: 'Allow' } }, 'another kind of call');
    equal(await port().run(name('remind'), OTHER, 2_000), { kind: 'Verdict', verdict: { kind: 'AddContext', text: 'run the tests' } }, 'added context');
    equal(await port().run(name('echo-role'), OTHER, 2_000), { kind: 'Verdict', verdict: { kind: 'AddContext', text: 'BeforeToolCall main.child-1 worker' } }, 'the event as given');
  });

  add('Hooks: the same event and hook give the same verdict every time', async () => {
    const first = await port().run(name('reach'), OTHER, 2_000);
    const second = await port().run(name('reach'), OTHER, 2_000);
    equal(second, first, 'two runs');
  });

  add('Hooks: a throwing, slow, malformed or missing hook is reported as such (H4)', async () => {
    equal(await port().run(name('throws'), OTHER, 2_000), { kind: 'Threw', message: 'TypeError: boom' }, 'a throw');
    equal(await port().run(name('slow'), OTHER, 100), { kind: 'TimedOut' }, 'past its deadline');
    equal((await port().run(name('garbage'), OTHER, 2_000)).kind, 'Malformed', 'an answer that is not a verdict');
    equal((await port().run(name('nothing'), OTHER, 2_000)).kind, 'Malformed', 'no answer');
    equal((await port().run(name('missing'), OTHER, 2_000)).kind, 'Threw', 'a hook that does not exist');
  });

  add('Hooks: a hook that takes all the memory or stack it can is stopped, and the next hook runs (H3)', async () => {
    const greedy = await port().run(name('greedy'), OTHER, 10_000);
    check(greedy.kind === 'Threw' || greedy.kind === 'TimedOut', `out of memory is reported, not survived (got ${greedy.kind})`);
    equal((await port().run(name('deep'), OTHER, 10_000)).kind, 'Threw', 'unbounded recursion');
    equal(await port().run(name('remind'), OTHER, 2_000), { kind: 'Verdict', verdict: { kind: 'AddContext', text: 'run the tests' } }, 'the next hook');
  });

  add('Hooks: a hook has no capabilities, no clock and no randomness (H3, D47)', async () => {
    equal(
      await port().run(name('reach'), OTHER, 2_000),
      { kind: 'Verdict', verdict: { kind: 'AddContext', text: 'undefined,undefined,undefined,undefined,undefined,undefined,undefined,false,0,0' } },
      'what the hook can see',
    );
  });

  return cases;
}
