import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ActorId, HookName, RoleName, ToolName, textPayload } from '@fwa/core';
import type { HookEvent } from '@fwa/core';
import { compileQuickJs } from '@fwa/wasm-tools';
import { createHookRunner } from '../src/index.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}

const quickjs = await compileQuickJs(readFileSync(new URL('../../../sandbox/wasm-tools/dist/quickjs.wasm', import.meta.url)));
const name = (text: string) => must(HookName.parse(text));

const hooks = createHookRunner({
  quickjs,
  memoryBytes: 16 * 1024 * 1024,
  stackBytes: 256 * 1024,
  now: () => Date.now(),
  hooks: [
    { name: name('no-rm'), source: 'if (event.invocation.kind === "Exec" && /rm -rf/.test(event.invocation.program.command)) return { kind: "Deny", reason: "destructive command" }; return { kind: "Allow" };' },
    { name: name('remind'), source: 'return { kind: "AddContext", text: "run the tests" };' },
    { name: name('throws'), source: 'throw new TypeError("boom");' },
    { name: name('slow'), source: 'for (;;) {}' },
    { name: name('garbage'), source: 'return { verdict: "yes" };' },
    { name: name('nothing'), source: 'event.x = 1;' },
    { name: name('reach'), source: 'return { kind: "AddContext", text: [typeof __hostCallSync, typeof __hostCallAsync, typeof fetch, typeof process, typeof require, typeof console, Date.now(), Math.random()].join(",") };' },
  ],
});

const shell = (command: string): HookEvent => ({
  point: 'BeforeToolCall',
  agent: must(ActorId.parse('main')),
  role: must(RoleName.parse('lead')),
  invocation: { kind: 'Exec', tool: must(ToolName.parse('shell')), program: { kind: 'Shell', command } },
});
const other: HookEvent = {
  point: 'BeforeToolCall',
  agent: must(ActorId.parse('main')),
  role: must(RoleName.parse('lead')),
  invocation: { kind: 'Opaque', tool: must(ToolName.parse('lookup')), args: textPayload('{}') },
};

test('a hook is a pure function from a typed event to a verdict (H2)', async () => {
  assert.deepEqual(await hooks.run(name('no-rm'), shell('rm -rf /'), 1000), { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'destructive command' } });
  assert.deepEqual(await hooks.run(name('no-rm'), shell('ls'), 1000), { kind: 'Verdict', verdict: { kind: 'Allow' } });
  assert.deepEqual(await hooks.run(name('no-rm'), other, 1000), { kind: 'Verdict', verdict: { kind: 'Allow' } });
  assert.deepEqual(await hooks.run(name('remind'), other, 1000), { kind: 'Verdict', verdict: { kind: 'AddContext', text: 'run the tests' } });
});

test('a throwing, slow or malformed hook is reported as such (H4)', async () => {
  assert.deepEqual(await hooks.run(name('throws'), other, 1000), { kind: 'Threw', message: 'TypeError: boom' });
  assert.deepEqual(await hooks.run(name('slow'), other, 100), { kind: 'TimedOut' });
  assert.equal((await hooks.run(name('garbage'), other, 1000)).kind, 'Malformed');
  assert.equal((await hooks.run(name('nothing'), other, 1000)).kind, 'Malformed');
  assert.equal((await hooks.run(name('missing'), other, 1000)).kind, 'Threw');
});

test('a hook has no capabilities, no clock and no randomness (H3, D47)', async () => {
  assert.deepEqual(await hooks.run(name('reach'), other, 1000), {
    kind: 'Verdict',
    verdict: { kind: 'AddContext', text: 'undefined,undefined,undefined,undefined,undefined,undefined,0,0' },
  });
});
