// The shell executor (T8, 7.4) run directly on a workspace layer: the parts of
// its command language and built-ins whose behaviour is decided here.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { LayerId, Millis, utf8Decode, WorkspacePath } from '@fwa/core';
import type { ProcessEnd } from '@fwa/core';
import { WorkspaceFs } from '../src/index.ts';
import { MAX_SUBSTITUTION_DEPTH } from '@fwa/workspace-core';
import { openNodeBlockStore } from '../src/fs/node-store.ts';
import { runShell } from '../src/shell/shell.ts';
import type { ShellLimits } from '../src/shell/shell.ts';

const directories: string[] = [];

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function workspace(): { readonly fs: WorkspaceFs; readonly root: LayerId } {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-shell-'));
  directories.push(directory);
  let layers = 0;
  let clock = 1_800_000_000_000;
  return WorkspaceFs.create({
    store: openNodeBlockStore(join(directory, 'workspace.db')),
    now: () => {
      clock += 1;
      if (Millis.is(clock)) return clock;
      throw new Error('clock out of range');
    },
    newLayerId: () => {
      layers += 1;
      const id = `S${layers}`;
      if (LayerId.is(id)) return id;
      throw new Error('bad layer id');
    },
    pageCacheBytes: 4 * 1024 * 1024,
    maxFileBytes: 16 * 1024 * 1024,
    maxLayerDepth: 8,
    chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
  });
}

const ROOMY: ShellLimits = { wallMs: 60_000, memoryBytes: 1024 * 1024, outputBytes: 1024 * 1024 };

function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
}

function shell(): (command: string, limits?: ShellLimits) => { readonly end: ProcessEnd; readonly out: string; readonly err: string } {
  const { fs, root } = workspace();
  return (command, limits = ROOMY) => {
    const run = runShell({ fs: fs.view(root), cwd: WorkspacePath.root, command, limits, now: () => 0, tools: new Map() });
    return { end: run.end, out: text(run.stdout), err: text(run.stderr) };
  };
}

test('T8: each command of a pipeline runs in a subshell, so its exit, directory and variables stay inside it', () => {
  const sh = shell();
  sh('mkdir inner');
  assert.deepEqual(sh('exit 3 | cat; echo reached $?'), { end: { kind: 'Exited', code: 0 }, out: 'reached 0\n', err: '' });
  assert.equal(sh('cd inner | cat; pwd').out, '/\n');
  assert.equal(sh('x=1 | cat; echo "[$x]"').out, '[]\n');
  assert.equal(sh('echo a | exit 4; echo $?').out, '4\n', "the status of the last command is the pipeline's");
  assert.equal(sh('cd inner; pwd').out, '/inner\n', 'a command on its own still changes the shell');
});

test('T8, S7: tail holds its lines within the memory limit', () => {
  const sh = shell();
  const limits: ShellLimits = { wallMs: 60_000, memoryBytes: 64 * 1024, outputBytes: 1024 * 1024 };
  assert.deepEqual(sh('seq 1 100000 > numbers').end, { kind: 'Exited', code: 0 });
  assert.equal(sh('tail -n 2 numbers', limits).out, '99999\n100000\n', 'a few lines fit');
  assert.deepEqual(sh('tail -n 100000 numbers', limits).end, { kind: 'LimitExceeded', limit: 'Memory' });
});

test('T8: sed reads a backslash and the character after it as one escape', () => {
  const sh = shell();
  assert.equal(sh(String.raw`printf 'a\\b\n' | sed 's/a\\/X/'`).out, 'Xb\n', 'an escaped backslash does not escape the delimiter after it');
  assert.equal(sh(String.raw`echo a/b | sed 's/a\/b/X/'`).out, 'X\n', 'an escaped delimiter is the character itself');
  assert.equal(sh(String.raw`echo ab | sed 's/b/\\/'`).out, 'a\\\n', 'an escaped backslash in the replacement is one backslash');
});

test('T8: after sed quits, no later command of the script sees the line', () => {
  const sh = shell();
  assert.equal(sh(String.raw`printf 'a\nb\n' | sed -e q -e 's/a/X/'`).out, 'a\n');
});

test('T8, principle 1: rmdir and touch refuse an option they do not have, and say what they need when given no operand', () => {
  const sh = shell();
  sh('mkdir -p x/y');
  assert.deepEqual(sh('rmdir -p x/y'), { end: { kind: 'Exited', code: 2 }, out: '', err: 'rmdir: unknown option -p\n' });
  assert.equal(sh('ls -d x/y').out, 'x/y\n', 'nothing was removed');
  assert.deepEqual(sh('touch -c new'), { end: { kind: 'Exited', code: 2 }, out: '', err: 'touch: unknown option -c\n' });
  assert.notDeepEqual(sh('ls new').end, { kind: 'Exited', code: 0 }, 'nothing was made');
  assert.deepEqual(sh('rmdir'), { end: { kind: 'Exited', code: 2 }, out: '', err: 'rmdir: a directory name is needed\n' });
  assert.deepEqual(sh('touch'), { end: { kind: 'Exited', code: 2 }, out: '', err: 'touch: a file name is needed\n' });
  // After `--`, a name that starts with a dash is a name.
  assert.deepEqual(sh('touch -- -n; ls -- -n'), { end: { kind: 'Exited', code: 0 }, out: '-n\n', err: '' });
  assert.deepEqual(sh('mkdir -- -d && rmdir -- -d && echo gone'), { end: { kind: 'Exited', code: 0 }, out: 'gone\n', err: '' });
});

test('T8: command substitutions nested as deeply as the parser allows run, and one more is refused', () => {
  const run = shell();
  const nested = (levels: number): string => `echo ${'$(echo '.repeat(levels)}x${')'.repeat(levels)}`;
  assert.deepEqual(run(nested(MAX_SUBSTITUTION_DEPTH)), { end: { kind: 'Exited', code: 0 }, out: 'x\n', err: '' });
  const refused = run(nested(MAX_SUBSTITUTION_DEPTH + 1));
  assert.match(refused.err, /command substitutions nested more than 64 deep/);
});
