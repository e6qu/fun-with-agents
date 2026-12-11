// The coding benchmark (17.1): tasks from real repositories, each a pinned
// commit, a starting patch, a reference patch and checks run in the sandbox.
// `bench verify` proves each task there; these tests prove they load.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { applyPatch } from '../protected/pure/index.ts';
import { codingDirectory, loadCodingBench, tarFiles } from '../protected/harness/index.ts';
import { repository } from '../test/eval-support.ts';

const bench = loadCodingBench(codingDirectory(repository));

test('the coding tasks load: each starts from a pinned commit of a real repository, and its reference changes the files it starts with', () => {
  assert.equal(bench.tasks.length, 13);
  assert.equal(bench.tasks.filter((task) => task.set === 'dev').length, 9);
  assert.equal(bench.tasks.filter((task) => task.set === 'held-out').length, 4);
  assert.deepEqual([...new Set(bench.tasks.map((task) => task.repository.name))].sort(), ['more-itertools', 'simplejson', 'tomli']);
  assert.deepEqual([...new Set(bench.tasks.map((task) => task.definition.kind))].sort(), ['BugFix', 'Feature', 'Implement', 'Refactor']);
  for (const task of bench.tasks) {
    const changed = [...task.solved].filter(([path, content]) => task.start.get(path) !== content);
    assert.ok(changed.length > 0, `${task.definition.id}: the reference changes nothing`);
    assert.ok(task.definition.checks.some((check) => check.kind === 'Suite'), `${task.definition.id}: the repository's suite is not run`);
    assert.equal(task.session.graders.length, task.definition.checks.length);
  }
});

/** One tar entry: a ustar header and its data, padded to 512 bytes. */
function tarEntry(name: string, type: string, data: string): Uint8Array {
  const body = new TextEncoder().encode(data);
  const header = new Uint8Array(512);
  const put = (text: string, at: number): void => header.set(new TextEncoder().encode(text), at);
  put(name, 0);
  put('0000644\0', 100);
  put(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  put(type, 156);
  put('ustar\0', 257);
  const entry = new Uint8Array(512 + Math.ceil(body.length / 512) * 512);
  entry.set(header);
  entry.set(body, 512);
  return entry;
}

function tarGz(...entries: readonly Uint8Array[]): Uint8Array {
  const all = new Uint8Array(entries.reduce((total, entry) => total + entry.length, 0) + 1024);
  let at = 0;
  for (const entry of entries) {
    all.set(entry, at);
    at += entry.length;
  }
  return gzipSync(all);
}

test('a snapshot\'s archive is read in memory: its files, a long name from its pax record, no directory, and a link refused', () => {
  const long = `repo-1/${'d'.repeat(120)}/file.py`;
  const record = `path=${long}\n`;
  const pax = `${record.length + 4} ${record}`;
  const files = tarFiles(tarGz(tarEntry('pax_global_header', 'g', '52 comment=0000000000000000000000000000000000000000\n'), tarEntry('repo-1/', '5', ''), tarEntry('repo-1/a.py', '0', 'x = 1\n'), tarEntry('PaxHeader', 'x', pax), tarEntry('ignored', '0', 'y = 2\n')));
  assert.deepEqual(
    files.map((file) => [file.path, new TextDecoder().decode(file.data)]),
    [
      ['repo-1/a.py', 'x = 1\n'],
      [long, 'y = 2\n'],
    ],
  );
  assert.throws(() => tarFiles(tarGz(tarEntry('repo-1/link', '2', ''))), /neither a file nor a directory/);
});

test('a patch that does not apply is an error', () => {
  const files = new Map([['a.py', 'x = 1\n']]);
  assert.ok(!applyPatch(files, '--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 2\n+x = 3\n').ok);
  assert.ok(!applyPatch(files, '--- a/b.py\n+++ b/b.py\n@@ -1 +1 @@\n-x = 1\n+x = 3\n').ok);
});
