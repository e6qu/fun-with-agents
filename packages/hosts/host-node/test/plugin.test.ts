import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Count, EffectId, LayerId, Millis, WorkspacePath, octetPayload, textPayload, utf8Decode } from '@fwa/core';
import type { ExecRequest } from '@fwa/core';
import { NodeWorkspace } from '../src/index.ts';
import { repoRoot, tempDirectory, workspaceOptions } from './support.ts';

// A wasm tool plugin run by the workspace realm (A5, D21): the realm has no
// network and no secrets, the plugin reads only what its caller passed as
// readable, and the executor limits apply (S7).

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}
const path = (text: string) => must(WorkspacePath.parse(text));
const count = (n: number) => must(Count.parse(n));
const text = (bytes: Uint8Array): string => {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
};

const MODULE = path('/workspace/plugins/words/plugin.wasm');
const directory = tempDirectory('realm-plugin');
const opened = await NodeWorkspace.open(workspaceOptions(directory, '', { hardKillGraceMs: 300 }));
const { workspace, root } = opened;
after(() => workspace.terminate());

for (const made of ['/workspace', '/workspace/plugins', '/workspace/plugins/words', '/workspace/data', '/memory']) {
  assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path(made) })).kind, 'DirectoryMade');
}
const binary = readFileSync(join(repoRoot, 'packages/sandbox/wasm-tools/test/fixtures/plugin.wasm'));
assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: MODULE, content: octetPayload(binary), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path('/workspace/data/a.txt'), content: textPayload('abc'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path('/memory/secret.txt'), content: textPayload('abc'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');

let counter = 0;
const DECLARED: ExecRequest['access'] = { readable: [MODULE, path('/workspace/data')], writable: [], protected: [] };
function call(tool: string, input: string, limits: Partial<ExecRequest['limits']> = {}, access: ExecRequest['access'] = DECLARED): ExecRequest {
  return {
    execution: must(EffectId.parse(`main#${++counter}:tool`)),
    layer: root,
    cwd: path('/workspace'),
    program: { kind: 'Plugin', module: MODULE, tool, input },
    access,
    limits: { wallMs: count(10_000), memoryBytes: count(4 * 1024 * 1024), outputBytes: count(10_000), hostCalls: count(1), ...limits },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 42 },
  };
}
const run = (request: ExecRequest) => workspace.exec(request, () => undefined);

test('a plugin call runs in the realm: JSON in, JSON out as the value, no changes', async () => {
  const result = await run(call('count_words', '{"text":"one two three"}'));
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.deepEqual(result.value, { kind: 'Some', value: '{"words":3}' });
  assert.deepEqual(result.changes, []);
});

test('a plugin reads the paths passed as readable and no others', async () => {
  const allowed = await run(call('file_sum', '{"path":"/workspace/data/a.txt"}'));
  assert.deepEqual(allowed.value, { kind: 'Some', value: '{"size":3,"sum":294}' });
  // The file exists with the same content; the plugin is told it cannot read it.
  const outside = await run(call('file_sum', '{"path":"/memory/secret.txt"}'));
  assert.deepEqual(outside.value, { kind: 'Some', value: '{"size":-1,"sum":0}' });
  // The module itself is under the same rule: an agent cannot run a plugin from a path it could not read.
  const hidden = await run(call('count_words', '{"text":"a"}', {}, { readable: [path('/workspace/data')], writable: [], protected: [] }));
  assert.deepEqual(hidden.end, { kind: 'Exited', code: 1 });
  assert.match(text(hidden.stderr), /the plugin module \/workspace\/plugins\/words\/plugin\.wasm could not be read: NotFound/);
});

test('S7: output over the limit, a trap and a memory ceiling end the call with a reported end', async () => {
  const noisy = await run(call('repeat', '{"bytes":20000}'));
  assert.deepEqual(noisy.end, { kind: 'LimitExceeded', limit: 'Output' });
  const trapped = await run(call('trap', '{}'));
  assert.deepEqual(trapped.end, { kind: 'Exited', code: 1 });
  assert.match(text(trapped.stderr), /unreachable/);
  const grown = await run(call('grow', '{}', { memoryBytes: count(20 * 65536) }));
  assert.deepEqual(grown.value, { kind: 'Some', value: '{"pages":20}' });
  const small = await run(call('count_words', '{"text":"a"}', { memoryBytes: count(65536) }));
  assert.deepEqual(small.end, { kind: 'LimitExceeded', limit: 'Memory' });
});

test('A5: a host fault while a plugin call reads ends the run as a fault of the realm, not as a file the plugin cannot read', async () => {
  // A layer that is not there is the host's inconsistency, not something the program asked for.
  const missing = must(LayerId.parse('layer-that-is-not-there'));
  const faulted = await run({ ...call('count_words', '{"text":"a"}'), layer: missing });
  assert.equal(faulted.end.kind, 'Killed');
  assert.match(faulted.end.kind === 'Killed' ? faulted.end.detail : '', /could not serve a program's read: .*layer-that-is-not-there/);
  // A path that is not there is still the plugin's answer to handle, and the realm goes on.
  const absent = await run(call('file_sum', '{"path":"/workspace/data/none.txt"}'));
  assert.deepEqual(absent.value, { kind: 'Some', value: '{"size":-1,"sum":0}' });
});

test('7.1: a plugin that will not stop gets the realm killed, and the next call works', async () => {
  const stuck = await run(call('spin', '{}', { wallMs: count(1_500) }));
  assert.equal(stuck.end.kind, 'Killed');
  const next = await run(call('count_words', '{"text":"still here"}'));
  assert.deepEqual(next.value, { kind: 'Some', value: '{"words":2}' });
});
