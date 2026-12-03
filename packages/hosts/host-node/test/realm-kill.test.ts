// A kill the realm does not act on (design 7.1, 32.5): the shell and the WASI
// tools run synchronously, so a Kill message waits behind them. The realm
// client then ends the realm once the grace period has passed, as at the hard
// limit, for every kill, the agent's and the user's terminals' alike. The
// realm that comes after holds the agent to the same paths and protections
// as before: ending a realm early opens nothing.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, WorkspacePath, textPayload, utf8Decode } from '@fwa/core';
import type { ExecRequest, LayerId } from '@fwa/core';
import { generatePrelude } from '@fwa/codemode';
import { NodeWorkspace } from '../src/index.ts';
import { tempDirectory, workspaceOptions } from './support.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error('invalid test value');
  return result.value;
}

const path = (text: string) => must(WorkspacePath.parse(text));
const text = (bytes: Uint8Array): string => {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
};

/** A command the shell cannot hear a kill in: a regular expression that backtracks for far longer than any limit here. */
const UNSTOPPABLE = "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' | grep -E '^(a+)+b$'";

const GRACE_MS = 300;
const EVERYTHING: ExecRequest['access'] = { readable: [path('/')], writable: [path('/workspace'), path('/.agent')], protected: [] };
let executions = 0;

function exec(layer: LayerId, command: string, wallMs: number, access: ExecRequest['access'] = EVERYTHING): ExecRequest {
  return {
    execution: must(EffectId.parse(`main#${++executions}:exec`)),
    layer,
    cwd: path('/workspace'),
    program: { kind: 'Shell', command },
    access,
    limits: { wallMs: must(Count.parse(wallMs)), memoryBytes: must(Count.parse(128 * 1024 * 1024)), outputBytes: must(Count.parse(64 * 1024)), hostCalls: must(Count.parse(0)) },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 42 },
  };
}

const opened = await NodeWorkspace.open(workspaceOptions(tempDirectory('realm-kill'), generatePrelude([]), { hardKillGraceMs: GRACE_MS }));
const { workspace, root } = opened;
after(() => workspace.terminate());
// A new workspace is empty: the directory the commands run in is made first.
assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path('/workspace') })).kind, 'DirectoryMade');

test('7.1, 32.5: a kill the shell cannot hear ends the realm after the grace period, long before the time limit; the next program runs', async () => {
  const request = exec(root, UNSTOPPABLE, 120_000);
  const started = Date.now();
  const running = workspace.exec(request, () => undefined);
  // Long enough for the realm to start and the command to begin backtracking.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  workspace.kill(request.execution);
  const result = await running;
  const took = Date.now() - started;
  assert.equal(result.end.kind, 'Killed', JSON.stringify(result.end));
  assert.ok(took < 30_000, `the kill took ${took} ms, which is the time limit's order, not the grace period's`);
  const next = await workspace.exec(exec(root, 'echo again', 10_000), () => undefined);
  assert.deepEqual(next.end, { kind: 'Exited', code: 0 });
  assert.equal(text(next.stdout), 'again\n');
});

test('7.1, L1, 32.5: after a realm was ended by a kill, an agent\'s program is held to its own paths and protected files as before', async () => {
  for (const directory of ['/workspace/pub', '/workspace/pub/out', '/workspace/private']) {
    assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path(directory) })).kind, 'DirectoryMade');
  }
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path('/workspace/private/key'), content: textPayload('secret'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path('/workspace/pub/out/locked'), content: textPayload('kept'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');

  // The agent's own stuck program, killed: the realm ends after the grace period, as for a terminal's.
  const stuck = exec(root, UNSTOPPABLE, 120_000);
  const running = workspace.exec(stuck, () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  workspace.kill(stuck.execution);
  assert.equal((await running).end.kind, 'Killed');

  const access: ExecRequest['access'] = { readable: [path('/workspace/pub')], writable: [path('/workspace/pub/out')], protected: [{ kind: 'Project', root: path('/workspace'), readOnly: ['pub/out/locked'] }] };
  const attempts = [
    ['cat /workspace/private/key', 'a path it may not read'],
    ['echo x > /workspace/private/new', 'a path it may not write'],
    ['echo x > /workspace/pub/out/locked', 'a protected file'],
    ['rm /workspace/pub/out/locked', 'a protected file'],
  ] as const;
  for (const [command, what] of attempts) {
    const result = await workspace.exec(exec(root, command, 10_000, access), () => undefined);
    assert.notDeepEqual(result.end, { kind: 'Exited', code: 0 }, `${what} is refused: ${command}`);
  }
  const allowed = await workspace.exec(exec(root, 'echo made > /workspace/pub/out/result', 10_000, access), () => undefined);
  assert.deepEqual(allowed.end, { kind: 'Exited', code: 0 }, text(allowed.stderr));
  const key = await workspace.fs({ kind: 'Read', layer: root, path: path('/workspace/private/key'), range: { kind: 'Whole' } });
  assert.ok(key.kind === 'ReadDone' && text(key.content.bytes) === 'secret');
  const locked = await workspace.fs({ kind: 'Read', layer: root, path: path('/workspace/pub/out/locked'), range: { kind: 'Whole' } });
  assert.ok(locked.kind === 'ReadDone' && text(locked.content.bytes) === 'kept', 'the protected file is as it was');
  const missing = await workspace.fs({ kind: 'Stat', layer: root, path: path('/workspace/private/new') });
  assert.notEqual(missing.kind, 'Statted', 'nothing was written where the program may not write');
});

test('32.5: a kill of a program that has ended, or was never asked for, ends no realm', async () => {
  const done = exec(root, 'echo done', 10_000);
  assert.deepEqual((await workspace.exec(done, () => undefined)).end, { kind: 'Exited', code: 0 });
  workspace.kill(done.execution);
  workspace.kill(must(EffectId.parse('main#999999:exec')));
  // A program that runs across the grace period after those kills is not ended by them.
  const started = Date.now();
  const slow = await workspace.exec(exec(root, 'seq 1 3000000 | wc -l', 60_000), () => undefined);
  const took = Date.now() - started;
  assert.deepEqual(slow.end, { kind: 'Exited', code: 0 }, text(slow.stderr));
  assert.equal(text(slow.stdout).trim(), '3000000');
  assert.ok(took > GRACE_MS * 2, `the program ran for ${took} ms, past the grace period`);
});
