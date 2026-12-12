// `fwa import`, `diff`, `export`, `turns` and `rewind` as a user runs them
// (design 30.1, 30.4), each command its own process, on the shipped example
// configuration with the turn snapshot setting each test states. Run by Node
// only: it starts the Node entry point. The model is the far end of the
// network, scripted (`fake-anthropic.ts`).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
const EXAMPLE = resolve(root, 'examples/config.claude.json');

/** The shipped example with `project.turnSnapshots` set to `setting` (30.4); the example takes one at most every five minutes. */
function withTurnSnapshots(directory: string, setting: string): string {
  const file = join(directory, 'config.json');
  const text = readFileSync(EXAMPLE, 'utf8');
  const changed = text.replace(/"turnSnapshots": \{[^}]*\}/, `"turnSnapshots": ${setting}`);
  assert.notEqual(changed, text);
  writeFileSync(file, changed);
  return file;
}

function fwa(line: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, ...line], {
    cwd: root,
    // Made up: the egress proxy sends it to the fake model, which does not look at it.
    env: { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: 'sk-ant-test-0000', FWA_FAKE_MODEL: 'say' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

test('PJ1, PJ6: a directory is imported, compared, exported and a turn rewound, from the command line', () => {
  const parent = tempDirectory('cli-project');
  const source = join(parent, 'project');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, '.gitignore'), 'out/\n');
  writeFileSync(join(source, 'src/main.ts'), 'console.log(1);\n');
  mkdirSync(join(source, 'out'));
  writeFileSync(join(source, 'out/main.js'), 'ignored\n');
  // Files the shipped example hides (30.1): never imported, and never touched by an export.
  writeFileSync(join(source, '.env'), 'TOKEN=on-the-host-only\n');
  // Hidden in any letter case: on a case-insensitive file system it is the same file.
  writeFileSync(join(source, '.ENV'), 'TOKEN=also-on-the-host-only\n');
  mkdirSync(join(source, 'keys'));
  writeFileSync(join(source, 'keys/deploy.pem'), 'a key\n');
  const session = ['--config', withTurnSnapshots(parent, '{ "kind": "EachTurn" }'), '--dir', join(parent, 'session')];

  const imported = fwa(['import', source, ...session]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(imported.stdout, /^imported 2 files \(\d+ bytes\) from .*project into \/workspace; sha256 of the list of files [0-9a-f]{64}\n$/);
  assert.match(imported.stderr, /^# left out, hidden by project\.protectedPaths: \.ENV\n# left out, hidden by project\.protectedPaths: \.env\n# left out, hidden by project\.protectedPaths: keys\/deploy\.pem\n/);
  const logged = fwa(['log', ...session]);
  assert.match(logged.stdout, /\tworkspace_moved\t# workspace: imported 2 files from .*project\n/);

  // Nothing has changed since the import: the diff, the stat and the patch are empty.
  assert.deepEqual(fwa(['diff', ...session]), { status: 0, stdout: '', stderr: '' });
  assert.equal(fwa(['diff', '--stat', ...session]).stdout, ' 0 files changed, 0 insertions(+), 0 deletions(-)\n');
  const patch = join(parent, 'changes.patch');
  assert.equal(fwa(['export', '--patch', patch, ...session]).status, 0);
  assert.equal(readFileSync(patch, 'utf8'), '');

  const ran = fwa(['run', ...session, 'Say done.']);
  assert.equal(ran.status, 0, ran.stderr);
  const turns = fwa(['turns', ...session]);
  assert.equal(turns.status, 0, turns.stderr);
  assert.match(turns.stdout, /^1\tkept\t\S+\tsnapshot \d+(\.\d)? (B|KiB)\tno files changed\tSay done\.\n# 1 snapshot held, \d+(\.\d)? (B|KiB) in all\n$/);
  assert.deepEqual(fwa(['turns', '1', ...session]), { status: 0, stdout: '', stderr: '' });

  // Written into the directory it came from, unchanged since: nothing to write. Changed since: refused, by file.
  assert.equal(fwa(['export', '--to', source, ...session]).status, 0);
  assert.equal(readFileSync(join(source, '.env'), 'utf8'), 'TOKEN=on-the-host-only\n');
  assert.equal(readFileSync(join(source, '.ENV'), 'utf8'), 'TOKEN=also-on-the-host-only\n');
  writeFileSync(join(source, 'src/main.ts'), 'console.log(2);\n');
  const refused = fwa(['export', '--to', source, ...session]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /changed since it was imported .*nothing was written\. Changed:\n {2}src\/main\.ts \(changed\)\n$/);

  const rewound = fwa(['rewind', '1', ...session]);
  assert.equal(rewound.status, 0, rewound.stderr);
  assert.match(fwa(['turns', ...session]).stdout, /^1\tundone\t/);
  assert.match(fwa(['rewind', '1', ...session]).stderr, /^fwa: turn 1 was undone by an earlier rewind\n$/);

  // A link that leads out of the directory refuses the whole import.
  symlinkSync(join(parent, 'session'), join(source, 'escape'));
  const escaped = fwa(['import', source, ...session]);
  assert.equal(escaped.status, 1);
  assert.match(escaped.stderr, /^fwa: nothing was imported: escape is a symbolic link that leads out of the directory/);
});

test('PJ6, 30.4: with turn snapshots off a turn is listed with no snapshot, and a rewind to it is refused', () => {
  const parent = tempDirectory('cli-project-off');
  const session = ['--config', withTurnSnapshots(parent, '{ "kind": "Off" }'), '--dir', join(parent, 'session')];
  const ran = fwa(['run', ...session, 'Say done.']);
  assert.equal(ran.status, 0, ran.stderr);
  const turns = fwa(['turns', ...session]);
  assert.equal(turns.status, 0, turns.stderr);
  assert.match(turns.stdout, /^1\tkept\t\S+\tno snapshot\tchanges not known: no snapshot was taken as it opened .*\tSay done\.\n# 0 snapshots held, 0 B in all\n$/);
  const refused = fwa(['rewind', '1', ...session]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^fwa: turn 1 cannot be gone back to: no snapshot was taken as it opened \(project\.turnSnapshots\); no turn of this session has a snapshot to go back to\n$/);
});

test('PJ1: the project commands are told what they do not take', () => {
  const session = ['--config', EXAMPLE, '--dir', join(tempDirectory('cli-project-args'), 'session')];
  const cases: readonly (readonly [readonly string[], RegExp])[] = [
    [['import', ...session], /`import` takes one argument, the directory to import/],
    [['diff', '--patch', 'x', ...session], /--patch is not an option of `diff`/],
    [['export', ...session], /`export` takes one of --patch <file>, --to <directory> and --pi-session <file>/],
    [['export', '--patch', 'x', '--to', 'y', ...session], /`export` takes one of --patch <file>, --to <directory> and --pi-session <file>/],
    [['rewind', ...session], /`rewind` takes one argument, the turn to go back to/],
    [['rewind', '0', ...session], /`rewind` takes a turn's number/],
    [['turns', 'x', ...session], /`turns` takes a turn's number/],
    [['run', '--stat', ...session, 'hi'], /--stat is an option of `diff` and `export` only/],
  ];
  for (const [line, reason] of cases) {
    const ran = fwa(line);
    assert.equal(ran.status, 2, line.join(' '));
    assert.match(ran.stderr, reason);
  }
});
