// Assumption V7: Pyodide imports numpy from a `site-packages` that is a
// `SyncFs`. The official wheel is unpacked by the host through the `SyncFs`
// (with this package's own zip reader, not by Python), and a fresh interpreter
// then imports it, compiled extension modules included.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { SyncFs } from '@fwa/core';
import { installWheel, READ_PIECE_BYTES, resolveWheels } from '../src/index.ts';
import { countingSyncFs, createDiskSyncFs } from './support/disk-syncfs.ts';
import { cachedWheel, emptyTrees, MIB, pinnedAssets, run, temporaryDirectory, text } from './support/harness.ts';

const sitePackagesDirectory = temporaryDirectory({ after }, 'numpy-site-packages');
let sitePackages: SyncFs | undefined;

function installed(): SyncFs {
  if (sitePackages === undefined) throw new Error('numpy was not installed: see the failure of the set-up step');
  return sitePackages;
}

before(async () => {
  const assets = await pinnedAssets();
  const wheels = resolveWheels(assets.lock, ['numpy']);
  assert.ok(wheels.ok);
  const disk = createDiskSyncFs(sitePackagesDirectory).fs;
  for (const pin of wheels.value) {
    // Throws, with instructions, if the wheel has not been downloaded.
    const wheel = cachedWheel(pin);
    const result = await installWheel({ wheel, sha256: pin.sha256, target: disk });
    assert.ok(result.ok, JSON.stringify(result));
  }
  sitePackages = disk;
});

test('V7: a fresh interpreter imports numpy from the SyncFs-backed site-packages', async (t) => {
  assert.ok(existsSync(join(sitePackagesDirectory, 'numpy/__init__.py')));
  const site = countingSyncFs(installed());
  const { workspace } = emptyTrees(t);
  const result = await run({
    workspace,
    sitePackages: site.fs,
    code: 'import numpy; print(numpy.arange(10).sum())\nprint(numpy.__version__, numpy.__file__)',
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), '45\n2.4.6 /lib/python3.14/site-packages/numpy/__init__.py\n');

  // Everything numpy needed came through the SyncFs, in bounded reads.
  const tally = site.tally();
  assert.ok(tally.calls.read > 50, `only ${tally.calls.read} reads`);
  assert.ok(tally.readBytes > 3 * MIB, `only ${tally.readBytes} bytes read`);
  assert.ok(tally.largestRead <= READ_PIECE_BYTES, `a single SyncFs.read returned ${tally.largestRead} bytes`);
  assert.equal(tally.writeBytes, 0);
});

test('the compiled parts of numpy work: linear algebra, FFT, random numbers', async (t) => {
  const { workspace } = emptyTrees(t);
  const result = await run({
    workspace,
    sitePackages: installed(),
    code: [
      'import numpy as np',
      'a = np.array([[4.0, 7.0], [2.0, 6.0]])',
      'print(np.allclose(np.linalg.inv(a) @ a, np.eye(2)), round(float(np.linalg.det(a)), 6))',
      'print(np.allclose(np.fft.ifft(np.fft.fft(np.arange(8.0))).real, np.arange(8.0)))',
      'rng = np.random.default_rng(7); x = rng.standard_normal(100_000); print(abs(float(x.mean())) < 0.02)',
      'np.save("array.npy", np.arange(1_000_000, dtype=np.int64)); print(int(np.load("array.npy").sum()))',
      'm = np.memmap("array.npy", dtype=np.int64, mode="r", offset=128, shape=(1_000_000,)); print(int(m[999_999]))',
    ].join('\n'),
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), 'True 10.0\nTrue\nTrue\n499999500000\n999999\n');
});
