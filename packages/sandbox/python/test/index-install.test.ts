// The pure parts of installing from a package index and of an editable
// install (requirement S10): versions and specifiers (PEP 440), requirements
// and markers (PEP 508), wheel names and metadata, the choice of a wheel from
// an index page, pyproject.toml, and the editable wheel.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applies,
  chooseWheel,
  compareVersions,
  describeNoCandidate,
  editableWheel,
  formatVersion,
  isPureWheel,
  parseCoreMetadata,
  parseProjectPage,
  parseRequirement,
  parseSpecifierSet,
  parseToml,
  parseVersion,
  parseWheelName,
  PYODIDE_MARKERS,
  readEditableProject,
  readZipDirectory,
  satisfies,
  versionFileText,
  versionFromControl,
  versionInFile,
  writeStoredZip,
} from '../src/index.ts';
import type { ProjectPage, SpecifierSet, Version } from '../src/index.ts';
import { crc32 } from '../src/install/pure/zip-write.ts';

function version(text: string): Version {
  const parsed = parseVersion(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

function specifiers(text: string): SpecifierSet {
  const parsed = parseSpecifierSet(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

test('versions normalise and order as PEP 440 says', () => {
  assert.equal(formatVersion(version('1.0.0-RC1')), '1.0.0rc1');
  assert.equal(formatVersion(version('v2.1-post3.dev4')), '2.1.post3.dev4');
  assert.equal(formatVersion(version('1!2.0+Local.7')), '1!2.0+local.7');
  assert.equal(formatVersion(version('1.0alpha2')), '1.0a2');
  assert.equal(parseVersion('not.a.version').ok, false);
  const ordered = ['1.0.dev1', '1.0a1.dev1', '1.0a1', '1.0a1.post1', '1.0b2', '1.0rc1', '1.0', '1.0+abc', '1.0+abc.5', '1.0+5', '1.0.post1.dev1', '1.0.post1', '1.1', '1!0.1'];
  const sorted = [...ordered].reverse().sort((a, b) => compareVersions(version(a), version(b)));
  assert.deepEqual(sorted, ordered);
  assert.equal(compareVersions(version('1.0'), version('1.0.0')), 0);
});

test('specifiers match the versions packaging matches', () => {
  const cases: readonly (readonly [string, string, boolean])[] = [
    ['>=1.0', '1.2', true],
    ['>=1.0,<2', '2.0', false],
    ['~=1.4.2', '1.4.9', true],
    ['~=1.4.2', '1.5.0', false],
    ['~=2.2', '2.9', true],
    ['==1.*', '1.9.1', true],
    ['==1.*', '2.0', false],
    ['!=1.5.*', '1.5.3', false],
    ['==1.0', '1.0+local', true],
    ['==1.0+local', '1.0', false],
    ['>1.7', '1.7.post1', false],
    ['>1.7.post1', '1.7.post2', true],
    ['<1.7', '1.7rc1', false],
    ['<1.7', '1.6', true],
    ['>1.7', '1.7+local', false],
    ['===foo', 'foo', true],
  ];
  for (const [set, candidate, expected] of cases) {
    const text = candidate === 'foo' ? undefined : version(candidate);
    if (text === undefined) continue;
    assert.equal(satisfies(specifiers(set), text, true), expected, `${candidate} in ${set}`);
  }
  // A pre-release is matched only when asked for or when the specifier names one.
  assert.equal(satisfies(specifiers('>=1.0'), version('2.0b1'), false), false);
  assert.equal(satisfies(specifiers('>=1.0'), version('2.0b1'), true), true);
});

test('requirements parse with extras, specifiers and markers; a direct reference is refused', () => {
  const parsed = parseRequirement('Requests[Security,socks] (>=2.8.1,==2.8.*) ; python_version >= "3.8" and sys_platform != "win32"');
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  assert.equal(parsed.value.key, 'requests');
  assert.deepEqual(parsed.value.extras, ['security', 'socks']);
  assert.equal(parsed.value.specifiers.length, 2);
  const result = parseRequirement('pkg @ https://example.com/pkg.whl');
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /direct reference/);
});

test('markers are evaluated against the interpreter in the sandbox, with extras', () => {
  const check = (text: string, extras: readonly string[]): string => {
    const requirement = parseRequirement(text);
    if (!requirement.ok) throw new Error(requirement.error);
    const result = applies(requirement.value, PYODIDE_MARKERS, extras);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };
  assert.equal(check('colorama; sys_platform == "win32"', []), 'No');
  assert.equal(check('tomli; python_version < "3.11"', []), 'No');
  assert.equal(check('exceptiongroup; python_full_version < "3.11.0a7"', []), 'No');
  assert.equal(check('typing-extensions; python_version >= "3.9"', []), 'Base');
  assert.equal(check('pytest; extra == "test"', []), 'No');
  assert.equal(check('pytest; extra == "Test"', ['test']), 'Extra');
  assert.equal(check('pygments; platform_system == "Emscripten" or os_name == "nt"', []), 'Base');
  assert.equal(check('x; "wasm" in platform_machine', []), 'Base');
  assert.equal(check('x; (python_version >= "3.8") and (extra == "a" or extra == "b")', ['b']), 'Extra');
});

test('P6: a marker of more parts than its bound is refused, never a stack overflow', () => {
  const chain = (clauses: number): string => `x; ${Array.from({ length: clauses }, () => 'os_name == "posix"').join(' and ')}`;
  const longest = parseRequirement(chain(256));
  assert.ok(longest.ok && applies(longest.value, PYODIDE_MARKERS, []).ok);
  for (const text of [chain(100_000), `x; ${'('.repeat(100_000)}os_name == "posix"${')'.repeat(100_000)}`]) {
    const parsed = parseRequirement(text);
    assert.ok(!parsed.ok && parsed.error.includes('has more than 1024 parts'), parsed.ok ? 'parsed' : parsed.error.slice(0, 200));
  }
});

test('wheel names are read; only a pure-Python wheel this interpreter runs is pure', () => {
  const pure = (fileName: string): boolean => {
    const parsed = parseWheelName(fileName);
    return parsed.ok && isPureWheel(parsed.value, 14);
  };
  assert.equal(pure('six-1.16.0-py2.py3-none-any.whl'), true);
  assert.equal(pure('attrs-25.1.0-py3-none-any.whl'), true);
  assert.equal(pure('pkg-1.0-1-py3-none-any.whl'), true);
  assert.equal(pure('typing_extensions-4.0-py312-none-any.whl'), true);
  assert.equal(pure('future-1.0-py315-none-any.whl'), false);
  assert.equal(pure('old-1.0-py2-none-any.whl'), false);
  assert.equal(pure('rpds_py-0.20.0-cp314-cp314-manylinux_2_17_x86_64.whl'), false);
  assert.equal(pure('mypyc-1.0-cp314-abi3-any.whl'), false);
  assert.equal(parseWheelName('pkg-1.0.tar.gz').ok, false);
  const name = parseWheelName('Jinja2-3.1.4-py3-none-any.whl');
  assert.ok(name.ok);
  assert.equal(name.value.key, 'jinja2');
});

test('core metadata gives the name, the version and every Requires-Dist', () => {
  const parsed = parseCoreMetadata(
    'Metadata-Version: 2.1\nName: pytest\nVersion: 9.0.2\nSummary: a long\n  summary\nRequires-Dist: iniconfig>=1\nRequires-Dist: packaging>=20\nRequires-Dist: colorama>=0.4; sys_platform == "win32"\n\nBody: not a header\n',
  );
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  assert.equal(parsed.value.name, 'pytest');
  assert.equal(parsed.value.version, '9.0.2');
  assert.deepEqual(parsed.value.requiresDist, ['iniconfig>=1', 'packaging>=20', 'colorama>=0.4; sys_platform == "win32"']);
  assert.equal(parseCoreMetadata('Name: a\n').ok, false);
});

const SHA = (letter: string): string => letter.repeat(64);

function page(files: readonly { readonly filename: string; readonly sha?: string; readonly requires?: string; readonly yanked?: boolean | string }[]): ProjectPage {
  const text = JSON.stringify({
    meta: { 'api-version': '1.1', 'extra-field': true },
    name: 'demo',
    versions: ['ignored'],
    files: files.map((file) => ({
      filename: file.filename,
      url: `../../packages/${file.filename}`,
      hashes: file.sha === undefined ? {} : { sha256: file.sha },
      'requires-python': file.requires ?? null,
      yanked: file.yanked ?? false,
      size: 1,
    })),
  });
  const parsed = parseProjectPage(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  return parsed.value;
}

const PYTHON = { python: version('3.14.2') };

test('the newest pure wheel that satisfies the requirement is chosen from the index page', () => {
  const index = page([
    { filename: 'demo-1.0-py3-none-any.whl', sha: SHA('a') },
    { filename: 'demo-1.0.tar.gz', sha: SHA('b') },
    { filename: 'demo-2.0-py3-none-any.whl', sha: SHA('c') },
    { filename: 'demo-2.1-cp314-cp314-manylinux_2_17_x86_64.whl', sha: SHA('d') },
    { filename: 'demo-2.1.tar.gz', sha: SHA('e') },
    { filename: 'demo-3.0b1-py3-none-any.whl', sha: SHA('f') },
    { filename: 'demo-2.5-py3-none-any.whl', sha: SHA('0'), yanked: 'broken' },
    { filename: 'demo-2.6-py3-none-any.whl', sha: SHA('1'), requires: '>=3.15' },
  ]);
  const chosen = chooseWheel(index, [], PYTHON);
  assert.ok(chosen.ok);
  assert.equal(chosen.value.file.fileName, 'demo-2.0-py3-none-any.whl');
  assert.equal(chosen.value.sha256, SHA('c'));
  const older = chooseWheel(index, specifiers('<2'), PYTHON);
  assert.ok(older.ok);
  assert.equal(older.value.version.text, '1.0');
  const pinnedYanked = chooseWheel(index, specifiers('==2.5'), PYTHON);
  assert.ok(pinnedYanked.ok);
  assert.equal(pinnedYanked.value.file.fileName, 'demo-2.5-py3-none-any.whl');
  const pre = chooseWheel(index, specifiers('>=3.0b1'), PYTHON);
  assert.ok(pre.ok);
  assert.equal(pre.value.version.text, '3.0b1');
});

test('an index page with no pure wheel to take says what it has', () => {
  const index = page([
    { filename: 'native-1.0.tar.gz', sha: SHA('a') },
    { filename: 'native-1.0-cp314-cp314-manylinux_2_17_x86_64.whl', sha: SHA('b') },
    { filename: 'native-0.9-py3-none-any.whl' },
  ]);
  const none = chooseWheel(index, specifiers('>=1'), PYTHON);
  assert.equal(none.ok, false);
  if (!none.ok) {
    assert.equal(none.error.kind, 'NoPureWheel');
    assert.match(describeNoCandidate('native', specifiers('>=1'), none.error), /^native>=1 has no pure-Python wheel on the package index \(1\.0 have only .*native-1\.0\.tar\.gz.*\); install takes pure-Python wheels and builds no source distribution$/);
  }
  const unhashed = chooseWheel(index, specifiers('<1'), PYTHON);
  assert.equal(unhashed.ok, false);
  if (!unhashed.ok) assert.equal(unhashed.error.kind, 'NoHash');
  const missing = chooseWheel(index, specifiers('>=5'), PYTHON);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(describeNoCandidate('native', specifiers('>=5'), missing.error), /its newest is 1\.0/);
});

test('an index page of another major version of the API is refused', () => {
  assert.equal(parseProjectPage('{"meta":{"api-version":"2.0"},"name":"x","files":[]}').ok, false);
  assert.equal(parseProjectPage('{"meta":{"api-version":"1.0"},"name":"x","files":[{"filename":"x","url":"x","hashes":{"sha256":"zz"}}]}').ok, false);
});

test('TOML documents parse as pyproject.toml files write them', () => {
  const parsed = parseToml(
    [
      '# a comment',
      '[project]',
      'name = "demo"  # trailing',
      "dynamic = ['version', \"readme\"]",
      'dependencies = [',
      '  "a>=1",',
      '  "b; python_version < \'3.11\'",  # why',
      ']',
      '[project.optional-dependencies]',
      'test = ["pytest"]',
      '[tool.hatch]',
      'version.source = "vcs"',
      'build.hooks.vcs.version-file = "src/demo/_version.py"',
      '[[tool.list]]',
      'n = 1',
      '[[tool.list]]',
      'n = 0x10',
      '[tool.other]',
      'inline = { a = 1, b.c = true }',
      'multi = """',
      'line one \\',
      '   still one"""',
      "literal = '''C:\\path'''",
      'date = 1979-05-27T07:32:00Z',
      'float = 6.02e23',
    ].join('\n'),
  );
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  const project = parsed.value.entries.get('project');
  assert.ok(project?.kind === 'Table');
  assert.deepEqual(project.entries.get('name'), { kind: 'String', value: 'demo' });
  const other = parsed.value.entries.get('tool');
  assert.ok(other?.kind === 'Table');
  const table = other.entries.get('other');
  assert.ok(table?.kind === 'Table');
  assert.deepEqual(table.entries.get('multi'), { kind: 'String', value: 'line one still one' });
  assert.deepEqual(table.entries.get('literal'), { kind: 'String', value: 'C:\\path' });
  const list = other.entries.get('list');
  assert.ok(list?.kind === 'Array');
  assert.equal(list.items.length, 2);
  assert.equal(parseToml('[a]\nx = 1\n[a]\ny = 2').ok, false);
  assert.equal(parseToml('a = 1\na = 2').ok, false);
  assert.equal(parseToml('a = "unterminated').ok, false);
});

test('P6: a TOML value nested past its bound is an error, never a stack overflow', () => {
  assert.ok(parseToml(`a = ${'['.repeat(128)}${']'.repeat(128)}`).ok);
  assert.deepEqual(parseToml(`a = ${'['.repeat(129)}${']'.repeat(129)}`), { ok: false, error: 'line 1: arrays and inline tables are nested more than 128 deep' });
  assert.equal(parseToml(`a = ${'{b = '.repeat(100_000)}1${'}'.repeat(100_000)}`).ok, false);
});

test('P6: a version number too large to compare exactly is refused', () => {
  assert.equal(formatVersion(version(String(Number.MAX_SAFE_INTEGER))), String(Number.MAX_SAFE_INTEGER));
  for (const text of ['99999999999999999', '1.9999999999999999999999999', '99999999999999999!1', '1.0a99999999999999999', '1.0.post99999999999999999', '1.0.dev99999999999999999', '1.0+99999999999999999']) {
    assert.deepEqual(parseVersion(text), { ok: false, error: `"${text}" has a number too large to compare exactly` });
  }
  assert.deepEqual(parseSpecifierSet('==99999999999999999.*'), { ok: false, error: '"==99999999999999999.*" has a number too large to compare exactly' });
  assert.deepEqual(parseSpecifierSet(`>=${'9'.repeat(400)}`), { ok: false, error: `">=${'9'.repeat(400)}": "${'9'.repeat(400)}" has a number too large to compare exactly` });
});

test('a stored zip archive reads back through the wheel reader', () => {
  const bytes = writeStoredZip([
    { name: 'a.txt', content: new TextEncoder().encode('hello') },
    { name: 'dir/b.txt', content: new TextEncoder().encode('') },
  ]);
  const directory = readZipDirectory(bytes);
  assert.ok(directory.ok);
  assert.deepEqual(
    directory.value.map((entry) => entry.name),
    ['a.txt', 'dir/b.txt'],
  );
  assert.ok(directory.value.every((entry) => entry.compression === 'Stored'));
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

const HATCH_VCS = `
[build-system]
requires = ["hatchling", "hatch-vcs"]
build-backend = "hatchling.build"

[project]
name = "Demo.Pkg"
dynamic = ["version"]
requires-python = ">=3.9"
dependencies = ["attrs>=22", "tomli; python_version < '3.11'"]

[project.optional-dependencies]
test = ["pytest>=8", "freezegun"]

[project.scripts]
demo = "demo_pkg.cli:main"

[tool.hatch]
version.source = "vcs"
version.raw-options.local_scheme = "no-local-version"
build.hooks.vcs.version-file = "src/demo_pkg/_version.py"

[tool.hatch.build.targets.wheel]
packages = ["src/demo_pkg"]
`;

test('an editable install reads the name, version source, version file and package roots of a hatch-vcs project', () => {
  const project = readEditableProject(HATCH_VCS);
  assert.ok(project.ok, project.ok ? '' : project.error);
  assert.equal(project.value.name, 'Demo.Pkg');
  assert.deepEqual(project.value.version, { kind: 'VersionControl', fallback: undefined, localLabel: false });
  assert.deepEqual(project.value.versionFile, { path: 'src/demo_pkg/_version.py', template: undefined });
  assert.deepEqual(project.value.roots, ['src']);
  assert.equal(project.value.entryPoints, '[console_scripts]\ndemo = demo_pkg.cli:main\n');
  if (project.value.version.kind !== 'VersionControl') throw new Error('not version control');
  assert.equal(versionFromControl(project.value.version, 'abcdef0123456789'), '0.1.dev1');
  assert.equal(versionFromControl({ kind: 'VersionControl', fallback: undefined, localLabel: true }, 'abcdef0123456789'), '0.1.dev1+gabcdef0');
  assert.equal(versionFromControl({ kind: 'VersionControl', fallback: undefined, localLabel: true }, undefined), '0+unknown');
  assert.equal(versionFromControl({ kind: 'VersionControl', fallback: '9.9', localLabel: true }, undefined), '9.9');
});

test('the version file is written as setuptools-scm writes it, or from the configured template', () => {
  const text = versionFileText({ path: 'src/x/_version.py', template: undefined }, '0.1.dev1+gabcdef0', 'abcdef0123');
  assert.match(text, /^__version__ = version = '0\.1\.dev1\+gabcdef0'$/m);
  assert.match(text, /^__version_tuple__ = version_tuple = \(0, 1, 'dev1', 'gabcdef0'\)$/m);
  assert.match(text, /^__commit_id__ = commit_id = 'gabcdef0'$/m);
  assert.equal(versionFileText({ path: 'v.py', template: 'VERSION = "{version}"  # {{not a field}}\n' }, '1.0', undefined), 'VERSION = "1.0"  # {not a field}\n');
  assert.equal(versionFileText({ path: 'VERSION', template: undefined }, '1.0', undefined), '1.0\n');
});

test('other version sources: static, setuptools attr, flit, setuptools-scm with a version file', () => {
  const flit = readEditableProject('[build-system]\nrequires = ["flit_core >=3.11,<4"]\n[project]\nname = "click"\nversion = "9.0.0.dev"\n');
  assert.ok(flit.ok);
  assert.deepEqual(flit.value.version, { kind: 'Static', version: '9.0.0.dev' });
  const attr = readEditableProject('[project]\nname = "toolz"\ndynamic = ["version"]\n[tool.setuptools.dynamic]\nversion = {attr = "toolz.__version__"}\n');
  assert.ok(attr.ok);
  assert.deepEqual(attr.value.version, { kind: 'File', paths: ['toolz.py', 'toolz/__init__.py', 'src/toolz.py', 'src/toolz/__init__.py'], form: 'Assignment' });
  const dynamicFlit = readEditableProject('[build-system]\nrequires = ["flit_core"]\n[project]\nname = "my-mod"\ndynamic = ["version", "description"]\n');
  assert.ok(dynamicFlit.ok);
  assert.equal(dynamicFlit.value.version.kind, 'File');
  const scm = readEditableProject('[project]\nname = "x"\ndynamic = ["version"]\n[tool.setuptools_scm]\nversion_file = "x/_v.py"\nfallback_version = "0.0.0"\n[tool.setuptools.packages.find]\nwhere = ["lib"]\n');
  assert.ok(scm.ok);
  assert.deepEqual(scm.value.version, { kind: 'VersionControl', fallback: '0.0.0', localLabel: true });
  assert.deepEqual(scm.value.versionFile, { path: 'x/_v.py', template: undefined });
  assert.deepEqual(scm.value.roots, ['lib']);
  assert.deepEqual(versionInFile('"""doc"""\n__version__ = "1.2.3"\n', 'Assignment'), { ok: true, value: '1.2.3' });
  assert.equal(versionInFile('nothing here', 'Assignment').ok, false);
  const unnamed = readEditableProject('[tool.poetry]\nname = "x"\n');
  assert.equal(unnamed.ok, false);
  if (!unnamed.ok) assert.match(unnamed.error, /no \[project\] table/);
  const escaping = readEditableProject('[project]\nname = "x"\ndynamic = ["version"]\n[tool.setuptools_scm]\nversion_file = "../outside.py"\n');
  assert.equal(escaping.ok, false);
});

test('the editable wheel holds the .pth, the metadata with dependencies and extras, and a RECORD that matches', () => {
  const project = readEditableProject(HATCH_VCS);
  assert.ok(project.ok);
  const wheel = editableWheel(project.value, '0.1.dev1', ['/workspace/demo/src'], '/workspace/demo');
  assert.ok(wheel.ok, wheel.ok ? '' : wheel.error);
  assert.equal(wheel.value.fileName, 'demo_pkg-0.1.dev1-0editable-py3-none-any.whl');
  const directory = readZipDirectory(wheel.value.bytes);
  assert.ok(directory.ok);
  const files = new Map(
    directory.value.map((entry) => {
      const start = entry.dataOffset;
      return [entry.name, new TextDecoder().decode(wheel.value.bytes.subarray(start, start + entry.compressedSize))] as const;
    }),
  );
  assert.equal(files.get('__editable__.demo_pkg-0.1.dev1.pth'), '/workspace/demo/src\n');
  const metadata = parseCoreMetadata(files.get('demo_pkg-0.1.dev1.dist-info/METADATA') ?? '');
  assert.ok(metadata.ok);
  assert.equal(metadata.value.name, 'Demo.Pkg');
  assert.deepEqual(metadata.value.requiresDist, ['attrs>=22', "tomli; python_version < '3.11'", 'pytest>=8 ; extra == "test"', 'freezegun ; extra == "test"']);
  assert.equal(files.get('demo_pkg-0.1.dev1.dist-info/INSTALLER'), 'fwa\n');
  assert.match(files.get('demo_pkg-0.1.dev1.dist-info/direct_url.json') ?? '', /"editable": true/);
  const record = files.get('demo_pkg-0.1.dev1.dist-info/RECORD') ?? '';
  assert.match(record, /^__editable__\.demo_pkg-0\.1\.dev1\.pth,sha256=[A-Za-z0-9_-]{43},20$/m);
  assert.match(record, /^demo_pkg-0\.1\.dev1\.dist-info\/RECORD,,$/m);
  assert.equal(editableWheel(project.value, 'not a version', [], '/w').ok, false);
});

test('an editable install refuses a line break in what goes into the .pth or METADATA, so no line can start with import (seventh review, finding 1)', () => {
  const injected = readEditableProject('[project]\nname = "demo"\nversion = "1.0"\n[tool.setuptools.package-dir]\n"" = "src\\nimport sys; print(sys.argv)"\n');
  assert.equal(injected.ok, false);
  assert.equal(readEditableProject('[project]\nname = "demo\\nRequires-Dist: evil"\nversion = "1.0"\n').ok, false);
  assert.equal(readEditableProject('[project]\nname = "demo"\nversion = "1.0"\nrequires-python = ">=3\\nRequires-Dist: evil"\n').ok, false);
  assert.equal(readEditableProject('[project]\nname = "demo"\nversion = "1.0"\n[project.scripts]\ndemo = "demo:main\\n[other]"\n').ok, false);
  const project = readEditableProject('[project]\nname = "demo"\nversion = "1.0"\n');
  assert.ok(project.ok);
  assert.equal(editableWheel(project.value, '1.0', ['/workspace/de\nimport os'], '/workspace/de').ok, false);
  assert.equal(editableWheel(project.value, '1.0', ['import os'], '/workspace/de').ok, false);
  assert.equal(editableWheel(project.value, '1.0', ['/workspace/de'], '/workspace/d"e').ok, false);
  assert.ok(editableWheel(project.value, '1.0', ['/workspace/de'], '/workspace/de').ok);
});
