// Unpacking a wheel in the realm (S10): the hash check, the record that makes
// a wheel installed, and what a failed or interrupted install leaves behind.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, Sha256, WorkspacePath, hashBytes, textPayload, utf8Decode } from '@fwa/core';
import type { ExecRequest } from '@fwa/core';
import { extractZipEntry, readZipDirectory } from '@fwa/python/install';
import { NodeWorkspace } from '../src/index.ts';
import { tempDirectory, workspaceOptions } from './support.ts';

const WHEEL = 'numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl';
const CACHE = process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? '/opt/toolchains/pyodide-cache/v314.0.8';
const SITE = '/.agent/site-packages';

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}

function utf8Text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
}

function wheelBytes(name = WHEEL): Uint8Array {
  const file = join(CACHE, name);
  if (!existsSync(file)) throw new Error(`The wheel cache is missing ${name}. Fetch it with: bash scripts/fetch-test-wheels.sh`);
  return new Uint8Array(readFileSync(file));
}

/** Writes `replacement` over every occurrence of `name` in `bytes`, which must be as long, and says how many there were. */
function rename(bytes: Uint8Array, name: string, replacement: string): number {
  const from = new TextEncoder().encode(name);
  const to = new TextEncoder().encode(replacement);
  assert.equal(to.length, from.length);
  let replaced = 0;
  for (let at = 0; at + from.length <= bytes.length; at++) {
    if (from.every((byte, index) => bytes[at + index] === byte)) {
      bytes.set(to, at);
      replaced += 1;
    }
  }
  return replaced;
}

/** The first `length` bytes of the wheel's entry `name`: what an install cut off after that much of the file leaves. */
async function startOf(wheel: Uint8Array, name: string, length: number): Promise<Uint8Array> {
  const directory = readZipDirectory(wheel);
  assert.ok(directory.ok);
  const entry = directory.value.find((candidate) => candidate.name === name);
  assert.ok(entry !== undefined, name);
  const pieces: Uint8Array[] = [];
  const done = await extractZipEntry<never>(wheel, entry, (piece) => {
    pieces.push(piece.slice());
    return { ok: true, value: true };
  });
  assert.ok(done.ok);
  const whole = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let at = 0;
  for (const piece of pieces) {
    whole.set(piece, at);
    at += piece.length;
  }
  assert.ok(whole.length > length, `${name} is longer than ${length} bytes`);
  return whole.slice(0, length);
}

const { workspace, root } = await NodeWorkspace.open(workspaceOptions(tempDirectory('wheels'), ''));
after(() => workspace.terminate());

async function exists(name: string): Promise<boolean> {
  return (await workspace.fs({ kind: 'Stat', layer: root, path: path(name) })).kind === 'Statted';
}

test('a wheel that cannot be unpacked whole leaves nothing behind', async () => {
  // The same archive with its last entry's name made to climb out of the target: the hash given matches, so only the unpacking can refuse it.
  const absent = await workspace.installWheel({ layer: root, fileName: WHEEL, sha256: hashBytes(wheelBytes()), target: 'SitePackages', wheel: wheelBytes(), record: 'name: numpy\n' });
  assert.deepEqual(absent, { kind: 'InstallFailed', detail: `${SITE} does not exist in this layer` });
  for (const directory of ['/.agent', SITE]) assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path(directory) })).kind, 'DirectoryMade');

  const wheel = wheelBytes();
  assert.equal(rename(wheel, 'numpy-2.4.6.dist-info/RECORD', '../../../../../../../.RECORD'), 2, 'the entry name stands in its local header and in the directory');
  const other = 'other-1.0-py3-none-any.whl';
  const reply = await workspace.installWheel({ layer: root, fileName: other, sha256: hashBytes(wheel), target: 'SitePackages', wheel, record: 'name: numpy\n' });
  assert.equal(reply.kind, 'InstallFailed');
  assert.match(reply.kind === 'InstallFailed' ? reply.detail : '', /unsafe name/);
  assert.equal(await exists(`${SITE}/.installed-wheels/${other}`), false);
  assert.equal(await exists(`${SITE}/.installed-wheels/${other}.partial`), false);
  assert.equal(await exists(`${SITE}/numpy`), false, 'what the failed install wrote is gone');
});

test('S10: a failed install after an interrupted one takes out what both wrote, directories included', async () => {
  const wheel = wheelBytes();
  assert.equal(rename(wheel, 'numpy-2.4.6.dist-info/RECORD', '../../../../../../../.RECORD'), 2);
  const name = 'resumed-1.0-py3-none-any.whl';
  // What an interrupted install of it left: its record, and directories of its own that this attempt finds already there.
  const marker = await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path(`${SITE}/.installed-wheels`) });
  assert.ok(marker.kind === 'DirectoryMade' || (marker.kind === 'FsFailed' && marker.error.kind === 'AlreadyExists'));
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path(`${SITE}/.installed-wheels/${name}.partial`), content: textPayload(''), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  for (const directory of ['numpy', 'numpy/linalg']) assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path(`${SITE}/${directory}`) })).kind, 'DirectoryMade');

  const reply = await workspace.installWheel({ layer: root, fileName: name, sha256: hashBytes(wheel), target: 'SitePackages', wheel, record: 'name: numpy\n' });
  assert.equal(reply.kind, 'InstallFailed');
  assert.match(reply.kind === 'InstallFailed' ? reply.detail : '', /unsafe name/);
  assert.equal(await exists(`${SITE}/numpy`), false, 'the directories the interrupted install made are gone too');
  // So a later install finds nothing of it, and does not take what is left for someone else's files.
  assert.equal(await exists(`${SITE}/.installed-wheels/${name}.partial`), false);
  assert.equal(await exists(`${SITE}/.installed-wheels/${name}`), false);
});

test('S10: a wheel is checked, unpacked, recorded, and not unpacked twice; a resumed install writes over only its own leftovers', async () => {
  const wheel = wheelBytes();
  const sha256 = hashBytes(wheel);

  const wrong = Sha256.parse('0'.repeat(64));
  assert.ok(wrong.ok);
  const refused = await workspace.installWheel({ layer: root, fileName: WHEEL, sha256: wrong.value, target: 'SitePackages', wheel, record: 'name: numpy\n' });
  assert.equal(refused.kind, 'InstallFailed');
  assert.match(refused.kind === 'InstallFailed' ? refused.detail : '', /hash is [0-9a-f]{64}, and it should be 0{64}/);
  assert.equal(await exists(`${SITE}/numpy`), false, 'nothing is written before the hash is checked');

  for (const name of ['../escape.whl', 'a/b.whl', 'numpy.tar.gz', '']) {
    const bad = await workspace.installWheel({ layer: root, fileName: name, sha256, target: 'SitePackages', wheel, record: 'name: numpy\n' });
    assert.deepEqual(bad, { kind: 'InstallFailed', detail: `not a wheel file name: ${name}` });
  }

  // A file that is already there, with no sign that an install of this wheel was interrupted, is someone else's.
  assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path(`${SITE}/numpy`) })).kind, 'DirectoryMade');
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path(`${SITE}/numpy/__init__.py`), content: textPayload('half a file'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  const clash = await workspace.installWheel({ layer: root, fileName: WHEEL, sha256, target: 'SitePackages', wheel, record: 'name: numpy\n' });
  assert.equal(clash.kind, 'InstallFailed');
  assert.match(clash.kind === 'InstallFailed' ? clash.detail : '', /numpy\/__init__\.py/);
  assert.equal(await exists(`${SITE}/numpy/__init__.py`), true, 'it is left alone');
  assert.equal(await exists(`${SITE}/numpy/version.py`), false, 'and what the failed install wrote is gone');

  // The same file, with the record an interrupted install leaves: it is still not the start of this wheel's
  // file, so it is another package's, and the install fails without touching it. What the interrupted
  // install did leave of its own is taken out.
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path(`${SITE}/.installed-wheels/${WHEEL}.partial`), content: textPayload(''), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  const leftover = await startOf(wheel, 'numpy/version.py', 40);
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path(`${SITE}/numpy/version.py`), content: { mediaType: textPayload('').mediaType, bytes: leftover }, mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  const foreign = await workspace.installWheel({ layer: root, fileName: WHEEL, sha256, target: 'SitePackages', wheel, record: 'name: numpy\n' });
  assert.deepEqual(foreign, { kind: 'InstallFailed', detail: `${SITE}/numpy/__init__.py is already there and is not part of this wheel; it belongs to another package` });
  const kept = await workspace.fs({ kind: 'Read', layer: root, path: path(`${SITE}/numpy/__init__.py`), range: { kind: 'Whole' } });
  assert.ok(kept.kind === 'ReadDone' && utf8Text(kept.content.bytes) === 'half a file', 'the other package\'s file is as it was');
  assert.equal(await exists(`${SITE}/numpy/version.py`), false, 'the interrupted install\'s own leftover is gone');
  assert.equal(await exists(`${SITE}/.installed-wheels/${WHEEL}.partial`), false);

  // With the start of this wheel's own file there instead, and the record: its leftover, written over.
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path(`${SITE}/numpy/__init__.py`), content: { mediaType: textPayload('').mediaType, bytes: await startOf(wheel, 'numpy/__init__.py', 100) }, mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path(`${SITE}/.installed-wheels/${WHEEL}.partial`), content: textPayload(''), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } })).kind, 'Written');

  const installed = await workspace.installWheel({ layer: root, fileName: WHEEL, sha256, target: 'SitePackages', wheel, record: 'name: numpy\n' });
  assert.equal(installed.kind, 'Installed');
  assert.ok(installed.kind === 'Installed' && installed.files > 400 && installed.bytes > 5_000_000, JSON.stringify(installed));
  const init = await workspace.fs({ kind: 'Read', layer: root, path: path(`${SITE}/numpy/__init__.py`), range: { kind: 'Whole' } });
  assert.ok(init.kind === 'ReadDone');
  const text = utf8Decode(init.content.bytes);
  assert.ok(text.kind === 'Text' && text.text.includes('NumPy') && text.text.length > 100, 'the leftover was written over');
  assert.equal(await exists(`${SITE}/.installed-wheels/${WHEEL}`), true);
  assert.equal(await exists(`${SITE}/.installed-wheels/${WHEEL}.partial`), false);
  const record = await workspace.fs({ kind: 'Read', layer: root, path: path(`${SITE}/.installed-wheels/${WHEEL}`), range: { kind: 'Whole' } });
  assert.ok(record.kind === 'ReadDone' && utf8Text(record.content.bytes) === 'name: numpy\n', 'the record holds what the installer said of the wheel');

  assert.deepEqual(await workspace.installWheel({ layer: root, fileName: WHEEL, sha256, target: 'SitePackages', wheel, record: 'name: numpy\n' }), { kind: 'AlreadyInstalled' });
});


const LIBRARY = 'libopenblas-0.3.31.zip';

test('S10: a shared library is unpacked into its own directory inside site-packages; a failed first one leaves no directory', async () => {
  const bad = wheelBytes(LIBRARY);
  assert.equal(rename(bad, 'libopenblas.so', '../libopenb.so'), 2);
  const failed = await workspace.installWheel({ layer: root, fileName: LIBRARY, sha256: hashBytes(bad), target: 'DynamicLibraries', wheel: bad, record: 'name: numpy\n' });
  assert.equal(failed.kind, 'InstallFailed');
  assert.match(failed.kind === 'InstallFailed' ? failed.detail : '', /unsafe name: \.\.\/libopenb\.so/);
  assert.equal(await exists(`${SITE}/.shared-libraries`), false);
  assert.equal(await exists(`${SITE}/.installed-wheels/${LIBRARY}.partial`), false);

  const library = wheelBytes(LIBRARY);
  const sha256 = hashBytes(library);
  const installed = await workspace.installWheel({ layer: root, fileName: LIBRARY, sha256, target: 'DynamicLibraries', wheel: library, record: 'name: numpy\n' });
  assert.deepEqual(installed, { kind: 'Installed', files: 1, bytes: 6_467_956 });
  assert.equal(await exists(`${SITE}/.shared-libraries/libopenblas.so`), true);
  assert.equal(await exists(`${SITE}/libopenblas.so`), false, 'not among the packages');
  assert.equal(await exists(`${SITE}/.installed-wheels/${LIBRARY}`), true, 'recorded where every wheel is');
  assert.deepEqual(await workspace.installWheel({ layer: root, fileName: LIBRARY, sha256, target: 'DynamicLibraries', wheel: library, record: 'name: numpy\n' }), { kind: 'AlreadyInstalled' });
});

test('S10: a program asked for while a wheel is being unpacked runs after it, and sees the whole package', async () => {
  const fresh = await NodeWorkspace.open(workspaceOptions(tempDirectory('wheels-turn'), ''));
  after(() => fresh.workspace.terminate());
  const layer = fresh.root;
  for (const directory of ['/.agent', SITE, '/workspace']) assert.equal((await fresh.workspace.fs({ kind: 'MakeDirectory', layer, path: path(directory) })).kind, 'DirectoryMade');
  const wheel = wheelBytes();
  const installing = fresh.workspace.installWheel({ layer, fileName: WHEEL, sha256: hashBytes(wheel), target: 'SitePackages', wheel, record: 'name: numpy\n' });
  const program: ExecRequest = {
    execution: must(EffectId.parse('main#1:exec')),
    layer,
    cwd: path('/workspace'),
    program: { kind: 'Python', code: 'import numpy\nprint(numpy.arange(4).sum())' },
    access: { readable: [path('/')], writable: [path('/workspace')], protected: [] },
    limits: { wallMs: must(Count.parse(60_000)), memoryBytes: must(Count.parse(256 * 1024 * 1024)), outputBytes: must(Count.parse(64 * 1024)), hostCalls: must(Count.parse(1)) },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 1 },
  };
  const ran = await fresh.workspace.exec(program, () => undefined);
  assert.equal((await installing).kind, 'Installed');
  assert.deepEqual(ran.end, { kind: 'Exited', code: 0 }, utf8Text(ran.stderr));
  assert.equal(utf8Text(ran.stdout), '6\n');
});
