// The `install` tool with a package index (S10, E3): pure-Python wheels of
// packages the interpreter's lock file does not have come from the index, and
// a checkout is installed as editable. The index is a stand-in served to the
// real egress proxy, with wheels made here; the lock file's wheels come from
// the local cache. No test downloads anything.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeStoredZip } from '@fwa/python';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { PYODIDE_PINS } from '../../../sandbox/python/src/runtime/pins.ts';
import { log, open, readFile, settled, tempDirectory, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);
const KEYS = { ANTHROPIC_API_KEY: 'sk-ant-test-0000' };
const BASE = PYODIDE_PINS.wheelBaseUrl;
const INDEX = 'https://pypi.org/simple/';
const FILES = 'https://files.pythonhosted.org/packages/';
const CACHE = process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? `/opt/toolchains/pyodide-cache/v${PYODIDE_PINS.version}`;

const encoder = new TextEncoder();

/** A pure-Python wheel: one module, and its metadata. */
function wheel(distribution: string, version: string, module: string, source: string, requires: readonly string[] = []): Uint8Array {
  const info = `${distribution}-${version}.dist-info`;
  const metadata = [`Metadata-Version: 2.1`, `Name: ${distribution.replace(/_/g, '-')}`, `Version: ${version}`, ...requires.map((line) => `Requires-Dist: ${line}`), ''].join('\n');
  return writeStoredZip([
    { name: `${module}/__init__.py`, content: encoder.encode(source) },
    { name: `${info}/METADATA`, content: encoder.encode(metadata) },
    { name: `${info}/WHEEL`, content: encoder.encode('Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n') },
    { name: `${info}/RECORD`, content: encoder.encode('') },
  ]);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface IndexFile {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  /** The hash the index gives; the file's own unless a test says otherwise. */
  readonly sha256?: string;
  /** Where the index says it is; under the files host unless a test says otherwise. */
  readonly url?: string;
  readonly requiresPython?: string;
}

const TINYDEP_OLD = wheel('tinydep', '1.0', 'tinydep', 'VALUE = 1\n');
const TINYDEP = wheel('tinydep', '1.2', 'tinydep', 'VALUE = 12\n');
const TINYDEP_FUTURE = wheel('tinydep', '9.0', 'tinydep', 'VALUE = 90\n');
const TINYEXTRA = wheel('tinyextra', '1.0', 'tinyextra', 'FANCY = True\n');
const TINYATTRS = wheel('tinyattrs', '2.0', 'tinyattrs', 'from tinydep import VALUE\n', [
  'tinydep>=1.1',
  'six>=1.10',
  'colorama; sys_platform == "win32"',
  'tomli; python_version < "3.11"',
  'tinyextra; extra == "fancy"',
]);

/** The projects of the stand-in index. */
const PROJECTS: ReadonlyMap<string, readonly IndexFile[]> = new Map([
  [
    'tinydep',
    [
      { fileName: 'tinydep-1.0-py3-none-any.whl', bytes: TINYDEP_OLD },
      { fileName: 'tinydep-1.2-py3-none-any.whl', bytes: TINYDEP },
      { fileName: 'tinydep-1.2.tar.gz', bytes: encoder.encode('source') },
      // Newer, but for a Python this interpreter is not.
      { fileName: 'tinydep-9.0-py3-none-any.whl', bytes: TINYDEP_FUTURE, requiresPython: '>=3.99' },
    ],
  ],
  ['tinyextra', [{ fileName: 'tinyextra-1.0-py3-none-any.whl', bytes: TINYEXTRA }]],
  ['tinyattrs', [{ fileName: 'tinyattrs-2.0-py3-none-any.whl', bytes: TINYATTRS }]],
  [
    'nativeonly',
    [
      { fileName: 'nativeonly-1.0.tar.gz', bytes: encoder.encode('source') },
      { fileName: 'nativeonly-1.0-cp314-cp314-manylinux_2_17_x86_64.whl', bytes: encoder.encode('compiled') },
    ],
  ],
  ['badhash', [{ fileName: 'badhash-1.0-py3-none-any.whl', bytes: wheel('badhash', '1.0', 'badhash', ''), sha256: '0'.repeat(64) }]],
  ['elsewhere', [{ fileName: 'elsewhere-1.0-py3-none-any.whl', bytes: wheel('elsewhere', '1.0', 'elsewhere', ''), url: 'https://mirror.example/elsewhere-1.0-py3-none-any.whl' }]],
]);

function fileUrl(project: string, file: IndexFile): string {
  return file.url ?? `${FILES}${sha256(file.bytes).slice(0, 2)}/${project}/${file.fileName}`;
}

function projectPage(project: string, files: readonly IndexFile[]): string {
  return JSON.stringify({
    meta: { 'api-version': '1.1', '_last-serial': 1 },
    name: project,
    versions: [],
    files: files.map((file) => ({
      filename: file.fileName,
      url: fileUrl(project, file),
      hashes: { sha256: file.sha256 ?? sha256(file.bytes) },
      'requires-python': file.requiresPython ?? null,
      yanked: false,
      size: file.bytes.length,
    })),
  });
}

/** The network: the stand-in index and its files, and the lock file's wheels from the cache. Every request is noted. */
function indexNetwork(): { readonly fetch: typeof fetch; readonly seen: string[] } {
  const seen: string[] = [];
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push(`${request.method} ${request.url}`);
    if (request.url.startsWith(BASE)) {
      const file = join(CACHE, request.url.slice(BASE.length));
      if (!existsSync(file)) return new Response('not found', { status: 404 });
      return new Response(readFileSync(file), { status: 200 });
    }
    if (request.url.startsWith(INDEX)) {
      const project = request.url.slice(INDEX.length).replace(/\/$/, '');
      const files = PROJECTS.get(project);
      if (files === undefined) return new Response('not found', { status: 404 });
      assert.equal(request.headers.get('accept'), 'application/vnd.pypi.simple.v1+json', 'the JSON form of the simple API is asked for');
      return new Response(projectPage(project, files), { status: 200, headers: { 'content-type': 'application/vnd.pypi.simple.v1+json' } });
    }
    for (const [project, files] of PROJECTS) {
      const file = files.find((candidate) => fileUrl(project, candidate) === request.url);
      if (file !== undefined) return new Response(file.bytes, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetch: network, seen };
}

function pureLine(name: string, version: string, fileName: string, bytes: Uint8Array): string {
  return `${name} ${version}: installed from the package index (${fileName}, sha256 ${sha256(bytes)})`;
}

test('S10: install takes pure-Python wheels from the package index through the proxy, with their requirements, markers and extras', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('i1', 'install', { packages: ['tinyattrs[fancy]>=1.5'] })),
    reply(call('p1', 'run_python', { code: 'import tinyattrs, tinyextra, importlib.metadata as m\nprint(tinyattrs.VALUE, tinyextra.FANCY, m.version("tinyattrs"), m.version("tinydep"))' })),
    reply(call('i2', 'install', { packages: ['nativeonly'] })),
    reply(call('i3', 'install', { packages: ['badhash'] })),
    reply(call('i4', 'install', { packages: ['elsewhere'] })),
    reply(call('i5', 'install', { packages: ['tinydep<1.1'] })),
    reply(call('i6', 'install', { packages: ['tinydep>=1', 'no-such-project'] })),
    reply(say('Done.')),
  ]);
  const network = indexNetwork();
  const opened = await open(tempDirectory('install-index'), config, scripted.provider, network.fetch, KEYS);
  try {
    opened.session.send('Install tinyattrs.', 'Next');
    await settled(opened, 120_000);
    const results = (n: number): string | undefined => toolResults(scripted.requests[n + 1]!.items)[n];
    // six is in the interpreter's own list, and a version of it satisfies the requirement: it comes from there. The rest from the index; colorama and tomli do not apply here.
    assert.equal(
      results(0),
      [
        'Ok: six 1.17.0: installed',
        pureLine('tinydep', '1.2', 'tinydep-1.2-py3-none-any.whl', TINYDEP),
        pureLine('tinyextra', '1.0', 'tinyextra-1.0-py3-none-any.whl', TINYEXTRA),
        pureLine('tinyattrs', '2.0', 'tinyattrs-2.0-py3-none-any.whl', TINYATTRS),
      ].join('\n'),
    );
    assert.equal(results(1), 'Ok: stdout:\n12 True 2.0 1.2\n');
    assert.equal(
      results(2),
      'Error: nativeonly has no pure-Python wheel on the package index (1.0 have only nativeonly-1.0.tar.gz, nativeonly-1.0-cp314-cp314-manylinux_2_17_x86_64.whl); install takes pure-Python wheels and builds no source distribution',
    );
    assert.match(results(3) ?? '', /^Error: badhash: the downloaded wheel's hash is [0-9a-f]{64}, and the package index says 0{64}$/);
    assert.equal(
      results(4),
      'Error: elsewhere: the package index keeps elsewhere-1.0-py3-none-any.whl at https://mirror.example/elsewhere-1.0-py3-none-any.whl, outside its files address (pythonWheels.index.filesUrl is https://files.pythonhosted.org/packages/)',
    );
    assert.equal(results(5), 'Error: tinydep-1.2-py3-none-any.whl is installed in this layer, which is not tinydep<1.1; install does not replace an installed package');
    assert.equal(results(6), 'Error: the package index has no project called no-such-project');
    assert.ok(!network.seen.some((line) => line.includes('mirror.example')), 'a file outside the files address is not fetched');

    // Recorded where installs are recorded: what was installed, its hash, and where it came from.
    const record = await readFile(opened, '/.agent/site-packages/.installed-wheels/tinydep-1.2-py3-none-any.whl');
    assert.equal(record, `name: tinydep\nversion: 1.2\nsha256: ${sha256(TINYDEP)}\nsource: index ${fileUrl('tinydep', { fileName: 'tinydep-1.2-py3-none-any.whl', bytes: TINYDEP })}\n`);
    // Each request is an egress request under the rules that name the index and its file host (E8).
    const rules = new Set(log(opened).flatMap((event) => (event.kind === 'egress_request' && event.record.rule.kind === 'Matched' ? [event.record.rule.id] : [])));
    assert.deepEqual([...rules].sort(), ['python-index', 'python-index-files', 'python-wheels']);
  } finally {
    await opened.workspace.terminate();
  }
});

test('S10: a lock file package gets what its metadata asks for from the lock file too: pytest gets packaging', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('i1', 'install', { packages: ['pytest'] })),
    reply(call('p1', 'run_python', { code: 'import pytest, packaging.version\nprint(pytest.__version__, packaging.version.Version("1.0") < packaging.version.Version("1.1"))' })),
    reply(say('Done.')),
  ]);
  const network = indexNetwork();
  const opened = await open(tempDirectory('install-pytest'), config, scripted.provider, network.fetch, KEYS);
  try {
    opened.session.send('Install pytest.', 'Next');
    await settled(opened, 120_000);
    const installed = toolResults(scripted.requests[1]!.items)[0] ?? '';
    assert.match(installed, /^Ok: /);
    assert.match(installed, /^packaging 26\.1: installed$/m, 'packaging is in pytest\'s Requires-Dist, and not in its list of dependencies in the lock file');
    assert.match(installed, /^pytest 9\.0\.2: installed$/m);
    assert.equal(toolResults(scripted.requests[2]!.items)[1], 'Ok: stdout:\n9.0.2 True\n');
    assert.ok(network.seen.every((line) => line.startsWith(`GET ${BASE}`)), 'everything came from the lock file');
  } finally {
    await opened.workspace.terminate();
  }
});

test('E3: a role the egress rules do not let reach the package index cannot install from it, and is told why', async () => {
  const settings = JSON.parse(config);
  settings.egress.rules = settings.egress.rules.filter((rule: { id: string }) => rule.id !== 'python-index');
  const scripted = scriptedProvider('anthropic', [reply(call('i1', 'install', { packages: ['tinydep'] })), reply(say('Done.'))]);
  const network = indexNetwork();
  const opened = await open(tempDirectory('install-index-denied'), JSON.stringify(settings), scripted.provider, network.fetch, KEYS);
  try {
    opened.session.send('Install tinydep.', 'Next');
    await settled(opened);
    assert.match(toolResults(scripted.requests[1]!.items)[0]!, /^Error: tinydep: egress denied: no rule allows role lead to send GET to pypi\.org\/simple\/tinydep\//);
    assert.deepEqual(network.seen, [], 'nothing left the machine');
  } finally {
    await opened.workspace.terminate();
  }
});

const PYPROJECT = `
[build-system]
requires = ["hatchling", "hatch-vcs"]
build-backend = "hatchling.build"

[project]
name = "demo-pkg"
dynamic = ["version"]
requires-python = ">=3.10"
dependencies = ["tinydep>=1"]

[project.optional-dependencies]
test = ["six"]

[tool.hatch.version]
source = "vcs"

[tool.hatch.build.hooks.vcs]
version-file = "src/demo_pkg/_version.py"
`;

test('S10: install -e installs a checkout as editable: its source on sys.path, its metadata, its dependencies, and the version file its build writes', async () => {
  const check = 'import demo_pkg, importlib.metadata as m\nprint(demo_pkg.__version__, demo_pkg.GREETING, m.version("demo-pkg"), m.requires("demo-pkg"), demo_pkg.__file__)';
  const scripted = scriptedProvider('anthropic', [
    reply(call('m1', 'shell', { command: 'mkdir -p /workspace/demo/src/demo_pkg' })),
    reply(call('w1', 'write_file', { path: 'demo/pyproject.toml', content: PYPROJECT })),
    reply(call('w2', 'write_file', { path: 'demo/src/demo_pkg/__init__.py', content: 'from ._version import __version__\nGREETING = "hello"\n' })),
    reply(call('i1', 'install', { editable: ['demo[test]'] })),
    reply(call('p1', 'run_python', { code: check })),
    reply(call('w3', 'write_file', { path: 'demo/src/demo_pkg/__init__.py', content: 'from ._version import __version__\nGREETING = "changed"\n' })),
    reply(call('p2', 'run_python', { code: 'import demo_pkg\nprint(demo_pkg.GREETING)' })),
    reply(call('i2', 'install', { editable: ['demo'] })),
    reply(call('i3', 'install', { editable: ['nowhere'] })),
    reply(say('Done.')),
  ]);
  const network = indexNetwork();
  const opened = await open(tempDirectory('install-editable'), config, scripted.provider, network.fetch, KEYS);
  try {
    opened.session.send('Install the checkout.', 'Next');
    await settled(opened, 120_000);
    const results = (n: number): string | undefined => toolResults(scripted.requests[n + 1]!.items)[n];
    // The checkout was not fetched with git_fetch, so no commit is known: the version is what hatch-vcs gives then.
    assert.equal(
      results(3),
      [
        'Ok: six 1.17.0: installed',
        pureLine('tinydep', '1.2', 'tinydep-1.2-py3-none-any.whl', TINYDEP),
        'demo-pkg 0+unknown: installed as editable from /workspace/demo, /workspace/demo/src on sys.path; wrote its version file /workspace/demo/src/demo_pkg/_version.py',
      ].join('\n'),
    );
    assert.equal(results(4), "Ok: stdout:\n0+unknown hello 0+unknown ['tinydep>=1', 'six ; extra == \"test\"'] /workspace/demo/src/demo_pkg/__init__.py\n");
    assert.equal(results(6), 'Ok: stdout:\nchanged\n', 'an edit to the checkout is what the next import sees');
    assert.equal(results(7), 'Ok: tinydep 1.2: already installed from the package index (tinydep-1.2-py3-none-any.whl, sha256 ' + sha256(TINYDEP) + ')\ndemo-pkg 0+unknown: already installed as editable from /workspace/demo, /workspace/demo/src on sys.path');
    assert.equal(results(8), 'Error: /workspace/nowhere has no pyproject.toml; an editable install reads the project\'s name, version and dependencies from it');
    assert.match(await readFile(opened, '/workspace/demo/src/demo_pkg/_version.py'), /^__version__ = version = '0\+unknown'$/m);
    assert.match(await readFile(opened, '/.agent/site-packages/.installed-wheels/demo_pkg-0+unknown-0editable-py3-none-any.whl'), /^source: editable \/workspace\/demo$/m);
  } finally {
    await opened.workspace.terminate();
  }
});

// Opt in with FWA_PYPI_LIVE=1, and run under `node --use-env-proxy` where the
// network is reached through a proxy. It reaches the real PyPI, so it fails
// when that cannot be reached; it is not skipped then.
test('S10, live: pytest-mock comes from the real PyPI, and pytest and what it needs from the lock file', { skip: process.env['FWA_PYPI_LIVE'] !== '1' }, async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('i1', 'install', { packages: ['pytest-mock'] })),
    reply(call('p1', 'run_python', { code: 'import pytest_mock, importlib.metadata as m\nprint(pytest_mock.MockerFixture.__name__, m.version("pytest"))' })),
    reply(say('Done.')),
  ]);
  const seen: string[] = [];
  // The lock file's wheels from the cache; the index and its files from the network.
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push(`${request.method} ${request.url}`);
    if (request.url.startsWith(BASE)) return new Response(readFileSync(join(CACHE, request.url.slice(BASE.length))), { status: 200 });
    return fetch(request);
  };
  const opened = await open(tempDirectory('install-live'), config, scripted.provider, network, KEYS);
  try {
    opened.session.send('Install pytest-mock.', 'Next');
    await settled(opened, 300_000);
    const installed = toolResults(scripted.requests[1]!.items)[0] ?? '';
    assert.match(installed, /^pytest 9\.0\.2: installed$/m, installed);
    assert.match(installed, /^pytest-mock \S+: installed from the package index \(pytest_mock-\S+-py3-none-any\.whl, sha256 [0-9a-f]{64}\)$/m, installed);
    assert.equal(toolResults(scripted.requests[2]!.items)[1], 'Ok: stdout:\nMockerFixture 9.0.2\n');
    assert.ok(seen.includes(`GET ${INDEX}pytest-mock/`), 'the real index was asked');
  } finally {
    await opened.workspace.terminate();
  }
});
