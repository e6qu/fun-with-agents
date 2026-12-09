// A realm whose starter has gone (K1). A killed agent cannot end its realm,
// and a realm running a program synchronously does not see its input close
// until the program ends: one the shell cannot hear runs on for as long as it
// runs, and it holds the workspace database's write lock all the while. The
// next realm on that database, started when the session is opened again,
// ends it and opens the database as before.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Count, EffectId, Millis, WorkspacePath, textPayload } from '@fwa/core';
import type { ExecRequest, LayerId } from '@fwa/core';
import { generatePrelude } from '@fwa/codemode';
import { NodeWorkspace } from '../src/index.ts';
import { tempDirectory, workspaceOptions } from './support.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error('invalid test value');
  return result.value;
}

const path = (text: string) => must(WorkspacePath.parse(text));

/** A command the shell cannot hear a kill in: a regular expression that backtracks for far longer than any limit here. */
const UNSTOPPABLE = "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' | grep -E '^(a+)+b$'";

function exec(layer: LayerId, command: string): ExecRequest {
  return {
    execution: must(EffectId.parse('main#1:exec')),
    layer,
    cwd: path('/workspace'),
    program: { kind: 'Shell', command },
    access: { readable: [path('/')], writable: [path('/workspace')], protected: [] },
    // Far past the test: only the realm's end can stop this program.
    limits: { wallMs: must(Count.parse(600_000)), memoryBytes: must(Count.parse(128 * 1024 * 1024)), outputBytes: must(Count.parse(64 * 1024)), hostCalls: must(Count.parse(0)) },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 42 },
  };
}

test('K1: a realm left running a program by a starter that has gone is ended by the next realm on its database, which opens it', async () => {
  const options = workspaceOptions(tempDirectory('realm-orphan'), generatePrelude([]), { hardKillGraceMs: 300 });
  const first = await NodeWorkspace.open(options);
  try {
    assert.equal((await first.workspace.fs({ kind: 'MakeDirectory', layer: first.root, path: path('/workspace') })).kind, 'DirectoryMade');
    // It writes first, so the realm holds the database's write lock while the command runs.
    const running = first.workspace.exec(exec(first.root, `echo held > held.txt && ${UNSTOPPABLE}`), () => undefined);
    const firstEnded = running.then(
      (result) => `the program ended: ${result.end.kind}`,
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    );
    // Long enough for the command to begin backtracking.
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    // The first realm's starter is now gone, as when its agent is killed: the first realm is told nothing more.
    const second = await NodeWorkspace.open(options);
    try {
      assert.equal(second.database, 'Opened');
      assert.equal(second.root, first.root);
      const written = await second.workspace.fs({ kind: 'Write', layer: second.root, path: path('/workspace/after.txt'), content: textPayload('after'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
      assert.equal(written.kind, 'Written');
      // What the first realm had not committed is gone with it (S4).
      const held = await second.workspace.fs({ kind: 'Stat', layer: second.root, path: path('/workspace/held.txt') });
      assert.deepEqual(held, { kind: 'FsFailed', error: { kind: 'NotFound', path: path('/workspace/held.txt') } });
      // Its realm was ended under it.
      assert.equal(await firstEnded, 'the program ended: Killed');
    } finally {
      await second.workspace.terminate();
    }
  } finally {
    await first.workspace.terminate();
  }
});
