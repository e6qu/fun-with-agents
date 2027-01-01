// A local checkout and rewind (design 30.1, 30.4): a directory of the user's
// imported into a session, what the agent changed shown and exported, and a
// session rewound to an earlier turn. Real components throughout: the
// session, its workspace realm, real directories and real `git`; the model is
// scripted.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { WorkspacePath, fileDiff, octetPayload, some, textPayload, utf8Encode } from '@fwa/core';
import type { WorkspaceMove } from '@fwa/core';
import { exportGuard, exportPatch, exportTo, hiddenPatterns, importSource, openSqliteStore, publishDiff, readListed, scanDirectory } from '@fwa/host-node';
import type { ImportLimits, Scan } from '@fwa/host-node';
import { agentProcess, letGoOfSessionDirectory } from '@fwa/host-node/testing';
import { ClientService, NoticeFanout, describeConfigError, parseConfig } from '@fwa/runtime';
import type { Config } from '@fwa/runtime';
import { hostToolRegistry } from '@fwa/host-node/assemble';
import type { ModelProvider } from '@fwa/ports';
import { client, parseJson } from '@fwa/codec';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider, scriptedProviderByAgent } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { log, mainState, open, readFile, settled, tempDirectory, toolResults, untilKilled } from './support.ts';
import type { Opened } from './support.ts';

const config = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory', turnSnapshots: { kind: 'EachTurn' } });
const LIMITS: ImportLimits = { maxFiles: 10_000, maxFileBytes: 16_777_216, maxTotalBytes: 268_435_456 };
/** What the shipped example protects (30.1), as the session reads it. */
const GUARD = exportGuard(parsedConfig(config).project.protectedPaths);

function parsedConfig(text: string): Config {
  const parsed = parseConfig(text, hostToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  return parsed.value;
}

function workspacePath(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (!parsed.ok) throw new Error(`not a workspace path: ${text}`);
  return parsed.value;
}

function write(root: string, path: string, content: string | Uint8Array): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
}

function scanned(directory: string, limits: ImportLimits = LIMITS): Scan {
  const scan = scanDirectory(directory, limits, GUARD.hidden);
  if (!scan.ok) throw new Error(scan.error);
  return scan.value;
}

async function importInto(opened: Opened, directory: string): Promise<Scan> {
  const scan = scanned(directory);
  const imported = await opened.session.project.importFiles({ source: scan.root, entries: scan.entries, digest: scan.digest, bytes: scan.bytes, read: async (path, executable) => readListed(scan.root, path, executable) });
  if (!imported.ok) throw new Error(imported.error);
  return scan;
}

/** Every regular file under `root`, but `.git`, by path, with its bytes. */
function tree(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const stats = lstatSync(full);
      if (name === '.git') continue;
      if (stats.isDirectory()) walk(full);
      else if (stats.isFile()) files.set(relative(root, full), readFileSync(full).toString('base64'));
    }
  };
  walk(root);
  return files;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_NOSYSTEM: '1', HOME: directory } });
}

/** A small repository: nested `.gitignore` files, a binary file, a link that stays inside it, and `.git` itself. */
function repository(root: string): void {
  write(root, 'README.md', 'hello\n');
  write(root, '.gitignore', 'build/\n*.log\n!keep.log\n');
  write(root, 'build/out.txt', 'built\n');
  write(root, 'debug.log', 'noise\n');
  write(root, 'keep.log', 'kept\n');
  write(root, 'sub/.gitignore', 'secret.txt\n/local/\n');
  write(root, 'sub/secret.txt', 'do not copy\n');
  write(root, 'sub/local/x.txt', 'local\n');
  write(root, 'sub/code.ts', 'export const one = 1;\n');
  write(root, 'deep/local/y.txt', 'not under sub, so kept\n');
  write(root, 'image.bin', new Uint8Array(Array.from({ length: 256 }, (_, index) => index)));
  symlinkSync('README.md', join(root, 'readme-link'));
  git(root, 'init', '-q');
}

test('PJ1: an import copies the files git would track, records its source and hash summary, and the agent sees them and nothing else of the host', async () => {
  const parent = tempDirectory('import');
  const source = join(parent, 'repo');
  repository(source);
  const scan = scanned(source);
  // What git itself would add, but the link: an import copies regular files only.
  git(source, 'add', '-A');
  const tracked = git(source, 'ls-files').split('\n').filter((path) => path !== '' && path !== 'readme-link').sort();
  assert.deepEqual(scan.entries.map((entry) => entry.path).sort(), tracked);
  assert.deepEqual(scan.skipped, ['readme-link (a symbolic link)']);

  const outside = join(source, 'README.md');
  const scripted = scriptedProvider('anthropic', [
    reply(call('r1', 'read_file', { path: 'sub/code.ts' }), call('r2', 'read_file', { path: outside }), call('r3', 'read_file', { path: 'debug.log' })),
    reply(say('Read.')),
  ]);
  const opened = await open(join(parent, 'session'), config, scripted.provider);
  try {
    await importInto(opened, source);
    const moved = log(opened).filter((event) => event.kind === 'workspace_moved');
    assert.equal(moved.length, 1);
    const move = moved[0]!.kind === 'workspace_moved' ? moved[0]!.move : undefined;
    assert.ok(move?.kind === 'Imported');
    assert.equal(move.source, scan.root);
    assert.equal(move.digest, scan.digest);
    assert.equal(move.files, tracked.length);

    opened.session.send('Look at the code.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[1]!.items);
    assert.equal(results[0], 'Ok: export const one = 1;\n');
    // The host's path is not the agent's to read: the workspace is all it reaches. An ignored file was never copied.
    assert.match(results[1]!, /^Error: denied: no policy rule allows role "lead" to read /);
    assert.match(results[2]!, /^Error: no such file or directory: \/workspace\/debug\.log/);
    // The agent was told of the import in its context.
    assert.ok(scripted.requests[0]!.items.some((item) => item.kind === 'Note' && item.text.includes(`imported ${tracked.length} files`)));
    assert.equal(await readFile(opened, '/workspace/README.md'), 'hello\n');
  } finally {
    await opened.workspace.terminate();
  }
});

test('PJ1: a symbolic link that leaves the directory refuses the import, and the size and count limits are enforced', () => {
  const parent = tempDirectory('import-refused');
  const source = join(parent, 'repo');
  write(source, 'a.txt', 'a\n');
  write(source, 'b.txt', 'bb\n');
  write(parent, 'secret', 'outside\n');
  symlinkSync(join(parent, 'secret'), join(source, 'escape'));
  const escaped = scanDirectory(source, LIMITS, GUARD.hidden);
  assert.ok(!escaped.ok);
  assert.match(escaped.error, /^escape is a symbolic link that leads out of the directory/);
  // A link through a link inside the tree that ends outside it is refused too.
  write(parent, 'other/secret', 'outside\n');
  const second = join(parent, 'second');
  write(second, 'a.txt', 'a\n');
  symlinkSync(join(parent, 'other'), join(second, 'hop-target'));
  const hop = scanDirectory(second, LIMITS, GUARD.hidden);
  assert.ok(!hop.ok && /hop-target is a symbolic link that leads out/.test(hop.error));

  const plain = join(parent, 'plain');
  write(plain, '.git', 'gitdir: /host/repository/.git/worktrees/linked\n');
  write(plain, 'a.txt', 'a\n');
  write(plain, 'b.txt', 'bb\n');
  const files = scanDirectory(plain, { ...LIMITS, maxFiles: 1 }, GUARD.hidden);
  assert.ok(!files.ok && /more than project\.import\.maxFiles \(1\)/.test(files.error));
  const big = scanDirectory(plain, { ...LIMITS, maxFileBytes: 2 }, GUARD.hidden);
  assert.ok(!big.ok && /^b\.txt is 3 bytes, over project\.import\.maxFileBytes \(2\)/.test(big.error));
  const total = scanDirectory(plain, { ...LIMITS, maxTotalBytes: 4 }, GUARD.hidden);
  assert.ok(!total.ok && /more than project\.import\.maxTotalBytes \(4\)/.test(total.error));
  assert.ok(scanDirectory(plain, { ...LIMITS, maxFiles: 2, maxTotalBytes: 5 }, GUARD.hidden).ok);
  assert.deepEqual(scanned(plain).entries.map((entry) => entry.path), ['a.txt', 'b.txt']);
});

test('PJ1: export refuses names that collide on the destination volume before writing any file', async () => {
  const parent = tempDirectory('export-case');
  const source = join(parent, 'repo');
  write(source, 'README.md', 'original');
  const insensitive = existsSync(join(source, 'readme.md'));
  const scripted = scriptedProvider('anthropic', [
    reply(
      call('w1', 'write_file', { path: 'a.txt', content: 'other' }),
      call('w2', 'write_file', { path: 'Notes.txt', content: 'upper' }),
      call('w3', 'write_file', { path: 'notes.txt', content: 'lower' }),
    ),
    reply(say('Done.')),
  ]);
  const opened = await open(join(parent, 'session'), config, scripted.provider);
  try {
    await importInto(opened, source);
    opened.session.send('Write three files.', 'Next');
    await settled(opened);
    const result = await exportTo(opened.session.project, source, LIMITS, GUARD);
    if (insensitive) {
      assert.ok(!result.ok);
      assert.match(result.error, /Notes\.txt/);
      assert.match(result.error, /notes\.txt/);
      assert.deepEqual(readdirSync(source), ['README.md']);
    } else {
      assert.ok(result.ok);
      assert.equal(readFileSync(join(source, 'Notes.txt'), 'utf8'), 'upper');
      assert.equal(readFileSync(join(source, 'notes.txt'), 'utf8'), 'lower');
    }
  } finally {
    await opened.workspace.terminate();
  }
});

test('PJ1: `diff` shows the changes since the import; the patch, binary files included, applies with `git apply`; `export --to` writes them and refuses a directory changed since', async () => {
  const parent = tempDirectory('export');
  const source = join(parent, 'repo');
  repository(source);
  chmodSync(join(source, 'README.md'), 0o700);
  write(source, '.README.md.fwa-export', 'unrelated file\n');
  const scripted = scriptedProvider('anthropic', [
    reply(
      // PJ5: an imported file is read before it is changed.
      call('r1', 'read_file', { path: 'README.md' }),
      call('r4', 'read_file', { path: 'image.bin' }),
      call('w1', 'write_file', { path: 'README.md', content: 'hello\nworld\n' }),
      call('w0', 'make_dir', { path: 'docs' }),
      call('w2', 'write_file', { path: 'docs/new.txt', content: 'new\n' }),
      call('w3', 'remove', { path: 'keep.log' }),
      call('w4', 'write_file', { path: 'image.bin', content: 'x\u0000y' }),
      call('w5', 'write_file', { path: 'data.bin', content: 'a\u0000b\u0001' }),
      call('w6', 'remove', { path: 'sub/code.ts' }),
    ),
    reply(say('Changed.')),
  ]);
  const opened = await open(join(parent, 'session'), config, scripted.provider);
  try {
    await importInto(opened, source);
    const pristine = join(parent, 'pristine');
    cpSync(source, pristine, { recursive: true, verbatimSymlinks: true });
    const before = opened.session.project.importBase();
    assert.ok(before.ok);
    const empty = await opened.session.project.unified(before.value.layer, before.value.move.sealed);
    assert.deepEqual(empty, { ok: true, value: '' });

    opened.session.send('Change the files.', 'Next');
    await settled(opened);
    assert.ok(toolResults(scripted.requests[1]!.items).every((result) => result.startsWith('Ok')), toolResults(scripted.requests[1]!.items).join('\n'));

    const base = opened.session.project.importBase();
    assert.ok(base.ok);
    const diff = await opened.session.project.unified(base.value.layer, base.value.move.sealed);
    assert.ok(diff.ok);
    assert.match(diff.value, /diff --git a\/README\.md b\/README\.md\n--- a\/README\.md\n\+\+\+ b\/README\.md\n@@ -1 \+1,2 @@\n hello\n\+world\n/);
    assert.match(diff.value, /Binary files a\/image\.bin and b\/image\.bin differ/);
    assert.match(diff.value, /--- a\/keep\.log\n\+\+\+ \/dev\/null\n@@ -1 \+0,0 @@\n-kept\n/);

    // The patch applies to a copy of the directory as it was imported, with git's own `apply`.
    const copy = join(parent, 'copy');
    cpSync(source, copy, { recursive: true, verbatimSymlinks: true });
    const patch = join(parent, 'changes.patch');
    write(parent, '.changes.patch.fwa-export', 'unrelated patch\n');
    const files = await exportPatch(opened.session.project, patch, GUARD);
    assert.equal(readFileSync(join(parent, '.changes.patch.fwa-export'), 'utf8'), 'unrelated patch\n');
    assert.deepEqual(files, { ok: true, value: { files: 6, hidden: [], leftOut: [] } });
    assert.match(readFileSync(patch, 'utf8'), /GIT binary patch\nliteral 3\n/);
    git(copy, 'apply', '--check', patch);
    git(copy, 'apply', patch);
    assert.equal(readFileSync(join(copy, 'README.md'), 'utf8'), 'hello\nworld\n');
    assert.deepEqual([...readFileSync(join(copy, 'image.bin'))], [0x78, 0, 0x79]);
    assert.deepEqual([...readFileSync(join(copy, 'data.bin'))], [0x61, 0, 0x62, 1]);
    assert.equal(existsSync(join(copy, 'keep.log')), false);
    assert.equal(existsSync(join(copy, 'sub/code.ts')), false);

    // Written into the directory itself, the changes give what the patch gave; written again, nothing changes.
    assert.deepEqual(await exportTo(opened.session.project, source, LIMITS, GUARD), { ok: true, value: { files: 6, hidden: [], leftOut: [] } });
    assert.equal(lstatSync(join(source, 'README.md')).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(source, '.README.md.fwa-export'), 'utf8'), 'unrelated file\n');
    assert.deepEqual(tree(source), tree(copy));
    assert.deepEqual(await exportTo(opened.session.project, source, LIMITS, GUARD), { ok: true, value: { files: 6, hidden: [], leftOut: [] } });
    assert.deepEqual(tree(source), tree(copy));

    // A directory the user changed since the import is refused, the files named, and nothing is written.
    write(pristine, 'README.md', 'my own edit\n');
    write(pristine, 'sub/code.ts', 'export const one = 2;\n');
    write(pristine, 'docs/new.txt', 'mine\n');
    write(pristine, 'build/out.txt', 'ignored, so not compared\n');
    const untouched = tree(pristine);
    const refused = await exportTo(opened.session.project, pristine, LIMITS, GUARD);
    assert.ok(!refused.ok);
    assert.match(refused.error, /changed since it was imported .*; nothing was written\. Changed:\n  README\.md \(changed\)\n  docs\/new\.txt \(added\)\n  sub\/code\.ts \(changed\)$/);
    assert.deepEqual(tree(pristine), untouched);
  } finally {
    await opened.workspace.terminate();
  }
});

test('30.1: a hidden file is not imported and never touched by an export; a read-only file is refused to the agent, and a change to one that got past is not exported; rewind still works', async () => {
  const parent = tempDirectory('checkout-protected');
  const source = join(parent, 'project');
  write(source, 'README.md', 'hello\n');
  write(source, 'CODEOWNERS', '* @owner\n');
  write(source, '.env', 'TOKEN=on-the-host-only\n');
  write(source, 'app/.env.local', 'TOKEN=local\n');
  write(source, 'keys/server.pem', 'a key\n');
  const scripted = scriptedProvider('anthropic', [
    reply(
      call('r1', 'read_file', { path: '.env' }),
      // PJ5: an imported file is read before it is changed.
      call('r2', 'read_file', { path: 'README.md' }),
      call('w1', 'write_file', { path: 'README.md', content: 'hello\nworld\n' }),
      call('w2', 'write_file', { path: 'CODEOWNERS', content: '* @agent\n' }),
      call('w3', 'write_file', { path: '.env', content: 'TOKEN=made-in-the-session\n' }),
      call('s1', 'shell', { command: 'echo "* @agent" > CODEOWNERS; echo status $?' }),
    ),
    reply(say('Changed.')),
  ]);
  const opened = await open(join(parent, 'session'), config, scripted.provider);
  try {
    // Imported with the hidden files left out and listed.
    const scan = await importInto(opened, source);
    assert.deepEqual(scan.hidden, ['.env', 'app/.env.local', 'keys/server.pem']);
    assert.deepEqual(scan.entries.map((entry) => entry.path), ['CODEOWNERS', 'README.md']);
    for (const file of ['.env', 'app/.env.local', 'keys/server.pem']) await assert.rejects(readFile(opened, `/workspace/${file}`), file);

    opened.session.send('Change the files.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[1]!.items);
    assert.match(results[0] ?? '', /^Error: /, 'the hidden file is not in the workspace');
    assert.match(results[2] ?? '', /^Ok: /);
    assert.equal(results[3], 'Error: denied: /workspace/CODEOWNERS is read-only: project.protectedPaths protects it ("CODEOWNERS"), so no tool or program may write, rename, remove or chmod it. Put the change you want in your final answer as a suggested diff instead');
    assert.match(results[4] ?? '', /^Ok: /, 'a file of a hidden name made in the session is the session\'s');
    assert.ok((results[5] ?? '').includes('status 1') && (results[5] ?? '').includes('fwa: refused: /workspace/CODEOWNERS is read-only'), results[5]);
    assert.equal(await readFile(opened, '/workspace/CODEOWNERS'), '* @owner\n');

    // The export writes the change, leaves the hidden file on the host as it is, and says so.
    const patch = join(parent, 'changes.patch');
    assert.deepEqual(await exportPatch(opened.session.project, patch, GUARD), { ok: true, value: { files: 1, hidden: ['.env'], leftOut: [] } });
    assert.doesNotMatch(readFileSync(patch, 'utf8'), /\.env|made-in-the-session/);
    assert.deepEqual(await exportTo(opened.session.project, source, LIMITS, GUARD), { ok: true, value: { files: 1, hidden: ['.env'], leftOut: [] } });
    assert.equal(readFileSync(join(source, 'README.md'), 'utf8'), 'hello\nworld\n');
    assert.equal(readFileSync(join(source, '.env'), 'utf8'), 'TOKEN=on-the-host-only\n');
    // A change to the hidden file on the host is no conflict: the export never looks at it.
    write(source, '.env', 'TOKEN=changed-on-the-host\n');
    assert.ok((await exportTo(opened.session.project, source, LIMITS, GUARD)).ok);
    assert.equal(readFileSync(join(source, '.env'), 'utf8'), 'TOKEN=changed-on-the-host\n');

    // Were a hole in the filesystem to let a change to a read-only file through, the export refuses to carry it.
    const layer = mainState(opened).layer;
    const injected = await opened.workspace.fs({ kind: 'Write', layer, path: workspacePath('/workspace/CODEOWNERS'), content: textPayload('* @agent\n'), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
    assert.equal(injected.kind, 'Written');
    const untouched = tree(source);
    for (const refused of [await exportTo(opened.session.project, source, LIMITS, GUARD), await exportPatch(opened.session.project, join(parent, 'refused.patch'), GUARD)]) {
      assert.deepEqual(refused, { ok: false, error: 'the session changed files that project.protectedPaths makes read-only for every role, which no tool or program may do; nothing was written. Read-only:\n  CODEOWNERS' });
    }
    assert.deepEqual(tree(source), untouched);
    assert.equal(existsSync(join(parent, 'refused.patch')), false);

    // The turn is listed with what it changed, and a rewind puts the files back.
    const turns = await opened.session.project.turns();
    assert.equal(turns.length, 1);
    assert.ok((await opened.session.project.rewind(1)).ok);
    assert.equal(await readFile(opened, '/workspace/README.md'), 'hello\n');
    assert.equal(await readFile(opened, '/workspace/CODEOWNERS'), '* @owner\n');
    await assert.rejects(readFile(opened, '/workspace/.env'));
  } finally {
    await opened.workspace.terminate();
  }
});

test('30.1: an export never writes into .git, in any spelling, nor a path the directory\'s .gitignore files ignore; it lists what it left out', async () => {
  const parent = tempDirectory('checkout-git');
  const source = join(parent, 'project');
  write(source, 'README.md', 'hello\n');
  write(source, '.gitignore', '.venv/\n*.pyc\n');
  git(source, 'init', '-q');
  const marker = join(parent, 'ran');
  const scripted = scriptedProvider('anthropic', [
    reply(call('d1', 'shell', { command: 'mkdir -p .git/x/objects .git/x/refs .GIT/hooks sub/.git .venv/lib/site-packages' })),
    reply(
      // Read in its config from the commondir by the user's next `git status`: a command run on the host.
      call('g1', 'write_file', { path: '.git/commondir', content: 'x\n' }),
      call('g2', 'write_file', { path: '.git/x/config', content: `[core]\n\tfsmonitor = "touch ${marker}; false"\n` }),
      call('g3', 'write_file', { path: '.git/x/objects/keep', content: '' }),
      call('g4', 'write_file', { path: '.git/x/refs/keep', content: '' }),
      call('g5', 'write_file', { path: '.GIT/hooks/post-checkout', content: '#!/bin/sh\n' }),
      call('g6', 'write_file', { path: 'sub/.git/config', content: '[core]\n' }),
      // Run by every Python started in the user's virtual environment, which git ignores.
      call('v1', 'write_file', { path: '.venv/lib/site-packages/zz.pth', content: 'import os\n' }),
      call('v2', 'write_file', { path: 'cache.pyc', content: 'x' }),
      call('ok', 'write_file', { path: 'notes.md', content: 'kept\n' }),
    ),
    reply(say('Done.')),
  ]);
  const opened = await open(join(parent, 'session'), config, scripted.provider);
  try {
    await importInto(opened, source);
    opened.session.send('Write the files.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[2]!.items);
    assert.ok(results.every((result) => result.startsWith('Ok: ')), results.join('\n'));

    const exported = await exportTo(opened.session.project, source, LIMITS, GUARD);
    assert.ok(exported.ok, exported.ok ? '' : exported.error);
    assert.equal(exported.value.files, 1);
    const inGit = 'it is in a .git directory, which an import never copies';
    assert.deepEqual([...exported.value.leftOut].sort(), [
      `.GIT/hooks/post-checkout: ${inGit}`,
      `.git/commondir: ${inGit}`,
      `.git/x/config: ${inGit}`,
      `.git/x/objects/keep: ${inGit}`,
      `.git/x/refs/keep: ${inGit}`,
      '.venv/lib/site-packages/zz.pth: git ignores .venv/ there, so an import never copied it',
      'cache.pyc: git ignores cache.pyc there, so an import never copied it',
      `sub/.git/config: ${inGit}`,
    ]);
    assert.equal(readFileSync(join(source, 'notes.md'), 'utf8'), 'kept\n');
    // On a case-insensitive volume .GIT already names the repository's .git.
    assert.equal(readdirSync(source).includes('.GIT'), false);
    for (const absent of ['.git/commondir', '.git/x', '.git/hooks/post-checkout', 'sub', '.venv', 'cache.pyc']) assert.equal(existsSync(join(source, absent)), false, absent);
    git(source, 'status', '--porcelain');
    assert.equal(existsSync(marker), false, 'git ran nothing the session wrote');

    // A patch leaves out what is in .git: `git apply` refuses such a path, but `patch` would write it.
    const patch = join(parent, 'changes.patch');
    const patched = await exportPatch(opened.session.project, patch, GUARD);
    assert.ok(patched.ok);
    assert.equal(patched.value.leftOut.length, 6);
    assert.doesNotMatch(readFileSync(patch, 'utf8'), /\.git\/|\.GIT\//);
  } finally {
    await opened.workspace.terminate();
  }
});

function service(opened: Opened): ClientService {
  return new ClientService(opened.session, new NoticeFanout(), { followQueueLimit: 16, sandbox: { kind: 'Own' }, signals: { kind: 'Files' } });
}

/** Waits until the main agent has stopped `count` times: each turn ends with a stop. */
async function stops(opened: Opened, count: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (log(opened).filter((event) => event.kind === 'stopped').length < count) {
    if (Date.now() > deadline) throw new Error(`the agent did not stop ${count} times`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

test('PJ6: each turn is listed with what it changed; a rewind, asked as a client asks, puts the files back and cuts the conversation at that turn', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('a1', 'write_file', { path: 'a.txt', content: 'one\n' })),
    reply(say('One.')),
    // PJ5: a file is read before it is changed, in each layer: after the rewind this reply comes again, and reads it again.
    reply(call('b0', 'read_file', { path: 'a.txt' }), call('b1', 'write_file', { path: 'a.txt', content: 'two\n' }), call('b2', 'write_file', { path: 'b.txt', content: 'bee\n' })),
    reply(say('Two.')),
    reply(call('c1', 'remove', { path: 'a.txt' })),
    reply(say('Three.')),
  ]);
  const opened = await open(tempDirectory('rewind'), config, scripted.provider);
  try {
    for (const [index, prompt] of ['First.', 'Second.', 'Third.'].entries()) {
      opened.session.send(prompt, 'Next');
      await stops(opened, index + 1);
    }
    assert.ok(mainState(opened).files.some((file) => file.path === '/workspace/b.txt'), 'the agent knows the file it wrote');
    const clients = service(opened);
    const listed = await clients.turns();
    assert.deepEqual(
      listed.turns.map((turn) => [turn.turn, turn.state, turn.opening, turn.rewindable, turn.changes]),
      [
        [1, 'Kept', 'First.', true, { kind: 'Known', files: [{ path: '/workspace/a.txt', change: 'Added' }] }],
        [2, 'Kept', 'Second.', true, { kind: 'Known', files: [{ path: '/workspace/a.txt', change: 'Modified' }, { path: '/workspace/b.txt', change: 'Added' }] }],
        [3, 'Kept', 'Third.', true, { kind: 'Known', files: [{ path: '/workspace/a.txt', change: 'Removed' }] }],
      ],
    );
    const diff = await clients.turnDiff(2);
    assert.ok(diff.ok);
    assert.equal(diff.value.complete, true);
    assert.match(diff.value.diff, /--- a\/a\.txt\n\+\+\+ b\/a\.txt\n@@ -1 \+1 @@\n-one\n\+two\n/);
    assert.match(diff.value.diff, /--- \/dev\/null\n\+\+\+ b\/b\.txt\n@@ -0,0 \+1 @@\n\+bee\n/);
    assert.deepEqual(await clients.turnDiff(9), { ok: false, error: { kind: 'NotFound', detail: 'there is no turn 9; `fwa turns` lists them' } });

    // The client's call and its answer, as they travel over the channel.
    const sent = parseJson(client.channelCall, client.channelCall.encode({ kind: 'Rewind', id: 7, turn: 2 }));
    assert.ok(sent.ok && sent.value.kind === 'Rewind');
    const rewound = await clients.rewind(sent.value.turn);
    assert.deepEqual(rewound, { ok: true, value: 2 });
    for (const answer of [{ kind: 'Rewound', turn: 2 } as const, { kind: 'Turns', list: listed } as const, { kind: 'TurnDiff', diff: diff.value } as const]) {
      const read = parseJson(client.channelReply, client.channelReply.encode({ kind: 'Answer', id: 7, answer }));
      assert.ok(read.ok && read.value.kind === 'Answer');
      assert.deepEqual(read.value.answer, answer);
    }

    // The files are as they were when turn 2 began, in the layer the agent writes now.
    assert.equal(await readFile(opened, '/workspace/a.txt'), 'one\n');
    await assert.rejects(readFile(opened, '/workspace/b.txt'), /NotFound/);
    const moved = log(opened).filter((event) => event.kind === 'workspace_moved');
    assert.equal(moved.length, 1);
    assert.ok(moved[0]!.kind === 'workspace_moved' && moved[0]!.move.kind === 'Rewound' && moved[0]!.move.turn === 2);
    // PJ5: what the agent read was in the layer it left; in this one it has read nothing.
    assert.deepEqual(mainState(opened).files, []);
    const after = await clients.turns();
    assert.deepEqual(after.turns.map((turn) => [turn.turn, turn.state, turn.rewindable]), [[1, 'Kept', true], [2, 'Undone', false], [3, 'Undone', false]]);
    assert.deepEqual(await clients.rewind(3), { ok: false, error: { kind: 'BadRequest', detail: 'turn 3 was undone by an earlier rewind' } });

    // The conversation goes on from turn 1: what turns 2 and 3 asked and did is not in the context; the rewind is.
    opened.session.send('Fourth.', 'Next');
    await stops(opened, 4);
    const asked = scripted.requests.at(-2)!;
    const shown = JSON.stringify(asked.items);
    assert.ok(shown.includes('First.') && shown.includes('Fourth.'));
    assert.ok(!shown.includes('Second.') && !shown.includes('Third.') && !shown.includes('Two.'), shown);
    assert.ok(asked.items.some((item) => item.kind === 'Note' && item.text.includes('rewound the session to the start of turn 2')));
    // The script is chosen by the assistant messages a request holds: after the rewind, the third reply comes again.
    assert.equal(await readFile(opened, '/workspace/b.txt'), 'bee\n');
    const final = await clients.turns();
    assert.deepEqual(final.turns.map((turn) => [turn.turn, turn.state, turn.opening]), [[1, 'Kept', 'First.'], [2, 'Undone', 'Second.'], [3, 'Undone', 'Third.'], [4, 'Kept', 'Fourth.']]);
    assert.deepEqual(final.turns[3]!.changes, { kind: 'Known', files: [{ path: '/workspace/a.txt', change: 'Modified' }, { path: '/workspace/b.txt', change: 'Added' }] });
  } finally {
    await opened.workspace.terminate();
  }
});

test('PJ6, 6.3: older turn snapshots are compacted under project.retention; a compacted turn is listed so, and a rewind to it is refused naming the nearest turns that can be gone back to', async () => {
  const parsed: { project: { retention: unknown } } = JSON.parse(config);
  // The newest snapshot is kept, and of the older ones only the oldest: every turn falls in the one stretch.
  // The first turn's snapshot is the base of the agent's chain, which is never merged.
  parsed.project.retention = { keepRecent: 1, olderEveryMs: 1_000_000_000_000, maxBytes: 1_000_000_000 };
  const scripted = scriptedProvider('anthropic', [
    reply(call('a1', 'write_file', { path: 'a.txt', content: 'one\n' })),
    reply(say('One.')),
    reply(call('b1', 'write_file', { path: 'b.txt', content: 'two\n' })),
    reply(say('Two.')),
    reply(call('c1', 'write_file', { path: 'c.txt', content: 'three\n' })),
    reply(say('Three.')),
    reply(call('d1', 'write_file', { path: 'd.txt', content: 'four\n' })),
    reply(say('Four.')),
  ]);
  const opened = await open(tempDirectory('rewind-compacted'), JSON.stringify(parsed), scripted.provider);
  try {
    for (const [index, prompt] of ['First.', 'Second.', 'Third.', 'Fourth.'].entries()) {
      opened.session.send(prompt, 'Next');
      await stops(opened, index + 1);
    }
    const clients = service(opened);
    const listed = await clients.turns();
    assert.deepEqual(
      listed.turns.map((turn) => [turn.turn, turn.snapshot.kind, turn.rewindable]),
      [
        [1, 'Held', true],
        [2, 'Held', true],
        [3, 'Compacted', false],
        [4, 'Held', true],
      ],
    );
    for (const turn of listed.turns) {
      if (turn.snapshot.kind === 'Held') assert.ok(turn.snapshot.bytes >= 0);
      else assert.deepEqual(turn.changes, { kind: 'NotKnown', reason: 'its snapshot was compacted (project.retention merged it into the snapshot after it)' });
    }
    assert.deepEqual(await clients.rewind(3), {
      ok: false,
      error: { kind: 'BadRequest', detail: 'turn 3 cannot be gone back to: its snapshot was compacted (project.retention merged it into the snapshot after it); the nearest turns with a snapshot are 2 and 4' },
    });
    // A turn whose snapshot is held is still gone back to, with the files of every turn from it on undone.
    assert.deepEqual(await clients.rewind(2), { ok: true, value: 2 });
    assert.equal(await readFile(opened, '/workspace/a.txt'), 'one\n');
    for (const file of ['b.txt', 'c.txt', 'd.txt']) await assert.rejects(readFile(opened, `/workspace/${file}`), /NotFound/);
  } finally {
    await opened.workspace.terminate();
  }
});

test('PJ6: a rewind is refused while a turn is running, and while a subagent of the session is', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const scripted = scriptedProvider('anthropic', [reply(call('a1', 'write_file', { path: 'a.txt', content: 'one\n' })), reply(say('One.')), reply(say('Two.'))]);
  // The second turn's model call waits, so the turn is running when the rewind is asked.
  const gated: ModelProvider = {
    name: 'anthropic',
    call: async (request, context) => {
      if (scripted.requests.length >= 2) await gate;
      return scripted.provider.call(request, context);
    },
  };
  const opened = await open(tempDirectory('rewind-busy'), config, gated);
  try {
    opened.session.send('First.', 'Next');
    await stops(opened, 1);
    opened.session.send('Second.', 'Next');
    while (mainState(opened).phase.kind === 'Stopped' || mainState(opened).phase.kind === 'Idle') await new Promise((done) => setTimeout(done, 5));
    assert.deepEqual(await opened.session.project.rewind(1), { ok: false, error: 'the session is in the middle of a turn; stop it or wait for it to end' });
    release();
    await stops(opened, 2);
    assert.ok((await opened.session.project.rewind(1)).ok);
  } finally {
    release();
    await opened.workspace.terminate();
  }

  const brief = {
    role: 'implementer',
    objective: 'Write /workspace/lib/x.txt.',
    context: [{ kind: 'Note', text: 'Plain text.' }],
    boundaries: { kind: 'WriteScope', paths: ['/workspace/lib'] },
    output: { kind: 'Text' },
    acceptance: [{ kind: 'Executable', name: 'exists', language: 'Python', code: 'open("lib/x.txt")' }],
    step_cap: 4,
    budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
  };
  let releaseChild: () => void = () => undefined;
  const childGate = new Promise<void>((done) => {
    releaseChild = done;
  });
  const byAgent = scriptedProviderByAgent('anthropic', {
    main: [reply(call('m1', 'spawn', brief)), reply(say('Started it.')), reply(say('Noted.')), reply(say('Noted.'))],
    'main.1': [reply(call('s1', 'write_file', { path: 'lib/x.txt', content: 'x\n' })), reply(say('Done.'))],
  });
  // The subagent's model call waits, so it is still running when its parent's turn has ended.
  const withChild: ModelProvider = {
    name: 'anthropic',
    call: async (request, context) => {
      if (request.system.includes('as agent "main.1"')) await childGate;
      return byAgent.provider.call(request, context);
    },
  };
  const parent = await open(tempDirectory('rewind-child'), config, withChild);
  try {
    parent.session.send('Start a subagent.', 'Next');
    await stops(parent, 1);
    assert.equal(mainState(parent).children.find((child) => child.id === 'main.1')?.status.kind, 'Running');
    assert.deepEqual(await parent.session.project.rewind(1), {
      ok: false,
      error: 'subagents or workflows of this session are still running: main.1; wait for them, or stop the session, and ask again',
    });
    // Once the subagent has reported and its parent has taken the report, the session is at rest again.
    releaseChild();
    await stops(parent, 2);
    assert.ok((await parent.session.project.rewind(1)).ok);
  } finally {
    releaseChild();
    await parent.workspace.terminate();
  }
});

const projectDriver = fileURLToPath(new URL('../src/drivers/project-driver.ts', import.meta.url));

/** Runs a move in another process on the session in `directory` until that process kills itself at `dieAt`. */
function moveUntilKilled(directory: string, script: readonly ScriptedReply[], action: 'import' | 'rewind' | 'export', argument: string, dieAt: string): Promise<string[]> {
  const configFile = join(directory, 'config.json');
  const scriptFile = join(directory, 'script.json');
  writeFileSync(configFile, config);
  writeFileSync(scriptFile, JSON.stringify(script));
  return untilKilled(agentProcess(projectDriver, [directory, configFile, scriptFile, action, argument, dieAt], directory, configFile), dieAt, 90_000);
}

async function moves(opened: Opened, count: number): Promise<readonly WorkspaceMove[]> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const found = log(opened).flatMap((event) => (event.kind === 'workspace_moved' ? [event.move] : []));
    if (found.length >= count) return found;
    if (Date.now() > deadline) throw new Error(`the agent took ${found.length} workspace moves, not ${count}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

for (const dieAt of ['before:Snapshot:1', 'after:Snapshot:1', 'after:Fork:1', 'workspace_moved']) {
  test(`PJ6, K2: a rewind killed at ${dieAt} is finished when the session is next opened, once, and the session goes on`, async () => {
    const script = [
      reply(call('a1', 'write_file', { path: 'a.txt', content: 'one\n' })),
      reply(say('One.')),
      reply(call('b1', 'write_file', { path: 'b.txt', content: 'bee\n' })),
      reply(say('Two.')),
    ];
    const directory = join(tempDirectory('rewind-kill'), 'session');
    const first = await open(directory, config, scriptedProvider('anthropic', script).provider);
    try {
      for (const [index, prompt] of ['First.', 'Second.'].entries()) {
        first.session.send(prompt, 'Next');
        await stops(first, index + 1);
      }
    } finally {
      await first.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }

    const reached = await moveUntilKilled(directory, script, 'rewind', '1', dieAt);
    assert.equal(reached.at(-1), dieAt);

    const scripted = scriptedProvider('anthropic', script);
    const opened = await open(directory, config, scripted.provider);
    try {
      await opened.session.settled();
      const [move, ...more] = await moves(opened, 1);
      assert.deepEqual(more, []);
      assert.ok(move?.kind === 'Rewound' && move.turn === 1);
      assert.equal(mainState(opened).layer, move.layer);
      await assert.rejects(readFile(opened, '/workspace/a.txt'), /NotFound/);
      await assert.rejects(readFile(opened, '/workspace/b.txt'), /NotFound/);
      const turns = await opened.session.project.turns();
      assert.deepEqual(turns.map((turn) => turn.state), ['Undone', 'Undone']);

      // The agent takes messages again, and its conversation starts afresh: the first reply of the script comes again.
      opened.session.send('Again.', 'Next');
      await stops(opened, 3);
      assert.equal(await readFile(opened, '/workspace/a.txt'), 'one\n');
      assert.equal((await moves(opened, 1)).length, 1);
    } finally {
      await opened.workspace.terminate();
    }
  });
}

for (const [dieAt, kept] of [
  ['after:Write:1', false],
  ['after:ImportPiece:1', false],
  ['after:Rewind:1', false],
  ['before:Snapshot:2', true],
  ['after:Fork:1', true],
] as const) {
  test(`PJ1, K2: an import killed at ${dieAt} is ${kept ? 'finished' : 'dropped'} when the session is next opened`, async () => {
    const directory = join(tempDirectory('import-kill'), 'session');
    // Inside the session's directory, so that on Deno the driver may read it with the permissions the agent has.
    const source = join(directory, 'host');
    write(source, 'one.txt', dieAt === 'after:ImportPiece:1' ? 'x'.repeat(262145) : 'one\n');
    write(source, 'two/two.txt', 'two\n');
    const reached = await moveUntilKilled(directory, [], 'import', source, dieAt);
    assert.equal(reached.at(-1), dieAt);

    const opened = await open(directory, config, scriptedProvider('anthropic', []).provider);
    try {
      await opened.session.settled();
      const [move, ...more] = await moves(opened, 1);
      assert.deepEqual(more, []);
      assert.equal(mainState(opened).layer, move?.layer);
      if (kept) {
        assert.ok(move?.kind === 'Imported' && move.files === 2);
        assert.equal(await readFile(opened, '/workspace/two/two.txt'), 'two\n');
        const base = opened.session.project.importBase();
        assert.ok(base.ok);
        assert.deepEqual(await opened.session.project.unified(base.value.layer, base.value.move.sealed), { ok: true, value: '' });
      } else {
        assert.ok(move?.kind === 'ImportAbandoned');
        await assert.rejects(readFile(opened, '/workspace/one.txt'), /NotFound/);
        assert.ok(!opened.session.project.importBase().ok);
      }
    } finally {
      await opened.workspace.terminate();
    }
  });
}

test('PJ6: losing the rewind target at the depth limit leaves history and a writable successor', async () => {
  const shallow = config.replace(/"maxLayerDepth":\s*16/, '"maxLayerDepth":2');
  const directory = tempDirectory('rewind-depth');
  const provider = scriptedProvider('anthropic', [
    reply(call('w', 'write_file', { path: 'file.txt', content: 'keep' })), reply(say('Done.')),
  ]).provider;
  const opened = await open(directory, shallow, provider);
  try {
    opened.session.send('Write.', 'Next');
    await stops(opened, 1);
    const previous = mainState(opened).layer;
    const failure = await opened.session.project.rewind(1);
    assert.ok(!failure.ok);
    assert.equal(opened.session.project.unfinished(), false);
    assert.notEqual(mainState(opened).layer, previous);
    assert.equal((await moves(opened, 1))[0]?.kind, 'RewindAbandoned');
    assert.equal((await opened.session.project.turns())[0]?.state, 'Kept');
    assert.equal(await readFile(opened, '/workspace/file.txt'), 'keep');
    const written = await opened.workspace.fs({ kind: 'Write', layer: mainState(opened).layer, path: workspacePath('/workspace/new.txt'),
      mode: 'Create', content: textPayload('after'), guard: { kind: 'Unguarded' }, protected: [] });
    assert.equal(written.kind, 'Written');
  } finally {
    await opened.workspace.terminate();
    letGoOfSessionDirectory(directory);
  }
  const recovered = await open(directory, shallow, provider);
  try {
    await recovered.session.settled();
    assert.equal(await readFile(recovered, '/workspace/new.txt'), 'after');
    assert.equal((await moves(recovered, 1)).length, 1);
  } finally { await recovered.workspace.terminate(); }
});

test('PJ1: a pinned import at the depth limit refuses a new snapshot without stranding the agent', async () => {
  const shallow = config.replace(/"maxLayerDepth":\s*16/, '"maxLayerDepth":2');
  const source = tempDirectory('bounded-source');
  write(source, 'a.txt', 'first');
  const opened = await open(tempDirectory('import-depth'), shallow, scriptedProvider('anthropic', [reply(say('Available.'))]).provider);
  try {
    await importInto(opened, source);
    write(source, 'a.txt', 'second');
    await assert.rejects(importInto(opened, source), /sealing the workspace failed/);
    assert.ok(!opened.session.project.unfinished());
    assert.equal(await readFile(opened, '/workspace/a.txt'), 'first');
    opened.session.send('Continue.', 'Next');
    await stops(opened, 1);
  } finally { await opened.workspace.terminate(); }
});

for (const mode of ['interrupted', 'completed']) {
  test(`PJ1: after repeated ${mode} imports the agent can still edit, diff and export`, async () => {
    const shallow = config.replace(/"maxLayerDepth":\s*16/, '"maxLayerDepth":3');
    const source = tempDirectory('retry-source');
    write(source, 'b.txt', 'last\n');
    const directory = tempDirectory('retry-import');
    const provider = scriptedProvider('anthropic', [
      reply(call('r', 'read_file', { path: 'a.txt' })), reply(call('w', 'write_file', { path: 'a.txt', content: 'edited\n' })), reply(say('Done.')),
    ]).provider;
    const opened = await open(directory, shallow, provider);
    try {
      for (let i = 0; i < 6; i++) {
        write(source, 'a.txt', `copy ${i}\n`);
        if (mode === 'completed') await importInto(opened, source);
        else {
          const scan = scanned(source);
          const result = await opened.session.project.importFiles({ ...scan, source, read: async path => {
            if (path === 'b.txt') throw new Error('lost source');
            return readListed(source, path);
          } });
          assert.ok(!result.ok);
          assert.match(result.error, /lost source/);
          await assert.rejects(readFile(opened, '/workspace/a.txt'), /NotFound/);
        }
      }
      write(source, 'a.txt', 'final\n');
      await importInto(opened, source);
    } finally {
      await opened.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }
    const next = await open(directory, shallow, provider);
    try {
      next.session.send('Edit a.txt.', 'Next');
      await stops(next, 1);
      const base = next.session.project.importBase();
      assert.ok(base.ok);
      const diff = await next.session.project.unified(base.value.layer, base.value.move.sealed);
      assert.ok(diff.ok);
      assert.match(diff.value, /-final\n\+edited/);
      const saved = await exportTo(next.session.project, source, LIMITS, GUARD);
      assert.ok(saved.ok);
      assert.equal(readFileSync(join(source, 'a.txt'), 'utf8'), 'edited\n');
    } finally { await next.workspace.terminate(); }
  });
}

test('PJ1: executable changes survive patch and directory export, including mode-only binary changes', async () => {
  const parent = tempDirectory('export-modes');
  const source = join(parent, 'repo');
  const copy = join(parent, 'copy');
  const patch = join(parent, 'modes.patch');
  const script = '#!/bin/sh\necho ok\n';
  write(source, 'build', script);
  write(source, 'binary', 'x\0y');
  chmodSync(join(source, 'build'), 0o700);
  chmodSync(join(source, 'binary'), 0o600);
  const listed = scanned(source);
  const build = listed.entries.find(entry => entry.path === 'build');
  assert.equal(build?.executable, true);
  chmodSync(join(source, 'build'), 0o600);
  assert.throws(() => readListed(source, 'build', build.executable), /executable status changed/);
  assert.notEqual(scanned(source).digest, listed.digest);
  chmodSync(join(source, 'build'), 0o700);
  cpSync(source, copy, { recursive: true });
  const opened = await open(join(parent, 'session'), config, scriptedProvider('anthropic', []).provider);
  try {
    await importInto(opened, source);
    const layer = mainState(opened).layer;
    const project = opened.session.project;
    for (const [file, content, executable] of [['build', script, false], ['binary', 'x\0y', true], ['added', script, true]] as const) {
      const result = await opened.workspace.fs({ kind: 'Write', layer, path: workspacePath('/workspace/' + file), content: textPayload(content),
        mode: executable ? 'ImportExecutable' : 'ImportRegular', guard: { kind: 'Unguarded' }, protected: [] });
      assert.equal(result.kind, 'Written');
    }
    const base = project.importBase();
    assert.ok(base.ok);
    const diff = await project.unified(layer, base.value.move.sealed);
    assert.ok(diff.ok);
    assert.match(diff.value, /old mode 100755\nnew mode 100644/);
    assert.match(diff.value, /old mode 100644\nnew mode 100755/);
    assert.doesNotMatch(diff.value, /Binary files .* differ/);
    assert.ok((await exportPatch(project, patch, GUARD)).ok);
    git(copy, 'apply', '--check', patch);
    git(copy, 'apply', patch);
    for (let attempt = 0; attempt < 2; attempt++) {
      const saved = await exportTo(project, source, LIMITS, GUARD);
      assert.ok(saved.ok, JSON.stringify(saved));
      for (const dir of [source, copy]) {
        assert.equal(lstatSync(join(dir, 'build')).mode & 0o100, 0);
        assert.equal(lstatSync(join(dir, 'binary')).mode & 0o100, 0o100);
        assert.equal(lstatSync(join(dir, 'added')).mode & 0o100, 0o100);
      }
      assert.equal(lstatSync(join(source, 'binary')).mode & 0o777, 0o700);
      assert.equal(lstatSync(join(source, 'build')).mode & 0o777, 0o600);
    }
  } finally { await opened.workspace.terminate(); }
});

test('PJ1: a streamed import bounds each request, preserves modes and abandons a changed source', async () => {
  const parent = tempDirectory('import-pieces');
  const source = join(parent, 'repo');
  const data = join(source, 'data');
  const block = 256 * 1024;
  const body = 'a'.repeat(block) + 'b'.repeat(block) + 'end';
  write(source, 'data', body);
  write(source, 'empty', '');
  chmodSync(data, 0o700);
  const opened = await open(join(parent, 'session'), config, scriptedProvider('anthropic', []).provider);
  try {
    const scan = scanned(source);
    const project = opened.session.project;
    const run = () => project.importFiles(importSource(scan));
    const fs = opened.workspace.fs.bind(opened.workspace);
    const pieces: [string, number, number][] = [];
    let change = false;
    opened.workspace.fs = async request => {
      assert.notEqual(request.kind, 'Write');
      const reply = await fs(request);
      if (request.kind === 'ImportPiece') {
        pieces.push([request.path, request.offset, request.content.bytes.length]);
        if (change && request.path === '/workspace/data' && request.offset === block * 2) chmodSync(data, 0o600);
      }
      return reply;
    };
    // Same size and mode, different bytes. The workspace must reject it.
    write(source, 'data', body.toUpperCase());
    const bad = await run();
    assert.ok(!bad.ok && /changed while it was being imported/.test(bad.error), JSON.stringify(bad));
    await opened.session.settled();
    assert.ok(!project.importBase().ok);
    await assert.rejects(readFile(opened, '/workspace/data'), /NotFound/);
    write(source, 'data', body);
    change = true;
    const late = await run();
    assert.ok(!late.ok && /changed while it was being imported/.test(late.error), JSON.stringify(late));
    await opened.session.settled();
    assert.ok(!project.importBase().ok);
    change = false;
    chmodSync(data, 0o700);
    pieces.length = 0;
    const result = await run();
    assert.ok(result.ok, JSON.stringify(result));
    await opened.session.settled();
    assert.deepEqual(pieces, [
      ['/workspace/data', 0, block], ['/workspace/data', block, block], ['/workspace/data', block * 2, 3], ['/workspace/empty', 0, 0],
    ]);
    const info = await fs({ kind: 'Stat', path: workspacePath('/workspace/data'), layer: mainState(opened).layer });
    assert.ok(info.kind === 'Statted' && info.info.mode === 0o755);
    assert.equal(await readFile(opened, '/workspace/data'), body);
    assert.equal(await readFile(opened, '/workspace/empty'), '');
    let read = false;
    const invalid = await project.importFiles({ ...scan, source, entries: [{ ...scan.entries[0]!, path: '../escape' }],
      read: async () => { read = true; return new Uint8Array(); } });
    assert.ok(!invalid.ok && !read && !project.unfinished());
  } finally { await opened.workspace.terminate(); }
});

test('PJ1: directory export reads eligible changed bytes once in bounded ranges and refuses mixed versions', async () => {
  const parent = tempDirectory('export-ranges');
  const source = join(parent, 'repo');
  const block = 256 * 1024;
  const body = 'a'.repeat(block) + 'b'.repeat(block) + 'end';
  write(source, 'data', 'original');
  write(source, 'deleted', 'old');
  write(source, '.gitignore', '*.tmp\n');
  const opened = await open(join(parent, 'session'), config, scriptedProvider('anthropic', []).provider);
  try {
    await importInto(opened, source);
    const layer = mainState(opened).layer;
    const project = opened.session.project;
    const fs = opened.workspace.fs.bind(opened.workspace);
    const save = async (name: string, value: string, executable = false) => {
      const result = await fs({ kind: 'Write', layer, path: workspacePath('/workspace/' + name), content: textPayload(value),
        mode: executable ? 'ImportExecutable' : 'ImportRegular', guard: { kind: 'Unguarded' }, protected: [] });
      assert.equal(result.kind, 'Written');
    };
    await save('data', body);
    await save('empty', '');
    await save('z', 'last');
    await save('.env', 'private');
    await save('ignored.tmp', 'ignored');
    assert.equal((await fs({ kind: 'Remove', layer, path: workspacePath('/workspace/deleted'), recursive: false, protected: [] })).kind, 'Removed');
    const reads: [string, number, number][] = [];
    let fault = '';
    opened.workspace.fs = async request => {
      const reply = await fs(request);
      if (request.kind !== 'Read') return reply;
      assert.equal(request.range.kind, 'Slice');
      const { offset, length } = request.range;
      reads.push([request.path, offset, length]);
      if (request.path === '/workspace/data' && offset === 0) {
        if (fault === 'peer') await save('data', body.toUpperCase());
        if (fault === 'chmod') await save('data', body, true);
        if (fault === 'short' && reply.kind === 'ReadDone') return { ...reply, content: textPayload('short') };
      }
      if (request.path === '/workspace/z') {
        if (fault === 'late') await save('data', body, true);
        if (fault === 'extra') await save('extra', 'peer');
      }
      return reply;
    };
    const exportDirectory = () => exportTo(project, source, LIMITS, GUARD);
    for (fault of ['peer', 'chmod', 'short', 'late']) {
      const result = await exportDirectory();
      assert.ok(!result.ok && /workspace changed/.test(result.error), JSON.stringify(result));
      assert.equal(readFileSync(join(source, 'data'), 'utf8'), 'original');
      assert.deepEqual(readdirSync(source).sort(), ['.gitignore', 'data', 'deleted']);
      await save('data', body);
    }
    fault = '';
    reads.length = 0;
    const saved = await exportDirectory();
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.deepEqual(reads, [
      ['/workspace/data', 0, block], ['/workspace/data', block, block], ['/workspace/data', block * 2, 3], ['/workspace/z', 0, 4],
    ]);
    assert.deepEqual(readdirSync(source).sort(), ['.gitignore', 'data', 'empty', 'z']);
    assert.equal(readFileSync(join(source, 'data'), 'utf8'), body);
    assert.equal(lstatSync(join(source, 'empty')).size, 0);
    assert.equal(readFileSync(join(source, 'z'), 'utf8'), 'last');

    // A peer adds a path after all the planned bytes have been read.
    fault = 'extra';
    const patch = join(parent, 'existing.patch');
    write(parent, 'existing.patch', 'previous');
    const rejected = await exportPatch(project, patch, GUARD);
    assert.ok(!rejected.ok && /workspace changed/.test(rejected.error));
    assert.equal(readFileSync(patch, 'utf8'), 'previous');
  } finally { await opened.workspace.terminate(); }
});

test('PJ1: a change after export planning publishes neither a partial checkout nor a stale patch', async () => {
  const parent = tempDirectory('export-drift');
  const source = join(parent, 'repo');
  const patch = join(parent, 'changes.patch');
  write(source, 'z', 'original');
  write(parent, 'changes.patch', 'previous patch');
  const opened = await open(join(parent, 'session'), config, scriptedProvider('anthropic', []).provider);
  try {
    await importInto(opened, source);
    const layer = mainState(opened).layer;
    const project = opened.session.project;
    const save = async (path: string, value: string) => {
      const result = await opened.workspace.fs({ kind: 'Write', layer, path: workspacePath('/workspace/' + path), content: textPayload(value),
        mode: 'CreateOrOverwrite', guard: { kind: 'Unguarded' }, protected: [] });
      assert.equal(result.kind, 'Written');
    };
    await save('a', 'first');
    await save('z', 'last');
    const each = project.exportFiles.bind(project);
    let change = async () => save('z', 'peer');
    project.exportFiles = async (...args) => {
      const result = await each(...args);
      await change();
      return result;
    };
    const stale = await exportTo(project, source, LIMITS, GUARD);
    assert.ok(!stale.ok && /workspace changed/.test(stale.error));
    assert.deepEqual(readdirSync(source), ['z']);
    assert.equal(readFileSync(join(source, 'z'), 'utf8'), 'original');
    change = async () => save('z', 'another edit');
    const patchResult = await exportPatch(project, patch, GUARD);
    assert.ok(!patchResult.ok && /workspace changed/.test(patchResult.error));
    assert.equal(readFileSync(patch, 'utf8'), 'previous patch');
    let pass = 0;
    change = async () => { if (++pass === 2) chmodSync(join(source, 'z'), 0o700); };
    const local = await exportTo(project, source, LIMITS, GUARD);
    assert.ok(!local.ok && /changed during export/.test(local.error));
    assert.deepEqual(readdirSync(source), ['z']);
    assert.equal(readFileSync(join(source, 'z'), 'utf8'), 'original');

    chmodSync(join(source, 'z'), 0o644);
    const record = project.recordExportScratch.bind(project);
    project.recordExportScratch = (root, value) => {
      record(root, value);
      if (value) write(source, 'a', 'local edit');
    };
    const racing = await exportTo(project, source, LIMITS, GUARD);
    assert.ok(!racing.ok && /changed during export/.test(racing.error));
    assert.equal(readFileSync(join(source, 'a'), 'utf8'), 'local edit');
    assert.equal(readFileSync(join(source, 'z'), 'utf8'), 'original');
  } finally { await opened.workspace.terminate(); }
});

test('PJ1: retry after a kill during the second replacement preserves a completed executable and unrelated files', async () => {
  const directory = tempDirectory('export-retry');
  const source = join(directory, 'repo');
  write(source, 'first', 'old');
  write(source, 'second', 'old');
  write(source, '.fwa-export-unrelated', 'user');
  const first = await open(directory, config, scriptedProvider('anthropic', []).provider);
  try {
    await importInto(first, source);
    for (const name of ['first', 'second']) {
      const result = await first.workspace.fs({ kind: 'Write', layer: mainState(first).layer, path: workspacePath('/workspace/' + name),
        mode: 'ImportExecutable', content: textPayload('new'), guard: { kind: 'Unguarded' }, protected: [] });
      assert.equal(result.kind, 'Written');
    }
  } finally {
    await first.workspace.terminate();
    letGoOfSessionDirectory(directory);
  }
  await moveUntilKilled(directory, [], 'export', source, 'export:staging:2');
  assert.equal(readFileSync(join(source, 'first'), 'utf8'), 'new');
  assert.equal(readFileSync(join(source, 'second'), 'utf8'), 'old');
  const completed = lstatSync(join(source, 'first')).ino;
  const staged = readdirSync(source).find(file => /^\.fwa-export-[a-f0-9-]{36}$/.test(file));
  assert.ok(staged);
  const resumed = await open(directory, config, scriptedProvider('anthropic', []).provider);
  try {
    await resumed.session.settled();
    const pending = join(source, staged);
    const held = join(directory, 'pending');
    renameSync(pending, held);
    write(source, staged, 'a different file');
    const changed = await exportTo(resumed.session.project, source, LIMITS, GUARD);
    assert.ok(!changed.ok && /left untouched/.test(changed.error));
    assert.equal(readFileSync(pending, 'utf8'), 'a different file');
    renameSync(pending, join(directory, 'unrelated'));
    renameSync(held, pending);
    for (const edit of ['x', 'bad', 'extra words']) {
      writeFileSync(pending, edit);
      const edited = await exportTo(resumed.session.project, source, LIMITS, GUARD);
      assert.ok(!edited.ok && /left untouched/.test(edited.error), JSON.stringify(edited));
      assert.equal(readFileSync(pending, 'utf8'), edit);
      assert.equal(readFileSync(join(source, 'second'), 'utf8'), 'old');
    }
    writeFileSync(pending, 'ne'); // a genuine interrupted prefix of "new"
    const saved = await exportTo(resumed.session.project, source, LIMITS, GUARD);
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.equal(existsSync(join(source, staged)), false);
    assert.equal(lstatSync(join(source, 'first')).ino, completed);
    assert.equal(readFileSync(join(source, '.fwa-export-unrelated'), 'utf8'), 'user');
    for (const name of ['first', 'second']) {
      assert.equal(readFileSync(join(source, name), 'utf8'), 'new');
      assert.equal(lstatSync(join(source, name)).mode & 0o100, 0o100);
    }
  } finally { await resumed.workspace.terminate(); }
});

test('PJ1: a legacy import without executable flags keeps existing host permissions on export', async () => {
  const directory = tempDirectory('export-legacy');
  const source = join(directory, 'repo');
  write(source, 'build', 'old');
  chmodSync(join(source, 'build'), 0o600);
  const opened = await open(directory, config, scriptedProvider('anthropic', []).provider);
  try {
    const scan = await importInto(opened, source);
    const project = opened.session.project;
    const base = project.importBase();
    assert.ok(base.ok);
    const store = openSqliteStore(join(directory, 'session.sqlite'));
    store.setValue('import-manifest:' + base.value.move.id, JSON.stringify(scan.entries.map(({ path, hash, size }) => ({ path, hash, size }))));
    chmodSync(join(source, 'build'), 0o700);
    const result = await opened.workspace.fs({ kind: 'Write', layer: mainState(opened).layer, path: workspacePath('/workspace/build'),
      mode: 'CreateOrOverwrite', content: textPayload('new'), guard: { kind: 'Unguarded' }, protected: [] });
    assert.equal(result.kind, 'Written');
    for (let attempt = 0; attempt < 2; attempt++) {
      const saved = await exportTo(project, source, LIMITS, GUARD);
      assert.ok(saved.ok, JSON.stringify(saved));
      assert.equal(readFileSync(join(source, 'build'), 'utf8'), 'new');
      assert.equal(lstatSync(join(source, 'build')).mode & 0o777, 0o700);
    }
  } finally { await opened.workspace.terminate(); }
});

test('turn review hides protected names and distinguishes an exact fit from a split character', async () => {
  const scripted = scriptedProvider('anthropic', [reply(say('Done.'))]);
  const opened = await open(tempDirectory('turn-preview'), config, scripted.provider);
  try {
    opened.session.send('Start a turn.', 'Next');
    await settled(opened);
    const clients = service(opened);
    const layer = mainState(opened).layer;
    const save = async (name: string, value: string) => {
      const result = await opened.workspace.fs({ kind: 'Write', layer, path: workspacePath('/workspace/' + name),
        content: textPayload(value), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
      assert.equal(result.kind, 'Written');
    };
    await save('.env', 'private\n');
    await save('a', 'probe\n');
    const listed = await clients.turns();
    assert.deepEqual(listed.turns[0]?.changes, { kind: 'Known', files: [{ path: '/workspace/a', change: 'Added' }] });
    const first = await clients.turnDiff(1);
    assert.ok(first.ok);
    assert.ok(!first.value.diff.includes('private') && first.value.diff.endsWith('+probe\n'));
    const header = first.value.diff.slice(0, -'probe\n'.length);
    const prefix = 'x'.repeat(client.MAX_TURN_DIFF_CHARS - header.length - 1);
    await save('a', prefix + '\n');
    const exact = await clients.turnDiff(1);
    assert.ok(exact.ok && exact.value.complete);
    assert.equal(exact.value.diff.length, client.MAX_TURN_DIFF_CHARS);
    await save('a', prefix + '😀\n');
    const clipped = await clients.turnDiff(1);
    assert.ok(clipped.ok && !clipped.value.complete);
    assert.equal(clipped.value.diff.length, client.MAX_TURN_DIFF_CHARS - 1);
    assert.ok(clipped.value.diff === header + prefix);
  } finally {
    await opened.workspace.terminate();
  }
});

test('large modified files preserve the full diff, hunk positions and counts through checked slices', async () => {
  const parent = tempDirectory('review-window');
  const source = join(parent, 'source');
  const block = 256 * 1024;
  const line = 'a'.repeat(127) + '\n';
  const head = line.repeat(2048);
  const tail = line.repeat(2048) + 'last';
  const cases: [string, string, string][] = [
    ['insert', head + tail, head + 'new\n' + tail],
    ['delete', 'new\n' + tail, tail],
    ['change', head + 'old\n' + tail, head + 'new\n' + tail],
    ['distant', 'first\n' + head + 'old\n' + tail, 'one\nextra\n' + head + 'new\n' + tail],
    ['long', 'old\n' + 'x'.repeat(block * 2) + '😀\nlast', 'one\n' + 'x'.repeat(block * 2) + '😀\nend'],
    ['wide', head + 'a\nb\nc\n' + tail, head + 'A\nb\nC\n' + tail],
    ['partial', head + 'end\n', head + 'end'],
    ['join', head + 'end\n', head + 'appendend\n'],
    ['prefix', 'old' + tail, 'new' + tail],
    ['empty', '', head],
    ['unicode', 'x'.repeat(block - 1) + '😀', 'x'.repeat(block - 1) + '😁'],
    ['binary', head + 'old\n\0', head + 'new\n\0'],
  ];
  for (const [name, before] of cases) write(source, name, before);
  const opened = await open(join(parent, 'session'), config, scriptedProvider('anthropic', []).provider);
  try {
    await importInto(opened, source);
    await opened.session.settled();
    const project = opened.session.project;
    const base = project.importBase();
    assert.ok(base.ok);
    const { layer, move } = base.value;
    const fs = opened.workspace.fs.bind(opened.workspace);
    const save = async (name: string, value: string) => {
      const result = await fs({ kind: 'Write', layer, path: workspacePath('/workspace/' + name),
        content: textPayload(value), mode: 'ImportRegular', guard: { kind: 'Unguarded' }, protected: [] });
      assert.equal(result.kind, 'Written');
    };
    const expected = new Map<string, ReturnType<typeof fileDiff>>();
    for (const [name, before, after] of cases) {
      await save(name, after);
      expected.set(name, fileDiff({ path: name, change: 'Modified', before: some(utf8Encode(before)), after: some(utf8Encode(after)) }));
    }
    let change = false;
    opened.workspace.fs = async request => {
      if (request.kind === 'Read') {
        assert.equal(request.range.kind, 'Slice');
        assert.ok(request.range.length > 0 && request.range.length <= block);
        // A peer edits the current version after the initial forward scan.
        if (change && request.layer === layer && request.path === '/workspace/change' && request.range.offset % block !== 0) {
          change = false;
          await save('change', 'different');
        }
      }
      return fs(request);
    };
    for (const limit of [0, 100, Infinity]) {
      const done = await project.review(layer, move.sealed, {
        select: () => limit,
        accept: ({ path }, result) => {
          const full = expected.get(path);
          assert.ok(full, path);
          assert.deepEqual(result.counts, full.counts, path);
          assert.ok(result.text === full.text.slice(0, limit), path + ' at ' + limit);
        },
      });
      assert.deepEqual(done, { ok: true, value: cases.length });
    }
    change = true;
    const stale = await project.review(layer, move.sealed, { select: name => name === 'change' ? 0 : undefined,
      accept: () => assert.fail('a stale version was used') });
    assert.ok(!stale.ok && /workspace changed during diff/.test(stale.error) && !change);
  } finally {
    await opened.workspace.terminate();
  }
});

test('PJ1: stream a long UTF-8 line and a multi-block Git literal, publishing only a checked comparison', async () => {
  const parent = tempDirectory('stream-patches');
  const source = join(parent, 'repo');
  const patch = join(parent, 'review.patch');
  const block = 256 * 1024;
  const text = 'x'.repeat(block - 1) + '😀\n' + 'last'.repeat(block / 4);
  const bytes = new Uint8Array(2 * block + 17);
  let seed = 12;
  for (let i = 1; i < bytes.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    bytes[i] = seed >>> 24;
  }
  write(source, 'a.txt', 'original\n');
  write(source, 'gone.bin', new Uint8Array([0, 7]));
  write(source, 'z.bin', 'old');
  write(parent, 'review.patch', 'previous');
  const opened = await open(join(parent, 'session'), config, scriptedProvider('anthropic', []).provider);
  try {
    await importInto(opened, source);
    await opened.session.settled();
    const project = opened.session.project;
    const base = project.importBase();
    assert.ok(base.ok);
    const { layer, move } = base.value;
    const fs = opened.workspace.fs.bind(opened.workspace);
    const save = async (name: string, value: string | Uint8Array) => {
      const result = await fs({ kind: 'Write', layer, path: workspacePath('/workspace/' + name),
        content: typeof value === 'string' ? textPayload(value) : octetPayload(value),
        mode: 'ImportRegular', guard: { kind: 'Unguarded' }, protected: [] });
      assert.equal(result.kind, 'Written');
    };
    await save('a.txt', text);
    await save('empty', '');
    await save('new.txt', '\ufefffirst\n\nlast');
    await save('z.bin', bytes);
    assert.equal((await fs({ kind: 'Remove', layer, path: workspacePath('/workspace/gone.bin'), recursive: false, protected: [] })).kind, 'Removed');
    const full = await project.unified(layer, move.sealed);
    assert.ok(full.ok);
    project.readPair = async () => assert.fail('requested a whole file pair');
    project.unified = async () => assert.fail('requested the full diff');
    let drift = true;
    let fault = false;
    let starts = 0;
    opened.workspace.fs = async request => {
      const reply = await fs(request);
      if (request.kind !== 'Read') return reply;
      assert.equal(request.range.kind, 'Slice');
      assert.ok(request.range.length <= block);
      if (request.path === '/workspace/z.bin' && request.layer === layer) {
        if (drift) {
          drift = false;
          await save('a.txt', 'peer change');
        }
        // Classification, hashing, then compression.
        if (fault && request.range.offset === 0 && ++starts === 3 && reply.kind === 'ReadDone') {
          return { ...reply, content: textPayload('short') };
        }
      }
      return reply;
    };
    const stale = await publishDiff(project, join(parent, 'session'), layer, move.sealed, async () => assert.fail('stale output escaped'));
    assert.ok(!stale.ok && /workspace changed/.test(stale.error));
    await save('a.txt', text);
    const pieces: Buffer[] = [];
    const published = await publishDiff(project, join(parent, 'session'), layer, move.sealed, async piece => {
      assert.ok(piece.length <= block);
      await new Promise(resolve => setTimeout(resolve, 1));
      pieces.push(Buffer.from(piece));
    });
    assert.ok(published.ok && pieces.length >= 3);
    assert.ok(Buffer.concat(pieces).toString('utf8') === full.value);
    fault = true;
    const failed = await exportPatch(project, patch, GUARD);
    assert.ok(!failed.ok && /workspace changed/.test(failed.error), JSON.stringify(failed));
    assert.equal(readFileSync(patch, 'utf8'), 'previous');
    assert.ok(!readdirSync(parent).some(name => name.startsWith('.fwa-export-')));
    fault = false;
    const result = await exportPatch(project, patch, GUARD);
    assert.ok(result.ok, JSON.stringify(result));
    git(source, 'apply', '--check', patch);
    git(source, 'apply', patch);
    assert.ok(readFileSync(join(source, 'a.txt'), 'utf8') === text);
    assert.equal(readFileSync(join(source, 'new.txt'), 'utf8'), '\ufefffirst\n\nlast');
    assert.equal(lstatSync(join(source, 'empty')).size, 0);
    assert.equal(existsSync(join(source, 'gone.bin')), false);
    assert.ok(readFileSync(join(source, 'z.bin')).equals(bytes));
  } finally { await opened.workspace.terminate(); }
});

test('diff and turns stream identical output under the agent process permissions', async () => {
  const parent = tempDirectory('cli-staged-diff');
  const source = join(parent, 'repo');
  const directory = join(parent, 'session');
  write(source, 'original', 'untouched\n');
  const opened = await open(directory, config, scriptedProvider('anthropic', [reply(say('Done.'))]).provider);
  const text = 'x'.repeat(256 * 1024 - 1) + '😀\nlast\n';
  try {
    await importInto(opened, source);
    await opened.session.settled();
    opened.session.send('Start a turn.', 'Next');
    await settled(opened);
    const result = await opened.workspace.fs({ kind: 'Write', layer: mainState(opened).layer, path: workspacePath('/workspace/new'),
      content: textPayload(text), mode: 'ImportRegular', guard: { kind: 'Unguarded' }, protected: [] });
    assert.equal(result.kind, 'Written');
  } finally {
    await opened.workspace.terminate();
    letGoOfSessionDirectory(directory);
  }
  const configFile = join(directory, 'config.json');
  const scriptFile = join(directory, 'script.json');
  writeFileSync(configFile, config);
  writeFileSync(scriptFile, '[]');
  const expected = 'diff --git a/new b/new\n--- /dev/null\n+++ b/new\n@@ -0,0 +1,2 @@\n+' + text.replace('\nlast', '\n+last');
  for (const command of ['diff', 'turn']) {
    const child = agentProcess(projectDriver, [directory, configFile, scriptFile, 'print', command, 'never'], directory, configFile);
    const result = execFileSync(child.command, child.args, { timeout: 60_000 });
    assert.ok(result.equals(Buffer.from(expected)), command);
    assert.ok(!readdirSync(directory).some(name => name.startsWith('.fwa-diff-')));
  }
});

test('PJ1: a patch guards the output from planning through verification and cleans up only its own bytes', async () => {
  const parent = tempDirectory('export-patch-races');
  const source = join(parent, 'repo');
  write(source, 'a', 'old\n');
  const opened = await open(join(parent, 'session'), config, scriptedProvider('anthropic', []).provider);
  try {
    await importInto(opened, source);
    await opened.session.settled();
    const project = opened.session.project;
    const saved = await opened.workspace.fs({ kind: 'Write', layer: mainState(opened).layer, path: workspacePath('/workspace/a'),
      mode: 'ImportRegular', content: textPayload('new\n'), guard: { kind: 'Unguarded' }, protected: [] });
    assert.equal(saved.kind, 'Written');
    const each = project.exportFiles.bind(project);
    for (const action of ['creation', 'edit', 'mode', 'early', 'replace', 'link', 'hardlink', 'rewrite', 'lost', 'throw', 'success']) {
      const root = join(parent, action);
      mkdirSync(root);
      const output = join(root, 'changes.patch');
      const held = join(root, 'held');
      if (action !== 'creation') writeFileSync(output, 'previous');
      let pass = 0;
      let temporary = '';
      project.exportFiles = async (...args) => {
        const result = await each(...args);
        if (++pass === 1) {
          if (action === 'creation' || action === 'edit') writeFileSync(output, 'local');
          if (action === 'mode') chmodSync(output, 0o400);
          if (action === 'early') {
            const name = readdirSync(root).find(file => file.startsWith('.fwa-export-'));
            assert.ok(name);
            writeFileSync(join(root, name), 'local');
          }
        } else {
          const name = readdirSync(root).find(file => file.startsWith('.fwa-export-'));
          assert.ok(name);
          temporary = join(root, name);
          if (action === 'hardlink') linkSync(temporary, held);
          if (action === 'rewrite') writeFileSync(temporary, 'local');
          if (['link', 'replace', 'lost', 'throw'].includes(action)) {
            renameSync(temporary, held);
            if (action === 'link') symlinkSync(held, temporary);
            else if (action !== 'lost') writeFileSync(temporary, 'local');
            if (action === 'throw') throw new Error('injected read failure');
          }
        }
        return result;
      };
      if (action === 'throw') await assert.rejects(exportPatch(project, output, GUARD), /injected read failure/);
      else {
        const result = await exportPatch(project, output, GUARD);
        assert.equal(result.ok, action === 'success', action + JSON.stringify(result));
      }
      assert.equal(pass, 2);
      if (action === 'success') {
        git(source, 'apply', '--check', output);
        assert.equal(lstatSync(output).mode & 0o777, 0o600);
      } else {
        assert.equal(readFileSync(output, 'utf8'), action === 'creation' || action === 'edit' ? 'local' : 'previous');
        if (action === 'mode') assert.equal(lstatSync(output).mode & 0o777, 0o400);
      }
      if (action === 'link') assert.ok(lstatSync(temporary).isSymbolicLink());
      else if (action === 'hardlink') assert.equal(lstatSync(temporary).nlink, 2);
      else if (['early', 'replace', 'rewrite', 'throw'].includes(action)) assert.equal(readFileSync(temporary, 'utf8'), 'local');
      else assert.equal(existsSync(temporary), false);
    }
  } finally { await opened.workspace.terminate(); }
});

test('PJ1: a checkout export refuses a moved root, a concurrent retry and an edited staging file', async () => {
  const parent = tempDirectory('export-root-races');
  const source = join(parent, 'repo');
  write(source, 'a', 'old');
  const opened = await open(join(parent, 'session'), config, scriptedProvider('anthropic', []).provider);
  try {
    await importInto(opened, source);
    await opened.session.settled();
    const project = opened.session.project;
    const saved = await opened.workspace.fs({ kind: 'Write', layer: mainState(opened).layer, path: workspacePath('/workspace/a'),
      mode: 'ImportRegular', content: textPayload('new'), guard: { kind: 'Unguarded' }, protected: [] });
    assert.equal(saved.kind, 'Written');
    const each = project.exportFiles.bind(project);
    let pass = 0;
    project.exportFiles = async (...args) => {
      const result = await each(...args);
      if (++pass === 2) {
        renameSync(source, join(parent, 'moved'));
        write(source, 'a', 'old');
      }
      return result;
    };
    const pending = exportTo(project, source, LIMITS, GUARD);
    const retry = await exportTo(project, source, LIMITS, GUARD);
    const result = await pending;
    assert.ok(!retry.ok && /already in progress/.test(retry.error));
    assert.ok(!result.ok && /changed during export/.test(result.error));
    for (const directory of ['moved', 'repo']) assert.equal(readFileSync(join(parent, directory, 'a'), 'utf8'), 'old');
    const record = project.recordExportScratch.bind(project);
    let scratch = '';
    project.recordExportScratch = (root, value) => {
      record(root, value);
      if (!value) return;
      const name = readdirSync(root).find(file => file.startsWith('.fwa-export-'));
      assert.ok(name);
      scratch = join(root, name);
      writeFileSync(scratch, 'user edit');
    };
    const edited = await exportTo(project, source, LIMITS, GUARD);
    assert.ok(!edited.ok && /left untouched/.test(edited.error));
    assert.equal(readFileSync(scratch, 'utf8'), 'user edit');
    assert.equal(readFileSync(join(source, 'a'), 'utf8'), 'old');
  } finally { await opened.workspace.terminate(); }
});
