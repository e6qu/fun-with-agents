// The `install` tool end to end (S10, M2): the agent installs numpy and uses
// it. The wheel is the official one, served to the egress proxy from the local
// cache by a stand-in for the network; no test downloads anything.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspacePath } from '@fwa/core';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
// The release the python package pins: a test that names another would look in the wrong cache.
import { PYODIDE_PINS } from '../../../sandbox/python/src/runtime/pins.ts';
import { log, mainState, open, readFile, settled, tempDirectory, toolResults } from './support.ts';
import type { Opened } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);
const BASE = PYODIDE_PINS.wheelBaseUrl;
const WHEEL = 'numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl';
/** The proxy will not work while a secret its configuration binds cannot be read. */
const KEYS = { ANTHROPIC_API_KEY: 'sk-ant-test-0000' };
const CACHE = process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? `/opt/toolchains/pyodide-cache/v${PYODIDE_PINS.version}`;

function cached(name: string): Uint8Array {
  const file = join(CACHE, name);
  if (!existsSync(file)) throw new Error(`The wheel cache is missing ${name}. Fetch it with: bash scripts/fetch-test-wheels.sh`);
  return readFileSync(file);
}

/** A network that knows the wheels named. Everything it is asked for is noted. */
function wheelNetwork(body: (wheel: Uint8Array) => Uint8Array = (wheel) => wheel, wheels: readonly string[] = [WHEEL]): { readonly fetch: typeof fetch; readonly seen: string[] } {
  const seen: string[] = [];
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push(`${request.method} ${request.url}`);
    const name = wheels.find((wheel) => request.url === `${BASE}${wheel}`);
    if (name === undefined) return new Response('not found', { status: 404 });
    return new Response(body(cached(name)), { status: 200, headers: { 'content-type': 'application/zip' } });
  };
  return { fetch: network, seen };
}

test('the example configuration names the release of the interpreter this build pins', () => {
  assert.equal(JSON.parse(config).pythonWheels.baseUrl, BASE);
});

test('S10, M2: the agent installs numpy through the egress proxy and uses it from Python', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('i1', 'install', { packages: ['numpy'] })),
    reply(call('p1', 'run_python', { code: 'import numpy\nprint(numpy.arange(10).sum(), numpy.linalg.det(numpy.eye(3)))' })),
    reply(call('i2', 'install', { packages: ['NumPy'] })),
    reply(call('i3', 'install', { packages: ['no-such-package'] })),
    reply(say('Done.')),
  ]);
  const network = wheelNetwork();
  // With no package index, only the interpreter's own package list can be installed from.
  const settings = JSON.parse(config);
  settings.pythonWheels.index = { kind: 'None' };
  const opened = await open(tempDirectory('install'), JSON.stringify(settings), scripted.provider, network.fetch, KEYS);
  try {
    opened.session.send('Add up some numbers with numpy.', 'Next');
    await settled(opened, 120_000);

    assert.equal(toolResults(scripted.requests[1]!.items)[0], 'Ok: numpy 2.4.6: installed');
    assert.equal(toolResults(scripted.requests[2]!.items)[1], 'Ok: stdout:\n45 1.0\n');
    assert.equal(toolResults(scripted.requests[3]!.items)[2], 'Ok: numpy 2.4.6: already installed');
    assert.equal(
      toolResults(scripted.requests[4]!.items)[3],
      "Error: index_not_configured: no-such-package is not in this interpreter's package list, and no package index is configured (pythonWheels.index is None), so nothing else can be installed",
    );
    assert.deepEqual(network.seen, [`GET ${BASE}${WHEEL}`], 'one download: a wheel that is installed is not fetched again');

    // The download is an egress request like any other: recorded with the tool call that made it (E8).
    const records = log(opened).flatMap((event) => (event.kind === 'egress_request' ? [event.record] : []));
    assert.equal(records.length, 1);
    assert.equal(records[0]!.caller.kind, 'Tool');
    assert.deepEqual(records[0]!.rule, { kind: 'Matched', id: 'python-wheels' });
    assert.equal(records[0]!.host, 'cdn.jsdelivr.net');
  } finally {
    await opened.workspace.terminate();
  }
});

/** The size of a file in the main agent's layer. */
async function stat(opened: Opened, path: string): Promise<number> {
  const parsed = WorkspacePath.parse(path);
  if (!parsed.ok) throw new Error(`not a path: ${path}`);
  const reply = await opened.workspace.fs({ kind: 'Stat', layer: mainState(opened).layer, path: parsed.value });
  if (reply.kind !== 'Statted') throw new Error(`could not stat ${path}: ${reply.kind}`);
  return reply.info.size;
}

const SCIPY = 'scipy-1.18.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl';
const OPENBLAS = 'libopenblas-0.3.31.zip';

test('S10, M2: the agent installs scipy, whose compiled modules load the OpenBLAS its wheel carries, and solves a linear system', async () => {
  const program = [
    'import numpy as np, scipy.linalg',
    'a = np.array([[3.0, 1.0], [1.0, 2.0]])',
    'print([round(v, 9) for v in scipy.linalg.solve(a, np.array([9.0, 8.0])).tolist()])',
    'print(np.allclose(scipy.linalg.inv(a) @ a, np.eye(2)), round(float(scipy.linalg.det(a)), 9))',
  ].join('\n');
  const scripted = scriptedProvider('anthropic', [
    reply(call('i1', 'install', { packages: ['scipy'] })),
    reply(call('p1', 'run_python', { code: program })),
    reply(say('Done.')),
  ]);
  const network = wheelNetwork(undefined, [WHEEL, SCIPY]);
  const opened = await open(tempDirectory('install-scipy'), config, scripted.provider, network.fetch, KEYS);
  try {
    opened.session.send('Solve a linear system with scipy.', 'Next');
    await settled(opened, 240_000);
    assert.equal(toolResults(scripted.requests[1]!.items)[0], 'Ok: numpy 2.4.6: installed\nscipy 1.18.0: installed');
    assert.equal(toolResults(scripted.requests[2]!.items)[1], 'Ok: stdout:\n[2.0, 3.0]\nTrue 5.0\n');
    // scipy's wheel is fetched first, as what it needs is read from its metadata; numpy is unpacked first.
    assert.deepEqual(network.seen, [`GET ${BASE}${SCIPY}`, `GET ${BASE}${WHEEL}`]);
  } finally {
    await opened.workspace.terminate();
  }
});

test('S10: a wheel the lock file marks as a shared library is installed where the linker finds it by name, and used through ctypes', async () => {
  const program = [
    'import ctypes',
    'lib = ctypes.CDLL("libopenblas.so")',
    'lib.cblas_ddot.restype = ctypes.c_double',
    'x = (ctypes.c_double * 3)(1, 2, 3)',
    'print(lib.cblas_ddot(3, x, 1, x, 1))',
  ].join('\n');
  const scripted = scriptedProvider('anthropic', [
    reply(call('p0', 'run_python', { code: program })),
    reply(call('i1', 'install', { packages: ['libopenblas'] })),
    reply(call('p1', 'run_python', { code: program })),
    reply(call('i2', 'install', { packages: ['libopenblas'] })),
    reply(say('Done.')),
  ]);
  const network = wheelNetwork(undefined, [OPENBLAS]);
  const opened = await open(tempDirectory('install-library'), config, scripted.provider, network.fetch, KEYS);
  try {
    opened.session.send('Call OpenBLAS.', 'Next');
    await settled(opened, 120_000);
    assert.match(toolResults(scripted.requests[1]!.items)[0]!, /OSError: could not load dynamic lib: libopenblas\.so/, 'not there before it is installed');
    assert.equal(toolResults(scripted.requests[2]!.items)[1], 'Ok: libopenblas 0.3.31: installed');
    assert.equal(toolResults(scripted.requests[3]!.items)[2], 'Ok: stdout:\n14.0\n');
    assert.equal(toolResults(scripted.requests[4]!.items)[3], 'Ok: libopenblas 0.3.31: already installed');
    assert.deepEqual(network.seen, [`GET ${BASE}${OPENBLAS}`]);
    // In the layer's site-packages, under its own directory, with the same record as any wheel: what it is, and where it came from.
    assert.equal(
      await readFile(opened, `/.agent/site-packages/.installed-wheels/${OPENBLAS}`),
      `name: libopenblas\nversion: 0.3.31\nsha256: 5749b13537da6f03343c34269eb3e922349910883bf90895df0533ab95de9d96\nsource: lock ${BASE}${OPENBLAS}\n`,
    );
    assert.ok((await stat(opened, '/.agent/site-packages/.shared-libraries/libopenblas.so')) > 6_000_000);
  } finally {
    await opened.workspace.terminate();
  }
});

test('S10: a wheel whose bytes are not the ones the lock file names is refused, and nothing of it is installed', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('i1', 'install', { packages: ['numpy'] })),
    reply(call('p1', 'run_python', { code: 'import numpy' })),
    reply(say('Done.')),
  ]);
  const tampered = wheelNetwork((wheel) => {
    const copy = new Uint8Array(wheel);
    copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 0xff;
    return copy;
  });
  const opened = await open(tempDirectory('install-bad'), config, scripted.provider, tampered.fetch, KEYS);
  try {
    opened.session.send('Install numpy.', 'Next');
    await settled(opened, 120_000);
    assert.match(toolResults(scripted.requests[1]!.items)[0]!, /^Error: numpy: the downloaded wheel's hash is [0-9a-f]{64}, and the lock file says a292c1f5d7d8a2208cd5e94fc467604c131cabcd2fc14fed6eefde121e7fabdf$/);
    assert.match(toolResults(scripted.requests[2]!.items)[1]!, /ModuleNotFoundError/);
  } finally {
    await opened.workspace.terminate();
  }
});

test('E3: a role the egress rules do not let reach the wheels cannot install, and is told why', async () => {
  const settings = JSON.parse(config);
  settings.egress.rules = settings.egress.rules.filter((rule: { id: string }) => rule.id !== 'python-wheels');
  const scripted = scriptedProvider('anthropic', [reply(call('i1', 'install', { packages: ['numpy'] })), reply(say('Done.'))]);
  const network = wheelNetwork();
  const opened = await open(tempDirectory('install-denied'), JSON.stringify(settings), scripted.provider, network.fetch, KEYS);
  try {
    opened.session.send('Install numpy.', 'Next');
    await settled(opened);
    assert.match(toolResults(scripted.requests[1]!.items)[0]!, /^Error: numpy: egress denied: no rule allows role lead to send GET to cdn\.jsdelivr\.net\/pyodide\//);
    assert.deepEqual(network.seen, [], 'nothing left the machine');
    const denied = log(opened).flatMap((event) => (event.kind === 'egress_request' ? [event.record] : []));
    assert.equal(denied.length, 1, 'the refused request is recorded too');
    assert.equal(denied[0]!.disposition.kind, 'Denied');
  } finally {
    await opened.workspace.terminate();
  }
});

test('configuration: the wheel address and the package index\'s addresses must be https directories', async () => {
  for (const bad of ['http://cdn.example/full/', 'https://cdn.example/full', 'https://cdn.example/full/?x=1', 'ftp://x/']) {
    const settings = JSON.parse(config);
    settings.pythonWheels.baseUrl = bad;
    await assert.rejects(open(tempDirectory('install-config'), JSON.stringify(settings), scriptedProvider('anthropic', []).provider), /pythonWheels\.baseUrl must be an https/, bad);
    for (const field of ['url', 'filesUrl']) {
      const indexed = JSON.parse(config);
      indexed.pythonWheels.index[field] = bad;
      await assert.rejects(open(tempDirectory('install-config'), JSON.stringify(indexed), scriptedProvider('anthropic', []).provider), new RegExp(`pythonWheels\\.index\\.${field} must be an https`), bad);
    }
  }
  // The index is a setting like any other: a configuration that leaves it out is refused, not given one.
  const missing = JSON.parse(config);
  delete missing.pythonWheels.index;
  await assert.rejects(open(tempDirectory('install-config'), JSON.stringify(missing), scriptedProvider('anthropic', []).provider), /pythonWheels\.index/);
});
