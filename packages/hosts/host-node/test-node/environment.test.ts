import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspacePath } from '@fwa/core';
import { environmentOption } from '../src/cli/cli-environment.ts';
import { parseCommandLine } from '../src/cli/cli-main.ts';
import { unpack } from '../src/sandbox/environment/tree.ts';
import { tempDirectory } from '../test/support.ts';

test('workspace selection requires a name and a directory, independently of the session and shell', () => {
  const parse = (...args: string[]) => parseCommandLine(['run', '--config', 'config', '--dir', 'sessions', '--session', 'one', ...args, 'hello']);
  const named = ['--workspace', 'project', '--workspaces', 'projects'];
  const selected = parse(...named, '--environment', 'docker:alpine');
  assert.equal(selected.kind, 'Line');
  assert.equal(selected.line.directory, join('sessions', 'one'));
  assert.equal(selected.line.environment, 'docker:alpine');
  assert.equal(selected.line.sandbox.kind, 'Some');
  assert.deepEqual(selected.line.sandbox.value, { name: 'project', sandboxes: 'projects', autoStart: true });
  assert.equal(parse('--workspace', 'project').kind, 'Wrong');
  assert.equal(parse('--workspaces', 'projects').kind, 'Wrong');
  assert.equal(parse('--workspace', '../other', '--workspaces', 'projects').kind, 'Wrong');
  assert.equal(parse(...named, '--sandbox', 'other').kind, 'Wrong');
});

test('environment profiles parse explicitly and never fall back on a typo', () => {
  assert.deepEqual(environmentOption('sandbox'), { kind: 'Sandbox' });
  assert.deepEqual(environmentOption('docker:example:2'), { kind: 'Docker', image: 'example:2' });
  const file = join(tempDirectory('profiles'), 'profile.json');
  writeFileSync(file, '{"kind":"Sandbox"}');
  assert.deepEqual(environmentOption(file), { kind: 'Sandbox' });
  for (const bad of ['{"kind":"Docker"}', '{"kind":"Doker"}', 'not JSON']) {
    writeFileSync(file, bad);
    assert.throws(() => environmentOption(file), /invalid environment/);
  }
});

test('a Docker response must contain one complete tree of distinct normalized paths', () => {
  const root = '/workspace';
  assert.ok(WorkspacePath.is(root));
  const read = (...fields: string[]) => unpack(Buffer.from(['0', '0', '0', ...fields, ''].join('\0')), root);
  const tree = read('D', 'sub', 'X', 'sub/a\nb', '2', 'hiEND');
  assert.equal(tree.executables.size, 1);
  assert.equal([...tree.files.values()][1]?.toString(), 'hi');
  assert.throws(() => read('D', '../outside', 'END'), /invalid/);
  assert.throws(() => read('D', 'sub', 'D', 'sub', 'END'), /duplicate/);
  assert.throws(() => read('D', 'sub/missing', 'END'), /parent/);
  assert.throws(() => read('F', 'file', '4', 'hi'), /incomplete/);
  assert.throws(() => read('D', 'dir'), /malformed/);
  assert.throws(() => read('END', 'more'), /trailing/);
});
