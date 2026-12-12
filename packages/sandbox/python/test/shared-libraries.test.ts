// Shared libraries (design 7.2, S10): scipy's compiled modules load the
// OpenBLAS its wheel carries, a wheel the lock file marks as a shared library
// is found by name where Pyodide's linker looks, and every library loaded
// counts against the run's memory ceiling with the interpreter's own memory.
// All of it is read from `SyncFs` trees in bounded pieces.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { SyncFs } from '@fwa/core';
import { installWheel, READ_PIECE_BYTES, resolveWheels } from '../src/index.ts';
import { countingSyncFs, createDiskSyncFs } from './support/disk-syncfs.ts';
import { cachedWheel, emptyTrees, MIB, pinnedAssets, run, temporaryDirectory, text } from './support/harness.ts';

/** `scipy.libs/libopenblas.so` in scipy's wheel, and `libopenblas.so` in the release's own libopenblas. */
const SCIPY_OPENBLAS_BYTES = 6_467_976;
const OPENBLAS_BYTES = 6_467_956;

const sitePackagesDirectory = temporaryDirectory({ after }, 'scipy-site-packages');
const librariesDirectory = temporaryDirectory({ after }, 'shared-libraries');
let trees: { readonly sitePackages: SyncFs; readonly sharedLibraries: SyncFs } | undefined;

function installed(): { readonly sitePackages: SyncFs; readonly sharedLibraries: SyncFs } {
  if (trees === undefined) throw new Error('the wheels were not installed: see the failure of the set-up step');
  return trees;
}

before(async () => {
  const assets = await pinnedAssets();
  const wheels = resolveWheels(assets.lock, ['scipy', 'libopenblas']);
  assert.ok(wheels.ok);
  assert.deepEqual(
    wheels.value.map((pin) => [pin.name, pin.target]),
    [
      ['numpy', 'SitePackages'],
      ['scipy', 'SitePackages'],
      ['libopenblas', 'DynamicLibraries'],
    ],
    'scipy needs no shared-library wheel in this release: it carries its own OpenBLAS',
  );
  const sitePackages = createDiskSyncFs(sitePackagesDirectory).fs;
  const libraries = createDiskSyncFs(librariesDirectory).fs;
  for (const pin of wheels.value) {
    // Throws, with instructions, if the wheel has not been downloaded.
    const result = await installWheel({ wheel: cachedWheel(pin), sha256: pin.sha256, target: pin.target === 'SitePackages' ? sitePackages : libraries });
    assert.ok(result.ok, JSON.stringify(result));
  }
  trees = { sitePackages, sharedLibraries: libraries };
});

test('7.2: scipy imports from the SyncFs site-packages, loads the OpenBLAS its wheel carries, and solves a linear system', async (t) => {
  const site = countingSyncFs(installed().sitePackages);
  const memoryBytes = 256 * MIB;
  const result = await run({
    ...emptyTrees(t),
    sitePackages: site.fs,
    memoryBytes,
    code: [
      'import numpy as np, scipy.linalg',
      'a = np.array([[3.0, 1.0], [1.0, 2.0]])',
      'print([round(v, 9) for v in scipy.linalg.solve(a, np.array([9.0, 8.0])).tolist()])',
      'print(np.allclose(scipy.linalg.inv(a) @ a, np.eye(2)), round(float(scipy.linalg.det(a)), 9))',
      'print(scipy.__version__)',
    ].join('\n'),
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), '[2.0, 3.0]\nTrue 5.0\n1.18.0\n');

  // Every library was counted, OpenBLAS among them, and the two together stayed under the ceiling.
  assert.ok(result.usage.libraries > 10, `${result.usage.libraries} libraries`);
  assert.ok(result.usage.libraryBytes > SCIPY_OPENBLAS_BYTES, `${result.usage.libraryBytes} bytes of libraries`);
  assert.ok(result.usage.memoryBytes + result.usage.libraryBytes <= memoryBytes);

  // And they came through the SyncFs in bounded reads.
  const tally = site.tally();
  assert.ok(tally.readBytes > result.usage.libraryBytes, `only ${tally.readBytes} bytes read`);
  assert.ok(tally.largestRead <= READ_PIECE_BYTES, `a single SyncFs.read returned ${tally.largestRead} bytes`);
  assert.equal(tally.writeBytes, 0);
});

/** The memory a run that imports numpy and nothing else reaches, with its libraries. */
async function numpyFootprint(t: Parameters<typeof emptyTrees>[0]): Promise<number> {
  const result = await run({ ...emptyTrees(t), sitePackages: installed().sitePackages, code: 'import numpy' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.ok(result.usage.libraries >= 2, 'numpy loads its own compiled modules');
  return result.usage.memoryBytes + result.usage.libraryBytes;
}

const OPEN_OPENBLAS = (name: string): string =>
  [
    'import ctypes, numpy',
    'print("numpy", flush=True)',
    `lib = ctypes.CDLL(${JSON.stringify(name)})`,
    'lib.cblas_ddot.restype = ctypes.c_double',
    'x = (ctypes.c_double * 3)(1, 2, 3)',
    'print(lib.cblas_ddot(3, x, 1, x, 1))',
  ].join('\n');

test('S10: a shared-library wheel is found by its bare name where the linker looks, and works through ctypes', async (t) => {
  const result = await run({ ...emptyTrees(t), ...installed(), code: OPEN_OPENBLAS('libopenblas.so') });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), 'numpy\n14.0\n');
  assert.ok(result.usage.libraryBytes >= OPENBLAS_BYTES);
});

test('7.1: a library the memory ceiling has no room for is not loaded, and the run ends as the memory limit', async (t) => {
  const footprint = await numpyFootprint(t);
  // Room for numpy and 2 MiB more: not for OpenBLAS's 6.5 MB.
  const tight = footprint + 2 * MIB;
  const refusals = [
    // A library the program opens: C reads it into the interpreter's memory first.
    { code: OPEN_OPENBLAS('libopenblas.so'), libraries: true, loading: '/usr/lib/libopenblas.so', bytes: OPENBLAS_BYTES },
    // A library another one needs: the linker reads it whole itself. (With the shared libraries shown, the
    // linker would find the release's OpenBLAS there before scipy's own: it searches LD_LIBRARY_PATH first.)
    { code: 'import numpy\nprint("numpy", flush=True)\nimport scipy.linalg', libraries: false, loading: '/lib/python3.14/site-packages/scipy/linalg/_fblas.cpython-314-wasm32-emscripten.so', bytes: SCIPY_OPENBLAS_BYTES },
  ];
  for (const { code, libraries, loading, bytes } of refusals) {
    const trees = libraries ? installed() : { sitePackages: installed().sitePackages };
    const refused = await run({ ...emptyTrees(t), ...trees, memoryBytes: tight, code });
    assert.deepEqual(refused.end, { kind: 'LimitExceeded', limit: 'Memory' }, text(refused.stderr));
    assert.equal(text(refused.stdout), 'numpy\n');
    assert.ok(text(refused.stderr).includes(`could not load dynamic lib: ${loading}\nError: not loaded: the memory limit has no room for its ${bytes} bytes`), text(refused.stderr));
    assert.ok(refused.usage.memoryBytes + refused.usage.libraryBytes <= tight, JSON.stringify(refused.usage));
  }
  // With room for it, the same program runs.
  const roomy = footprint + 16 * MIB;
  const loaded = await run({ ...emptyTrees(t), ...installed(), memoryBytes: roomy, code: OPEN_OPENBLAS('libopenblas.so') });
  assert.deepEqual(loaded.end, { kind: 'Exited', code: 0 }, text(loaded.stderr));
  assert.equal(text(loaded.stdout), 'numpy\n14.0\n');
  assert.ok(loaded.usage.memoryBytes + loaded.usage.libraryBytes <= roomy, JSON.stringify(loaded.usage));
});

test('7.1: a heap request in the part of a page the libraries leave is refused as the memory limit, not granted short (V8)', async (t) => {
  const ceiling = 96 * MIB;
  // The program moves the end of its heap to an address of the test's
  // choosing through `sbrk`, so the request lands where the test puts it.
  const growTo = (address: number): string =>
    [
      'import ctypes, numpy',
      'libc = ctypes.CDLL(None)',
      'libc.sbrk.restype = ctypes.c_void_p',
      'libc.sbrk.argtypes = [ctypes.c_ssize_t]',
      `grown = libc.sbrk(${address} - libc.sbrk(0)) if ${address} else None`,
      '# What sbrk returns when it was refused: (void *) -1.',
      `if grown is not None and grown != (1 << 32) - 1: ctypes.memset(${address} - 8, 1, 8)`,
    ].join('\n');
  const measured = await run({ ...emptyTrees(t), sitePackages: installed().sitePackages, memoryBytes: ceiling, code: growTo(0) });
  assert.deepEqual(measured.end, { kind: 'Exited', code: 0 }, text(measured.stderr));
  const room = ceiling - measured.usage.libraryBytes;
  assert.ok(room % 65536 > 64, `numpy's libraries leave ${room % 65536} bytes past the last whole page: too few for this test`);

  // Under the ceiling counted in bytes, over it counted in the whole pages the memory grows by.
  const result = await run({ ...emptyTrees(t), sitePackages: installed().sitePackages, memoryBytes: ceiling, code: growTo(room - 64) });
  // Were it granted short, the write at the top of the heap would trap and the run would be `Crashed`.
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Memory' }, text(result.stderr));
  assert.equal(result.usage.libraryBytes, measured.usage.libraryBytes);
  assert.ok(result.usage.memoryBytes + result.usage.libraryBytes <= ceiling, JSON.stringify(result.usage));
});
