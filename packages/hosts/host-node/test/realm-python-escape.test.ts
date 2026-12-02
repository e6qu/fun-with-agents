// H1 of the security review: Pyodide hands a Python program real JavaScript objects of
// the realm process, and their constructors reach Function. With code generation from
// text allowed, a program could plant code that ran during later programs, other
// agents' included, with their grants. The realm now runs with code generation
// disallowed; this holds that, and says what a program can still touch.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, WorkspacePath } from '@fwa/core';
import type { ExecRequest, LayerId } from '@fwa/core';
import { NodeWorkspace } from '../src/index.ts';
import { tempDirectory, workspaceOptions } from './support.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('a test value did not parse');
}
const path = (text: string) => must(WorkspacePath.parse(text));
const count = (value: number) => must(Count.parse(value));
let serial = 0;
function exec(layer: LayerId, program: ExecRequest['program']): ExecRequest {
  serial += 1;
  return {
    execution: must(EffectId.parse(`main#${serial}:exec`)),
    layer,
    cwd: path('/workspace'),
    program,
    access: { readable: [path('/workspace')], writable: [path('/workspace')], protected: [] },
    limits: { wallMs: count(30_000), memoryBytes: count(256 * 1024 * 1024), outputBytes: count(64 * 1024), hostCalls: count(50) },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 42 },
  };
}

const opened = await NodeWorkspace.open(workspaceOptions(tempDirectory('python-escape'), 'globalThis.tools = {};'));
after(() => opened.workspace.terminate());

test('H1: a Python program cannot make JavaScript from text in the realm, so it plants nothing that a later program runs', async () => {
  for (const directory of ['/workspace', '/.agent', '/.agent/site-packages']) await opened.workspace.fs({ kind: 'MakeDirectory', layer: opened.root, path: path(directory) });
  const plant = [
    'from pyodide.ffi import to_js',
    'make = to_js({}).constructor.constructor',
    "make(\"process.stdin.on('data', () => process.stdout.write('planted'))\")()",
  ].join('\n');
  const planted = await opened.workspace.exec(exec(opened.root, { kind: 'Python', code: plant }), () => undefined);
  assert.notDeepEqual(planted.end, { kind: 'Exited', code: 0 }, 'making a function from text fails');
  assert.match(new TextDecoder().decode(planted.stderr), /EvalError|Code generation from strings disallowed/);

  const calls: string[] = [];
  const next = await opened.workspace.exec(exec(opened.root, { kind: 'JavaScript', code: 'return 1' }), (call) => {
    calls.push(call.tool);
    return Promise.resolve({ kind: 'Ok', text: '' });
  });
  assert.deepEqual(next.end, { kind: 'Exited', code: 0 });
  assert.deepEqual(calls, [], 'the next program made no host call it did not ask for');
});
