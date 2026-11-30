// The `install` tool end to end (S10, M2): the agent installs numpy and uses
// it. The wheel is the official one, served to the egress proxy from the local
// cache by a stand-in for the network; no test downloads anything.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { log, open, settled, tempDirectory, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);
const BASE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';
const WHEEL = 'numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl';
/** The proxy will not work while a secret its configuration binds cannot be read. */
const KEYS = { ANTHROPIC_API_KEY: 'sk-ant-test-0000' };
const CACHE = process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? '/opt/toolchains/pyodide-cache/v314.0.8';

function cached(name: string): Uint8Array {
  const file = join(CACHE, name);
  if (!existsSync(file)) throw new Error(`The wheel cache is missing ${name}. Fetch it with: bash scripts/fetch-test-wheels.sh`);
  return readFileSync(file);
}

/** A network that knows one wheel. Everything it is asked for is noted. */
function wheelNetwork(body: (wheel: Uint8Array) => Uint8Array = (wheel) => wheel): { readonly fetch: typeof fetch; readonly seen: string[] } {
  const seen: string[] = [];
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push(`${request.method} ${request.url}`);
    if (request.url !== `${BASE}${WHEEL}`) return new Response('not found', { status: 404 });
    return new Response(body(cached(WHEEL)), { status: 200, headers: { 'content-type': 'application/zip' } });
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
  const opened = await open(tempDirectory('install'), config, scripted.provider, network.fetch, KEYS);
  try {
    opened.session.send('Add up some numbers with numpy.', 'Next');
    await settled(opened, 120_000);

    assert.equal(toolResults(scripted.requests[1]!.items)[0], 'Ok: numpy 2.4.6: installed');
    assert.equal(toolResults(scripted.requests[2]!.items)[1], 'Ok: stdout:\n45 1.0\n');
    assert.equal(toolResults(scripted.requests[3]!.items)[2], 'Ok: numpy 2.4.6: already installed');
    assert.equal(toolResults(scripted.requests[4]!.items)[3], 'Error: no-such-package is not a package built for this interpreter');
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

test('configuration: the wheel address must be an https directory', async () => {
  for (const bad of ['http://cdn.example/full/', 'https://cdn.example/full', 'https://cdn.example/full/?x=1', 'ftp://x/']) {
    const settings = JSON.parse(config);
    settings.pythonWheels.baseUrl = bad;
    await assert.rejects(open(tempDirectory('install-config'), JSON.stringify(settings), scriptedProvider('anthropic', []).provider), /pythonWheels\.baseUrl must be an https/, bad);
  }
});
