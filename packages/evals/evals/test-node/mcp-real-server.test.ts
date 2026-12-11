// The agent's MCP client against a real, published MCP server, in a session
// driven by the scripted model (A5, M6). The server is the official reference
// server, `@modelcontextprotocol/server-everything`, run as its launcher runs
// it (`mcp-server-everything streamableHttp`) on a loopback port, in two
// releases, each a test-only dependency of this package for that reason:
//
// - 2.4.1, which serves revision 2026-07-28 (stateless, `server/discover`)
//   and the 2025 revisions from one endpoint;
// - 2026.1.26 (as `mcp-server-everything-2025`), the last release before
//   2026-07-28, which speaks the 2025 revisions only, with `initialize` and
//   a session.
//
// Everything on the agent's side is real: the session, the tool search, the
// egress proxy's rules and credential binding, the client. The one stand-in
// is the network between the proxy and the server: the configuration names
// `https://mcp.example.com/mcp`, as a configuration must name an HTTPS URL,
// and the proxy's transport sends each request to the server's loopback
// address instead, by plain HTTP. Run by Node only.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ModelRequest } from '@fwa/core';
import { ALL_TOOLS, DEFAULT_EXAMPLE, EXTENSION_TOOLS, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { log, open, settled, tempDirectory, toolResults } from '../test/support.ts';

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..');
const MODERN_SERVER = join(PACKAGE, 'node_modules/@modelcontextprotocol/server-everything/dist/index.js');
const LEGACY_SERVER = join(PACKAGE, 'node_modules/mcp-server-everything-2025/dist/index.js');

const MCP_ORIGIN = 'https://mcp.example.com';
const TOKEN = 'evr_0d6c1f9a2b7e4c3d8a5f';
// Every secret the configuration binds must be readable, or the proxy refuses to send anything.
const ENVIRONMENT = { ANTHROPIC_API_KEY: 'sk-ant-test-4f9c2e7a1b8d', EVERYTHING_TOKEN: TOKEN };
const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };

const REMOTE_TOOLS = [
  { name: 'everything_echo', remote: 'echo', access: 'ReadOnly' },
  { name: 'everything_sum', remote: 'get-sum', access: 'ReadOnly' },
  { name: 'everything_weather', remote: 'get-structured-content', access: 'ReadOnly' },
  { name: 'everything_image', remote: 'get-tiny-image', access: 'ReadOnly' },
];
/** Only 2.4.1 has it: an argument mirrored into a header, as revision 2026-07-28 lets a tool ask. */
const REGION_TOOL = { name: 'everything_region', remote: 'get-header-params', access: 'ReadOnly' };

function everythingConfig(tools: readonly { readonly name: string; readonly remote: string; readonly access: string }[]): string {
  const config = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, tools: [...ALL_TOOLS, ...EXTENSION_TOOLS, ...tools.map((tool) => tool.name)] }));
  config.sources.push({ source: 'everything', style: 'Direct' });
  config.extensions.mcp.servers = [{ name: 'everything', url: `${MCP_ORIGIN}/mcp`, source: 'everything', listAs: 'lead', tools: tools.map((tool) => ({ ...tool })) }];
  config.egress.rules.push({ id: 'everything', roles: ['lead'], host: 'mcp.example.com', methods: ['POST'], pathPrefix: '/mcp' });
  config.egress.bindings.push({ secret: 'everything-token', hosts: ['mcp.example.com'], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' }, roles: ['lead'] });
  config.secrets.names.push({ id: 'everything-token', variable: 'EVERYTHING_TOKEN' });
  return JSON.stringify(config);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

interface Running {
  readonly origin: string;
  readonly stop: () => Promise<void>;
}

/**
 * Starts a release of the server as its launcher does, on a free loopback
 * port, and waits for the line saying it listens. Its environment holds
 * nothing but what it needs: the server has a tool that returns it.
 */
async function startServer(t: TestContext, entry: string, extra: { readonly [name: string]: string } = {}): Promise<Running> {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, [entry, 'streamableHttp'], { env: { PATH: process.env['PATH'] ?? '', PORT: String(port), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  };
  t.after(stop);
  const deadline = Date.now() + 30_000;
  while (!/listening on/i.test(output)) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`the server did not start: ${output}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { origin: `http://127.0.0.1:${port}`, stop };
}

interface Sent {
  readonly method: string;
  readonly headers: Headers;
  readonly body: string;
}

/** The proxy's transport: each request for the configured origin goes to the server's loopback address. Anything else is a fault of the test. */
function network(server: () => string, sent: Sent[]): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== MCP_ORIGIN) throw new Error(`this test reaches only ${MCP_ORIGIN}, not ${url.origin}`);
    const body = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : '';
    sent.push({ method: init?.method ?? 'GET', headers: new Headers(init?.headers), body });
    return fetch(`${server()}${url.pathname}${url.search}`, init);
  };
}

const rpcMethod = (request: Sent): string => (JSON.parse(request.body) as { method?: string }).method ?? '';
const toolNames = (request: ModelRequest): string[] => request.tools.map((tool) => tool.name);

test('A5, M6: against the reference server 2.4.1 the agent speaks 2026-07-28: it finds the tools by search and calls them directly and from code through the egress proxy, with no handshake', async (t) => {
  const server = await startServer(t, MODERN_SERVER);
  const sent: Sent[] = [];
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'tool_search', { query: 'everything' })),
    reply(
      call('c2', 'everything_echo', { message: 'hello from the agent' }),
      call('c3', 'run_code', { code: 'const sum = await tools.everything_sum({ a: 2, b: 40 });\nreturn sum;' }),
      call('c4', 'everything_weather', { location: 'Chicago' }),
      call('c5', 'everything_region', { region: 'São Paulo' }),
      call('c6', 'everything_image', {}),
      call('c7', 'everything_weather', { location: 'Atlantis' }),
    ),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('mcp-everything'), everythingConfig([...REMOTE_TOOLS, REGION_TOOL]), scripted.provider, network(() => server.origin, sent), ENVIRONMENT);
  try {
    // The list was fetched when the session was created: the probe found a 2026-07-28 server, so no handshake followed.
    assert.deepEqual(sent.map(rpcMethod), ['server/discover', 'tools/list']);
    const listing = sent.length;
    opened.session.send('Use the everything server.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);

    const [first, second, third] = scripted.requests;
    assert.ok(first !== undefined && second !== undefined && third !== undefined);
    assert.equal(toolNames(first).some((name) => name.startsWith('everything_')), false, 'deferred until searched for');
    assert.deepEqual(toolNames(second).filter((name) => name.startsWith('everything_')).sort(), ['everything_echo', 'everything_image', 'everything_region', 'everything_sum', 'everything_weather']);
    const definition = second.tools.find((tool) => tool.name === 'everything_echo');
    assert.equal(definition?.description, 'Tool "echo" of the MCP server "everything". The server describes it as: Echoes back the input string');

    const results = toolResults(third.items);
    assert.equal(results[1], 'Ok: Echo: hello from the agent');
    assert.equal(results[2], 'Ok: returned: "The sum of 2 and 40 is 42."');
    // A declared output schema: the structured result is checked against it and is what the agent gets.
    assert.match(results[3] ?? '', /^Ok: \{"temperature":-?\d+(\.\d+)?,"conditions":"[^"]+","humidity":\d+(\.\d+)?\}$/);
    // The server says back the header it was sent: the argument, encoded because it is not plain ASCII, as the protocol asks.
    const region = JSON.parse((results[4] ?? '').replace(/^Ok: /, '')) as { region: string; regionHeader: string | null };
    assert.equal(region.region, 'São Paulo');
    assert.equal(region.regionHeader, `=?base64?${Buffer.from('São Paulo').toString('base64')}?=`);
    // An image is named, not carried.
    assert.match(results[5] ?? '', /\[content of type "image" is not shown\]/);
    // Arguments outside the server's schema are refused before anything is sent.
    assert.match(results[6] ?? '', /^Error: invalid tool call "everything_weather": \$\.location/);

    // Every request went out through the proxy: the stateless revision on each, the credential attached by the proxy alone.
    for (const request of sent) {
      assert.equal(request.headers.get('mcp-protocol-version'), '2026-07-28', rpcMethod(request));
      assert.equal(request.headers.get('mcp-session-id'), null);
      assert.equal(request.headers.get('authorization'), `Bearer ${TOKEN}`);
    }
    // The calls' connection is the process's own: it probed once more, and sent each call with its name in a header.
    assert.deepEqual(sent.slice(listing).map(rpcMethod), ['server/discover', 'tools/call', 'tools/call', 'tools/call', 'tools/call', 'tools/call']);
    const calls = sent.filter((request) => rpcMethod(request) === 'tools/call');
    assert.deepEqual(calls.map((request) => request.headers.get('mcp-name')), ['echo', 'get-sum', 'get-structured-content', 'get-header-params', 'get-tiny-image']);
    // Each request made for a tool call is an event of the session's log, naming the rule that let it out.
    const records = log(opened).filter((event) => event.kind === 'egress_request');
    assert.equal(records.length, sent.length - listing);
    for (const event of records) assert.ok(event.kind === 'egress_request' && event.record.rule.kind === 'Matched' && event.record.rule.id === 'everything');
  } finally {
    await opened.workspace.terminate();
  }
});

test('A5, M6: the reference server 2026.1.26 predates 2026-07-28: the probe is refused, the agent sets up a 2025 session with initialize and carries it on every call', async (t) => {
  const server = await startServer(t, LEGACY_SERVER);
  const sent: Sent[] = [];
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'tool_search', { query: 'everything' })),
    reply(call('c2', 'everything_echo', { message: 'hello' }), call('c3', 'run_code', { code: 'return await tools.everything_sum({ a: 1, b: 2 });' }), call('c4', 'everything_weather', { location: 'New York' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('mcp-everything-2025'), everythingConfig(REMOTE_TOOLS), scripted.provider, network(() => server.origin, sent), ENVIRONMENT);
  try {
    assert.deepEqual(sent.map(rpcMethod), ['server/discover', 'initialize', 'notifications/initialized', 'tools/list']);
    opened.session.send('Use the everything server.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const results = toolResults(scripted.requests[2]?.items ?? []);
    assert.equal(results[1], 'Ok: Echo: hello');
    assert.equal(results[2], 'Ok: returned: "The sum of 1 and 2 is 3."');
    assert.match(results[3] ?? '', /^Ok: \{"temperature":/);

    // The calls are the process's own connection, set up the same way; the session the server gave out is on every request after initialize.
    const calling = sent.slice(4);
    assert.deepEqual(calling.map(rpcMethod), ['server/discover', 'initialize', 'notifications/initialized', 'tools/call', 'tools/call', 'tools/call']);
    for (const phase of [sent.slice(0, 4), calling]) {
      const [, initialize, ...after] = phase;
      assert.equal(initialize?.headers.get('mcp-session-id'), null);
      const session = after[0]?.headers.get('mcp-session-id');
      assert.ok(typeof session === 'string' && session !== '', 'the server gave out a session');
      for (const request of after) {
        assert.equal(request.headers.get('mcp-session-id'), session, rpcMethod(request));
        assert.equal(request.headers.get('mcp-protocol-version'), '2025-11-25');
        assert.equal(request.headers.get('mcp-method'), null, 'a 2025 request repeats nothing of its body in headers');
      }
    }
  } finally {
    await opened.workspace.terminate();
  }
});

test('A5: a restarted 2026.1.26 server answers a forgotten session with 400, not the 404 the protocol asks for: the call fails naming the status, and no new session is set up', async (t) => {
  let server = await startServer(t, LEGACY_SERVER);
  const sent: Sent[] = [];
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'tool_search', { query: 'everything echo' })),
    reply(call('c2', 'everything_echo', { message: 'first' })),
    reply(say('Done.')),
    reply(call('c3', 'everything_echo', { message: 'second' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('mcp-everything-restart'), everythingConfig(REMOTE_TOOLS), scripted.provider, network(() => server.origin, sent), ENVIRONMENT);
  try {
    opened.session.send('Echo once.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    assert.equal(toolResults(scripted.requests[2]?.items ?? [])[1], 'Ok: Echo: first');
    await server.stop();
    server = await startServer(t, LEGACY_SERVER);
    const before = sent.length;
    opened.session.send('Echo again.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    assert.equal(toolResults(scripted.requests[4]?.items ?? []).at(-1), 'Error: MCP server "everything": the server answered with HTTP status 400');
    // The protocol's signal that a session is gone is 404; this server's 400 is taken as the failure it says it is.
    assert.deepEqual(sent.slice(before).map(rpcMethod), ['tools/call']);
  } finally {
    await opened.workspace.terminate();
  }
});
