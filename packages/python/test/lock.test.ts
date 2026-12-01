import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { normalizePackageName, parsePyodideLock, PYODIDE_PINS, resolveWheels } from '../src/index.ts';
import type { PyodideLock } from '../src/index.ts';
import { pyodideFile } from './support/harness.ts';

function pinnedLock(): PyodideLock {
  const parsed = parsePyodideLock(readFileSync(pyodideFile('pyodide-lock.json'), 'utf8'));
  if (!parsed.ok) throw new Error(`the pinned lock file does not parse: ${JSON.stringify(parsed.error)}`);
  return parsed.value;
}

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function lockText(packages: string): string {
  return `{"info":{"abi_version":"2026_0","arch":"wasm32","platform":"emscripten_5_0_3","python":"3.14.2"},"packages":{${packages}}}`;
}

function entry(name: string, depends: readonly string[], overrides = ''): string {
  return (
    `"${name}":{"name":"${name}","version":"1.0","file_name":"${name}-1.0-py3-none-any.whl","sha256":"${SHA_A}",` +
    `"package_type":"package","install_dir":"site","depends":${JSON.stringify(depends)},"imports":["${name}"],` +
    `"unvendored_tests":false,"tool":{}${overrides}}`
  );
}

test('the pinned lock file parses into the domain type', () => {
  const lock = pinnedLock();
  assert.equal(lock.info.python, PYODIDE_PINS.python);
  assert.equal(lock.info.arch, 'wasm32');
  assert.ok(lock.packages.size > 300);
  const numpy = lock.packages.get('numpy');
  assert.ok(numpy !== undefined);
  assert.equal(numpy.kind, 'Package');
  assert.equal(numpy.target, 'SitePackages');
  assert.match(numpy.fileName, /^numpy-[0-9.]+-cp314-cp314-pyemscripten_2026_0_wasm32\.whl$/);
  assert.deepEqual(numpy.imports, ['numpy']);
  const openblas = lock.packages.get('libopenblas');
  assert.ok(openblas !== undefined);
  assert.equal(openblas.kind, 'SharedLibrary');
  assert.equal(openblas.target, 'DynamicLibraries');
});

test('numpy resolves to its one wheel, with the hash from the lock file', () => {
  const resolved = resolveWheels(pinnedLock(), ['numpy']);
  assert.ok(resolved.ok);
  assert.deepEqual(resolved.value, [
    {
      name: 'numpy',
      version: '2.4.6',
      fileName: 'numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl',
      sha256: 'a292c1f5d7d8a2208cd5e94fc467604c131cabcd2fc14fed6eefde121e7fabdf',
      target: 'SitePackages',
    },
  ]);
});

test('dependencies are resolved transitively, each wheel once and after what it needs', () => {
  const lock = pinnedLock();
  const resolved = resolveWheels(lock, ['pandas', 'NumPy', 'libsuitesparse']);
  assert.ok(resolved.ok);
  const names = resolved.value.map((wheel) => wheel.name);
  assert.equal(new Set(names).size, names.length);
  for (const expected of ['pandas', 'numpy', 'python-dateutil', 'six', 'pytz', 'libsuitesparse', 'libopenblas']) {
    assert.ok(names.includes(expected), `${expected} is missing from ${names.join(', ')}`);
  }
  for (const wheel of resolved.value) {
    const needs = lock.packages.get(wheel.name)?.depends ?? [];
    for (const dependency of needs) {
      assert.ok(names.indexOf(dependency) < names.indexOf(wheel.name), `${dependency} must come before ${wheel.name}`);
    }
  }
  assert.equal(resolved.value.find((wheel) => wheel.name === 'libopenblas')?.target, 'DynamicLibraries');
  assert.equal(resolved.value.find((wheel) => wheel.name === 'pandas')?.target, 'SitePackages');
});

test('an unknown package is an error that says who asked for it', () => {
  assert.deepEqual(resolveWheels(pinnedLock(), ['numpy', 'no-such-package']), {
    ok: false,
    error: { kind: 'UnknownPackage', name: 'no-such-package', requiredBy: { kind: 'None' } },
  });

  const broken = parsePyodideLock(lockText(entry('top', ['missing'])));
  assert.ok(broken.ok);
  assert.deepEqual(resolveWheels(broken.value, ['top']), {
    ok: false,
    error: { kind: 'UnknownPackage', name: 'missing', requiredBy: { kind: 'Some', value: 'top' } },
  });
});

test('a dependency cycle resolves to each wheel once', () => {
  const cyclic = parsePyodideLock(lockText(`${entry('a', ['b'])},${entry('b', ['a'])}`));
  assert.ok(cyclic.ok);
  const resolved = resolveWheels(cyclic.value, ['a']);
  assert.ok(resolved.ok);
  assert.deepEqual(
    resolved.value.map((wheel) => wheel.name),
    ['b', 'a'],
  );
});

test('package names are normalised the way package indexes do', () => {
  assert.equal(normalizePackageName('Python_Dateutil'), 'python-dateutil');
  assert.equal(normalizePackageName('ruamel.yaml'), 'ruamel-yaml');
  assert.equal(normalizePackageName('a-_.b'), 'a-b');
});

test('a malformed lock file is a parse error that names the place', () => {
  const notJson = parsePyodideLock('{');
  assert.ok(!notJson.ok);
  assert.equal(notJson.error.path, '$');

  const badHash = parsePyodideLock(lockText(entry('a', []).replace(SHA_A, 'xyz')));
  assert.ok(!badHash.ok);
  assert.equal(badHash.error.path, '$.packages.a.sha256');

  const badKind = parsePyodideLock(lockText(entry('a', []).replace('"package_type":"package"', '"package_type":"mystery"')));
  assert.ok(!badKind.ok);
  assert.equal(badKind.error.path, '$.packages.a.package_type');

  const missingField = parsePyodideLock(lockText(entry('a', []).replace('"version":"1.0",', '')));
  assert.ok(!missingField.ok);
  assert.equal(missingField.error.path, '$.packages.a.version');

  const unknownField = parsePyodideLock(lockText(entry('a', [], ',"surprise":1')));
  assert.ok(!unknownField.ok);
  assert.equal(unknownField.error.path, '$.packages.a.surprise');

  const escapingName = parsePyodideLock(lockText(entry('a', []).replace('a-1.0-py3-none-any.whl', '../a.whl')));
  assert.ok(!escapingName.ok);
  assert.equal(escapingName.error.path, '$.packages.a.file_name');

  const url = parsePyodideLock(lockText(entry('a', []).replace('a-1.0-py3-none-any.whl', 'https://example.com/a.whl')));
  assert.ok(!url.ok);

  const unnormalisedKey = parsePyodideLock(lockText(entry('A_b', [])));
  assert.ok(!unnormalisedKey.ok);
  assert.equal(unnormalisedKey.error.path, '$.packages.A_b');

  assert.ok(parsePyodideLock(lockText(entry('a', []).replace(SHA_A, SHA_B))).ok);
});
