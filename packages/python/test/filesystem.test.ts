// The filesystem backend, exercised from Python: what Python does under
// `/workspace` must be on disk through the `SyncFs` double, and the other way
// round. Half of assumption V7; `numpy.test.ts` is the other half.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { FsError, SyncFs } from '@fwa/core';
import { errnoOf, READ_PIECE_BYTES } from '../src/index.ts';
import { countingSyncFs, createDiskSyncFs } from './support/disk-syncfs.ts';
import { emptyTrees, MIB, run, temporaryDirectory, text, workspacePath } from './support/harness.ts';

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

test('files written by Python are on disk, and files on disk are read by Python', async (t) => {
  const trees = emptyTrees(t);
  mkdirSync(join(trees.workspaceDirectory, 'data'));
  writeFileSync(join(trees.workspaceDirectory, 'data/input.txt'), 'line one\nline two\n');
  writeFileSync(join(trees.workspaceDirectory, 'data/bytes.bin'), Uint8Array.from([0, 1, 2, 253, 254, 255]));

  const result = await run({
    ...trees,
    code: [
      'import os',
      'print(open("/workspace/data/input.txt").read().splitlines())',
      'print(list(open("data/bytes.bin", "rb").read()))',
      'os.makedirs("out/deep/er")',
      'with open("out/deep/er/result.txt", "w", encoding="utf-8") as f:',
      '    f.write("written by python: é\\n")',
      'with open("data/input.txt", "a") as f:',
      '    f.write("line three\\n")',
      'print(os.path.exists("out/deep/er/result.txt"), os.path.isdir("out/deep"), os.path.exists("nope"))',
    ].join('\n'),
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), "['line one', 'line two']\n[0, 1, 2, 253, 254, 255]\nTrue True False\n");
  assert.equal(readFileSync(join(trees.workspaceDirectory, 'out/deep/er/result.txt'), 'utf8'), 'written by python: é\n');
  assert.equal(readFileSync(join(trees.workspaceDirectory, 'data/input.txt'), 'utf8'), 'line one\nline two\nline three\n');
});

test('a multi-megabyte file is written and read in pieces, never whole', async (t) => {
  const workspaceDirectory = temporaryDirectory(t, 'workspace');
  const workspace = countingSyncFs(createDiskSyncFs(workspaceDirectory).fs);
  const { sitePackages } = emptyTrees(t);

  // 9 MB written by Python in 64 KiB pieces, hashed there and here.
  const written = await run({
    workspace: workspace.fs,
    sitePackages,
    code: [
      'import hashlib',
      'h = hashlib.sha256()',
      'with open("big.bin", "wb") as f:',
      '    for i in range(144):',
      '        piece = bytes((i * 7 + j) % 251 for j in range(251)) * 261 + bytes(25)',
      '        h.update(piece); f.write(piece)',
      'print(h.hexdigest())',
    ].join('\n'),
  });
  assert.deepEqual(written.end, { kind: 'Exited', code: 0 }, text(written.stderr));
  const onDisk = readFileSync(join(workspaceDirectory, 'big.bin'));
  assert.equal(onDisk.length, 144 * 65536);
  assert.equal(text(written.stdout).trim(), sha256(onDisk));
  const afterWrite = workspace.tally();
  // Python buffers; what matters is that the file went out as many writes, not one.
  assert.ok(afterWrite.calls.write >= 36, `only ${afterWrite.calls.write} writes for 144 pieces`);
  assert.equal(afterWrite.writeBytes, 144 * 65536);
  assert.equal(afterWrite.readBytes, 0);

  // 12 MB put on disk here, read by Python both in pieces and with one read().
  const large = new Uint8Array(12 * MIB);
  for (let i = 0; i < large.length; i++) large[i] = (i * 13 + (i >> 11)) & 0xff;
  writeFileSync(join(workspaceDirectory, 'from-host.bin'), large);
  const read = await run({
    workspace: workspace.fs,
    sitePackages,
    code: [
      'import hashlib, os',
      'h = hashlib.sha256()',
      'with open("from-host.bin", "rb") as f:',
      '    while piece := f.read(1 << 20):',
      '        h.update(piece)',
      'print(h.hexdigest())',
      'print(hashlib.sha256(open("from-host.bin", "rb").read()).hexdigest())',
      'with open("from-host.bin", "rb") as f:',
      '    f.seek(5_000_000); print(list(f.read(4)), f.tell())',
      '    f.seek(-3, os.SEEK_END); print(list(f.read()), f.tell())',
      'print(os.path.getsize("from-host.bin"))',
    ].join('\n'),
    memoryBytes: 128 * MIB,
  });
  assert.deepEqual(read.end, { kind: 'Exited', code: 0 }, text(read.stderr));
  const at = (offset: number): number[] => [...large.subarray(offset, offset + 4)];
  assert.equal(
    text(read.stdout),
    `${sha256(large)}\n${sha256(large)}\n${JSON.stringify(at(5_000_000)).replaceAll(',', ', ')} 5000004\n` +
      `${JSON.stringify([...large.subarray(-3)]).replaceAll(',', ', ')} ${large.length}\n${large.length}\n`,
  );
  const afterRead = workspace.tally();
  assert.ok(afterRead.readBytes >= 2 * large.length);
  assert.ok(afterRead.largestRead <= READ_PIECE_BYTES, `a single SyncFs.read returned ${afterRead.largestRead} bytes`);
});

test('listdir, stat, rename, replace, remove and rmdir behave as on a real filesystem', async (t) => {
  const trees = emptyTrees(t);
  for (const name of ['b.txt', 'a.txt', 'c.txt']) writeFileSync(join(trees.workspaceDirectory, name), name);
  mkdirSync(join(trees.workspaceDirectory, 'sub'));
  writeFileSync(join(trees.workspaceDirectory, 'sub/inner.txt'), '12345');

  const result = await run({
    ...trees,
    code: [
      'import os, stat, shutil',
      'print(sorted(os.listdir(".")))',
      'print(sorted((e.name, e.is_dir()) for e in os.scandir(".")))',
      'st = os.stat("sub/inner.txt"); print(st.st_size, stat.S_ISREG(st.st_mode), stat.S_ISDIR(os.stat("sub").st_mode), st.st_mtime > 1e9)',
      'os.rename("a.txt", "sub/moved.txt"); print(sorted(os.listdir("sub")), os.path.exists("a.txt"))',
      'os.replace("b.txt", "c.txt"); print(open("c.txt").read(), sorted(os.listdir(".")))',
      'os.rename("sub", "renamed"); print(open("renamed/inner.txt").read(), os.path.exists("sub"))',
      'os.remove("renamed/moved.txt"); print(sorted(os.listdir("renamed")))',
      'for attempt, expected in ((lambda: os.rmdir("renamed"), "ENOTEMPTY"), (lambda: os.remove("missing"), "ENOENT"), (lambda: os.mkdir("renamed"), "EEXIST"), (lambda: os.listdir("c.txt"), "ENOTDIR"), (lambda: open("renamed", "w"), "EISDIR"), (lambda: open("no/such/dir/x", "w"), "ENOENT"), (lambda: os.symlink("c.txt", "link"), "EPERM"), (lambda: os.utime("c.txt", (1, 1)), "ENOSYS")):',
      '    try:',
      '        attempt(); print("no error, expected", expected)',
      '    except OSError as error:',
      '        import errno; print(errno.errorcode[error.errno] == expected, expected, type(error).__name__)',
      'os.remove("renamed/inner.txt"); os.rmdir("renamed"); print(sorted(os.listdir(".")))',
      'os.makedirs("tree/x/y"); open("tree/x/y/f", "w").close(); open("tree/g", "w").close()',
      'print(sorted((root, sorted(dirs), sorted(files)) for root, dirs, files in os.walk("tree")))',
      'shutil.rmtree("tree"); print(os.path.exists("tree"))',
      'os.chmod("c.txt", 0o600); print(oct(os.stat("c.txt").st_mode & 0o777))',
      'with open("c.txt", "r+") as f:',
      '    f.truncate(2)',
      'print(repr(open("c.txt").read()))',
      'with open("sparse.bin", "wb") as f:',
      '    f.seek(100000); f.write(b"end")',
      'data = open("sparse.bin", "rb").read(); print(len(data), data[:3], data[-3:])',
    ].join('\n'),
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.deepEqual(text(result.stdout).split('\n'), [
    "['a.txt', 'b.txt', 'c.txt', 'sub']",
    "[('a.txt', False), ('b.txt', False), ('c.txt', False), ('sub', True)]",
    '5 True True True',
    "['inner.txt', 'moved.txt'] False",
    "b.txt ['c.txt', 'sub']",
    '12345 False',
    "['inner.txt']",
    'True ENOTEMPTY OSError',
    'True ENOENT FileNotFoundError',
    'True EEXIST FileExistsError',
    'True ENOTDIR NotADirectoryError',
    'True EISDIR IsADirectoryError',
    'True ENOENT FileNotFoundError',
    'True EPERM PermissionError',
    'True ENOSYS OSError',
    "['c.txt']",
    "[('tree', ['x'], ['g']), ('tree/x', ['y'], []), ('tree/x/y', [], ['f'])]",
    'False',
    '0o600',
    "'b.'",
    "100003 b'\\x00\\x00\\x00' b'end'",
    '',
  ]);
  assert.deepEqual(readdirSync(trees.workspaceDirectory).sort(), ['c.txt', 'sparse.bin']);
  assert.equal(readFileSync(join(trees.workspaceDirectory, 'c.txt'), 'utf8'), 'b.');
  assert.equal(statSync(join(trees.workspaceDirectory, 'c.txt')).mode & 0o777, 0o600);
  assert.equal(statSync(join(trees.workspaceDirectory, 'sparse.bin')).size, 100003);
});

test('a rename the workspace refuses leaves the file it would have replaced in place (D4)', async (t) => {
  const trees = emptyTrees(t);
  writeFileSync(join(trees.workspaceDirectory, 'locked.txt'), 'locked');
  writeFileSync(join(trees.workspaceDirectory, 'target.txt'), 'kept');
  // A guarded view refuses a move out of a path the program may not write,
  // after it would already have allowed removing the target on its own.
  const refusing: SyncFs = {
    ...trees.workspace,
    rename: (from, to) =>
      from === workspacePath('/locked.txt') ? { ok: false, error: { kind: 'ReadOnlyMount', path: from } } : trees.workspace.rename(from, to),
  };
  const result = await run({
    workspace: refusing,
    sitePackages: trees.sitePackages,
    code: [
      'import os',
      'try:',
      '    os.replace("locked.txt", "target.txt")',
      'except OSError as error:',
      '    import errno; print(errno.errorcode[error.errno])',
      'print(open("target.txt").read(), sorted(os.listdir(".")))',
    ].join('\n'),
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), "EROFS\nkept ['locked.txt', 'target.txt']\n");
  assert.equal(readFileSync(join(trees.workspaceDirectory, 'target.txt'), 'utf8'), 'kept');
});

test('a memory-mapped file reads from, and is flushed back to, the SyncFs', async (t) => {
  const trees = emptyTrees(t);
  writeFileSync(join(trees.workspaceDirectory, 'map.bin'), Buffer.alloc(200_000, 'abcdefghij'));
  const result = await run({
    ...trees,
    code: [
      'import mmap',
      'with open("map.bin", "r+b") as f:',
      '    with mmap.mmap(f.fileno(), 0) as m:',
      '        print(len(m), m[:10], m[199_990:])',
      '        m[100_000:100_005] = b"HELLO"',
      '        m.flush()',
      'print(open("map.bin", "rb").read()[99_998:100_007])',
    ].join('\n'),
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), "200000 b'abcdefghij' b'abcdefghij'\nb'ijHELLOfg'\n");
  assert.equal(readFileSync(join(trees.workspaceDirectory, 'map.bin')).subarray(99_998, 100_007).toString(), 'ijHELLOfg');
});

test('writes outside the two mounts are refused, and temporary files land in the workspace', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({
    ...trees,
    code: [
      'import os, tempfile',
      'for path in ("/tmp/x", "/x", "/home/x", "/lib/python314.zip"):',
      '    try:',
      '        open(path, "ab"); print("writable:", path)',
      '    except PermissionError:',
      '        print("refused:", path)',
      'print(tempfile.gettempdir())',
      'with tempfile.NamedTemporaryFile(suffix=".tmp") as f:',
      '    f.write(b"scratch"); f.flush(); print(os.path.dirname(f.name), os.path.getsize(f.name))',
      'print(os.listdir("."))',
    ].join('\n'),
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(
    text(result.stdout),
    'refused: /tmp/x\nrefused: /x\nrefused: /home/x\nrefused: /lib/python314.zip\n/workspace\n/workspace 7\n[]\n',
  );
});

test('site-packages is the second SyncFs: a module put there on disk is importable', async (t) => {
  const trees = emptyTrees(t);
  mkdirSync(join(trees.sitePackagesDirectory, 'fromdisk'));
  writeFileSync(join(trees.sitePackagesDirectory, 'fromdisk/__init__.py'), 'from .inner import VALUE\n');
  writeFileSync(join(trees.sitePackagesDirectory, 'fromdisk/inner.py'), 'VALUE = "imported from the SyncFs"\n');
  const result = await run({ ...trees, code: 'import fromdisk\nprint(fromdisk.VALUE, fromdisk.__file__)' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), 'imported from the SyncFs /lib/python3.14/site-packages/fromdisk/__init__.py\n');
  assert.ok(!existsSync(join(trees.workspaceDirectory, 'fromdisk')));
});

test('every workspace error has an errno', () => {
  const path = workspacePath('/x');
  const layer = '1';
  const errors: readonly (readonly [FsError['kind'], number])[] = [
    ['NotFound', 44],
    ['NotAFile', 31],
    ['NotADirectory', 54],
    ['AlreadyExists', 20],
    ['DirectoryNotEmpty', 55],
    ['TooLarge', 22],
    ['ReadOnlyMount', 69],
    ['InvalidRange', 28],
  ];
  const samples: { readonly [kind in FsError['kind']]?: FsError } = {
    NotFound: { kind: 'NotFound', path },
    NotAFile: { kind: 'NotAFile', path },
    NotADirectory: { kind: 'NotADirectory', path },
    AlreadyExists: { kind: 'AlreadyExists', path },
    DirectoryNotEmpty: { kind: 'DirectoryNotEmpty', path },
    TooLarge: { kind: 'TooLarge', path, size: 2, limit: 1 },
    ReadOnlyMount: { kind: 'ReadOnlyMount', path },
    InvalidRange: { kind: 'InvalidRange', detail: layer },
  };
  for (const [kind, errno] of errors) {
    const sample = samples[kind];
    assert.ok(sample !== undefined);
    assert.equal(errnoOf(sample), errno, kind);
  }
  assert.equal(errnoOf({ kind: 'NotText', path }), 29);
});
