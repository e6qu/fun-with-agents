// The WASI tool diff (D5) through a real realm, held to GNU diff: each run of
// packages/sandbox/wasm-tools/test/fixtures/diff/runs.txt on its pair of files
// or directories, against what GNU diffutils printed for it (expect.sh there
// wrote expected/). Then diff in the shell: its exit status, its errors, and
// the path rules every tool runs under.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, WorkspacePath, octetPayload, utf8Decode } from '@fwa/core';
import type { ExecRequest, Program } from '@fwa/core';
import type { ProcessResult } from '@fwa/ports';
import { NodeWorkspace } from '../src/index.ts';
import { repoRoot, tempDirectory, workspaceOptions } from './support.ts';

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

const MIB = 1024 * 1024;
let counter = 0;
const EVERYTHING: ExecRequest['access'] = { readable: [path('/')], writable: [path('/workspace')], protected: [] };

function request(program: Program, cwd: string, access: ExecRequest['access'] = EVERYTHING): ExecRequest {
  return {
    execution: must(EffectId.parse(`main#${++counter}:exec`)),
    layer: root,
    cwd: path(cwd),
    program,
    access,
    limits: { wallMs: count(20_000), memoryBytes: count(64 * MIB), outputBytes: count(64 * 1024), hostCalls: count(50) },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 42 },
  };
}

const fixtures = join(repoRoot, 'packages/sandbox/wasm-tools/test/fixtures/diff');
const { workspace, root } = await NodeWorkspace.open(workspaceOptions(tempDirectory('wasi-diff'), ''));
after(() => workspace.terminate());

const shell = (command: string, cwd = '/workspace', access?: ExecRequest['access']): Promise<ProcessResult> =>
  workspace.exec(request({ kind: 'Shell', command }, cwd, access), () => undefined);

/** Copies the fixture tree under `from` into the workspace under `to`, which is made first. */
async function copy(from: string, to: string): Promise<void> {
  const made = await shell(`mkdir -p ${to}`, '/');
  assert.deepEqual(made.end, { kind: 'Exited', code: 0 }, text(made.stderr));
  for (const name of readdirSync(from).sort()) {
    const source = join(from, name);
    if (statSync(source).isDirectory()) {
      await copy(source, `${to}/${name}`);
      continue;
    }
    const reply = await workspace.fs({ kind: 'Write', layer: root, path: path(`${to}/${name}`), content: octetPayload(readFileSync(source)), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
    assert.equal(reply.kind, 'Written', `${to}/${name} was not written`);
  }
}
await copy(join(fixtures, 'pairs'), '/workspace/pairs');

interface Run {
  readonly pair: string;
  readonly name: string;
  readonly args: readonly string[];
}

const runs: readonly Run[] = readFileSync(join(fixtures, 'runs.txt'), 'utf8')
  .split('\n')
  .filter((line) => line !== '')
  .map((line) => {
    const [pair = '', name = '', ...args] = line.split(' ');
    return { pair, name, args };
  });

test('D5: diff prints what GNU diff prints, run by run, and exits with its status', async (t) => {
  assert.ok(runs.length >= 30, `${runs.length} runs`);
  for (const run of runs) {
    await t.test(`${run.pair}: diff ${run.args.join(' ')}`, async () => {
      const expected = readFileSync(join(fixtures, 'expected', `${run.pair}.${run.name}.txt`), 'utf8');
      const status = /\[exit ([0-9]+)\]\n$/.exec(expected);
      assert.ok(status !== null, 'the expected file ends with the exit status');
      const result = await workspace.exec(request({ kind: 'Wasi', tool: 'diff', args: run.args, stdin: '' }, `/workspace/pairs/${run.pair}`), () => undefined);
      assert.equal(text(result.stdout), expected.slice(0, status.index));
      assert.deepEqual(result.end, { kind: 'Exited', code: Number(status[1]) }, text(result.stderr));
      if (status[1] !== '2') assert.equal(text(result.stderr), '');
    });
  }
});

test('D5: diff in the shell: its status drives && and ||, its errors say what went wrong', async () => {
  const outcome = async (command: string): Promise<string> => {
    const result = await shell(command, '/workspace/pairs');
    assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, `${command}: ${text(result.stderr)}`);
    return text(result.stdout) + text(result.stderr);
  };
  assert.equal(await outcome('diff identical/a identical/b && echo same'), 'same\n');
  assert.equal(await outcome('diff -q change-end/a change-end/b || echo "status $?"'), 'Files change-end/a and change-end/b differ\nstatus 1\n');
  assert.equal(await outcome('diff -u change-middle/a change-middle/b | grep -c "^[-+][^-+]"'), '4\n');
  assert.equal(await outcome('cat add-end/b | diff add-end/a - > out.diff; echo "status $?"; head -n 1 out.diff'), 'status 1\n5a6,7\n');
  assert.equal(await outcome('diff -u add-end/a nope; echo "status $?"'), 'status 2\ndiff: nope: No such file or directory\n');
  assert.equal(await outcome('diff -x a b; echo "status $?"'), 'status 2\ndiff: invalid option -- x\nusage: diff [-u | -U n] [-r] [-q] [-N] file1 file2\n');
  assert.equal(await outcome('diff -U many a b; echo "status $?"'), "status 2\ndiff: invalid context length 'many'\n");
  assert.equal(await outcome('diff a; echo "status $?"'), 'status 2\ndiff: missing operand after a\nusage: diff [-u | -U n] [-r] [-q] [-N] file1 file2\n');
});

test('O1: diff sees only what its caller may read', async () => {
  const access: ExecRequest['access'] = { readable: [path('/workspace/pairs/tree/a')], writable: [], protected: [] };
  const hidden = await shell('diff -r . ../b', '/workspace/pairs/tree/a', access);
  assert.deepEqual(hidden.end, { kind: 'Exited', code: 2 });
  assert.equal(text(hidden.stderr), 'diff: ../b: No such file or directory\n');
  const inside = await shell('diff -r sub/deep x; echo "status $?"', '/workspace/pairs/tree/a', access);
  assert.equal(text(inside.stdout), 'Only in sub/deep: h.txt\nOnly in x: inner.txt\nstatus 1\n');
});
