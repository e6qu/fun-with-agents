import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { hashBytes, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import { extractZipEntry, installWheel, readZipDirectory, resolveWheels } from '../src/index.ts';
import { countingSyncFs, createDiskSyncFs } from './support/disk-syncfs.ts';
import { cachedWheel, pinnedAssets, temporaryDirectory } from './support/harness.ts';
import { buildZip } from './support/zip-builder.ts';

const encoder = new TextEncoder();

function repetitive(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 9)) & 0xff;
  return bytes;
}

async function contentOf(archive: Uint8Array, name: string): Promise<{ readonly bytes: Uint8Array; readonly pieces: number }> {
  const directory = readZipDirectory(archive);
  assert.ok(directory.ok);
  const entry = directory.value.find((candidate) => candidate.name === name);
  assert.ok(entry !== undefined, `${name} is not in the archive`);
  const pieces: Uint8Array[] = [];
  const extracted = await extractZipEntry(archive, entry, (piece): Result<true, never> => {
    pieces.push(new Uint8Array(piece));
    return ok(true);
  });
  assert.deepEqual(extracted, { ok: true, value: true });
  return { bytes: Buffer.concat(pieces), pieces: pieces.length };
}

test('stored and deflated entries come out as they went in, a large one in pieces', async () => {
  const large = repetitive(3_000_000);
  const archive = buildZip([
    { name: 'pkg/', content: new Uint8Array(0), method: 'Stored', mode: 0o755 },
    { name: 'pkg/hello.txt', content: encoder.encode('hello\n'), method: 'Stored', mode: 0o644 },
    { name: 'pkg/large.bin', content: large, method: 'Deflated', mode: 0o755 },
    { name: 'pkg/stored-large.bin', content: large, method: 'Stored' },
    { name: 'pkg/empty', content: new Uint8Array(0), method: 'Deflated', mode: 0o600 },
    { name: 'pkg/no-bits', content: new Uint8Array(0), method: 'Stored', mode: 0 },
  ]);
  const directory = readZipDirectory(archive);
  assert.ok(directory.ok);
  assert.deepEqual(
    directory.value.map((entry) => [entry.name, entry.kind, entry.compression, entry.size, entry.permissions]),
    [
      ['pkg/', 'Directory', 'Stored', 0, { kind: 'Recorded', mode: 0o755 }],
      ['pkg/hello.txt', 'File', 'Stored', 6, { kind: 'Recorded', mode: 0o644 }],
      ['pkg/large.bin', 'File', 'Deflated', 3_000_000, { kind: 'Recorded', mode: 0o755 }],
      ['pkg/stored-large.bin', 'File', 'Stored', 3_000_000, { kind: 'NotRecorded' }],
      ['pkg/empty', 'File', 'Deflated', 0, { kind: 'Recorded', mode: 0o600 }],
      ['pkg/no-bits', 'File', 'Stored', 0, { kind: 'NotRecorded' }],
    ],
  );
  assert.equal(Buffer.from((await contentOf(archive, 'pkg/hello.txt')).bytes).toString(), 'hello\n');
  const deflated = await contentOf(archive, 'pkg/large.bin');
  assert.ok(Buffer.from(deflated.bytes).equals(large));
  assert.ok(deflated.pieces > 1, 'a 3 MB entry must not arrive as one piece');
  const stored = await contentOf(archive, 'pkg/stored-large.bin');
  assert.ok(Buffer.from(stored.bytes).equals(large));
  assert.ok(stored.pieces > 1);
  assert.equal((await contentOf(archive, 'pkg/empty')).bytes.length, 0);
});

test('damage to an archive is reported, not passed on', async () => {
  assert.deepEqual(readZipDirectory(encoder.encode('this is not a zip archive at all')), {
    ok: false,
    error: { kind: 'NotAZip', detail: 'no end-of-central-directory record' },
  });

  const content = repetitive(200_000);
  for (const method of ['Stored', 'Deflated'] as const) {
    const archive = buildZip([{ name: 'data.bin', content, method }]);
    const directory = readZipDirectory(archive);
    assert.ok(directory.ok);
    const entry = directory.value[0];
    assert.ok(entry !== undefined);
    // Flip a byte in the middle of the entry's data.
    const damaged = new Uint8Array(archive);
    const at = entry.dataOffset + (entry.compressedSize >> 1);
    damaged[at] = (damaged[at] ?? 0) ^ 0x55;
    const extracted = await extractZipEntry(damaged, entry, (): Result<true, never> => ok(true));
    assert.ok(!extracted.ok, `${method}: damage went unnoticed`);
    assert.equal(extracted.error.kind, 'Corrupt');
  }

  const archive = buildZip([{ name: 'a.txt', content: encoder.encode('abc'), method: 'Stored' }]);
  const encrypted = new Uint8Array(archive);
  const directoryAt = archive.length - 22 - (46 + 5);
  encrypted[directoryAt + 8] = (encrypted[directoryAt + 8] ?? 0) | 0x1;
  const refused = readZipDirectory(encrypted);
  assert.ok(!refused.ok);
  assert.deepEqual(refused.error, { kind: 'Unsupported', name: 'a.txt', detail: 'an encrypted entry' });

  const wrongMethod = new Uint8Array(archive);
  wrongMethod[directoryAt + 10] = 12;
  const unsupported = readZipDirectory(wrongMethod);
  assert.ok(!unsupported.ok);
  assert.equal(unsupported.error.kind, 'Unsupported');
});

test('a wheel is unpacked into the SyncFs file by file, in pieces', async (t) => {
  const directory = temporaryDirectory(t, 'install');
  const disk = countingSyncFs(createDiskSyncFs(directory).fs);
  const large = repetitive(1_500_000);
  const wheel = buildZip([
    { name: 'demo/__init__.py', content: encoder.encode('VALUE = 41 + 1\n'), method: 'Deflated', mode: 0o644 },
    { name: 'demo/data/big.bin', content: large, method: 'Deflated', mode: 0o644 },
    { name: 'demo/tool.sh', content: encoder.encode('#!/bin/sh\n'), method: 'Stored', mode: 0o755 },
    { name: 'demo-1.0.dist-info/METADATA', content: encoder.encode('Name: demo\n'), method: 'Stored' },
  ]);
  const installed = await installWheel({ wheel, sha256: hashBytes(wheel), target: disk.fs });
  assert.deepEqual(installed, { ok: true, value: { files: 4, directories: 3, bytes: 15 + 1_500_000 + 10 + 11 } });
  assert.equal(readFileSync(join(directory, 'demo/__init__.py'), 'utf8'), 'VALUE = 41 + 1\n');
  assert.ok(readFileSync(join(directory, 'demo/data/big.bin')).equals(large));
  assert.equal(statSync(join(directory, 'demo/tool.sh')).mode & 0o111, 0o111);
  const tally = disk.tally();
  assert.equal(tally.calls.create, 4);
  assert.equal(tally.calls.commit, 1);
  assert.ok(tally.calls.write > 4, 'the large file must be written in more than one piece');

  // Installing over an installed package is refused, not merged.
  const again = await installWheel({ wheel, sha256: hashBytes(wheel), target: disk.fs });
  assert.ok(!again.ok);
  assert.equal(again.error.kind, 'Filesystem');
});

test('a wheel whose hash is not the expected one writes nothing', async (t) => {
  const directory = temporaryDirectory(t, 'install');
  const disk = countingSyncFs(createDiskSyncFs(directory).fs);
  const wheel = buildZip([{ name: 'demo.py', content: encoder.encode('x = 1\n'), method: 'Stored' }]);
  const tampered = new Uint8Array(wheel);
  tampered[40] = (tampered[40] ?? 0) ^ 1;
  const installed = await installWheel({ wheel: tampered, sha256: hashBytes(wheel), target: disk.fs });
  assert.deepEqual(installed, {
    ok: false,
    error: { kind: 'HashMismatch', expected: hashBytes(wheel), found: hashBytes(tampered) },
  });
  assert.deepEqual(readdirSync(directory), []);
  assert.equal(disk.tally().calls.commit, 0);
});

test('entry names that leave the target are refused', async (t) => {
  for (const name of ['../escape.py', '/absolute.py', 'a/../../escape.py', 'a\\b.py', 'a//b.py']) {
    const directory = temporaryDirectory(t, 'install');
    const wheel = buildZip([{ name, content: encoder.encode('x = 1\n'), method: 'Stored' }]);
    const installed = await installWheel({ wheel, sha256: hashBytes(wheel), target: createDiskSyncFs(directory).fs });
    assert.deepEqual(installed, { ok: false, error: { kind: 'UnsafeEntryName', name } });
    assert.deepEqual(readdirSync(directory), []);
  }
});

test('the official numpy wheel unpacks to exactly the files its RECORD lists', async (t) => {
  const assets = await pinnedAssets();
  const resolved = resolveWheels(assets.lock, ['numpy']);
  assert.ok(resolved.ok);
  const pin = resolved.value[0];
  assert.ok(pin !== undefined);
  const wheel = cachedWheel(pin);

  const directory = temporaryDirectory(t, 'numpy');
  const disk = countingSyncFs(createDiskSyncFs(directory).fs);
  const installed = await installWheel({ wheel, sha256: pin.sha256, target: disk.fs });
  assert.ok(installed.ok, JSON.stringify(installed));
  assert.ok(installed.value.files > 400);

  // RECORD is the wheel's own manifest: path, urlsafe-base64 sha256, size.
  const record = readFileSync(join(directory, `numpy-${pin.version}.dist-info/RECORD`), 'utf8');
  let checked = 0;
  for (const row of record.split('\n')) {
    if (row === '') continue;
    const [path, digest, size] = row.split(',');
    assert.ok(path !== undefined && digest !== undefined && size !== undefined, row);
    if (digest === '') continue; // RECORD does not hash itself
    const content = readFileSync(join(directory, path));
    assert.equal(content.length, Number(size), path);
    const found = createHash('sha256').update(content).digest('base64url');
    assert.equal(`sha256=${found}`, digest, path);
    checked += 1;
  }
  assert.equal(checked, installed.value.files - 1);
  assert.ok(disk.tally().largestRead === 0, 'installing reads nothing back');
});

test('an entry that inflates past the size its directory records is refused before more than that size is handed out (second review, W5)', async () => {
  // 64 MiB of zeros deflate to about 64 KiB. The verdict of a CI evaluation is read with this reader from a
  // downloaded archive, and only the size the directory states was checked before the whole entry was inflated.
  const archive = buildZip([{ name: 'verdict.json', content: new Uint8Array(64 * 1024 * 1024), method: 'Deflated' }]);
  const directoryAt = archive.length - 22 - (46 + 'verdict.json'.length);
  new DataView(archive.buffer).setUint32(directoryAt + 24, 1000, true);
  const directory = readZipDirectory(archive);
  assert.ok(directory.ok);
  const [entry] = directory.value;
  assert.ok(entry !== undefined && entry.size === 1000);
  let handed = 0;
  const extracted = await extractZipEntry(archive, entry, (piece): Result<true, never> => {
    handed += piece.length;
    return ok(true);
  });
  assert.ok(!extracted.ok);
  assert.equal(extracted.error.kind, 'Corrupt');
  assert.ok(handed <= 1000, `${handed} bytes were handed out`);
});
