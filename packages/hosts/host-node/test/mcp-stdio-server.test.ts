// The server half of MCP that `fwa mcp serve` speaks (29.3, I3), line by
// line: what it answers in each era, what it refuses and with which code, and
// that a cancelled call gets no answer. The tools behind it are a stand-in
// here; `test-node/cli-mcp.test.ts` runs it in front of a real session.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpStdioServer } from '../src/mcp/mcp-stdio-server.ts';
import type { ServedResult, ServedTools } from '../src/mcp/mcp-stdio-server.ts';

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

type Bag = { readonly [key: string]: unknown };

interface Harness {
  readonly server: McpStdioServer;
  /** Every message written, parsed. */
  readonly written: Bag[];
  readonly send: (message: Bag) => void;
  /** Calls the stand-in holds open, by request key, with what finishes each. */
  readonly open: Map<string, (result: ServedResult) => void>;
  readonly cancelled: string[];
}

function harness(): Harness {
  const written: Bag[] = [];
  const open = new Map<string, (result: ServedResult) => void>();
  const cancelled: string[] = [];
  const tools: ServedTools = {
    list: () => [{ name: 'echo', description: 'Says its text back.', inputSchema: '{"type":"object","properties":{"text":{"type":"string"}}}' }],
    call: (name, argumentsJson, key) => new Promise((done) => open.set(key, (result) => done(result))),
    cancel: (key) => {
      cancelled.push(key);
      open.get(key)?.({ text: 'stopped', isError: true });
    },
  };
  const server = new McpStdioServer(tools, { name: 'fwa', version: '0' }, 'test tools', (line) => {
    assert.ok(line.endsWith('\n') && !line.slice(0, -1).includes('\n'), 'one message per line');
    written.push(JSON.parse(line) as Bag);
  });
  return { server, written, open, cancelled, send: (message) => server.receive(JSON.stringify({ jsonrpc: '2.0', ...message })) };
}

function last(h: Harness): Bag {
  const message = h.written.at(-1);
  assert.ok(message !== undefined);
  return message;
}

function errorCode(message: Bag): unknown {
  const error = message['error'];
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

test('29.3, I3: a request of revision 2026-07-28 is served without a handshake, and says it is complete and who answered', () => {
  const h = harness();
  h.send({ id: 1, method: 'server/discover', params: { _meta: META } });
  assert.deepEqual(last(h), {
    jsonrpc: '2.0',
    id: 1,
    result: {
      resultType: 'complete',
      supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'],
      capabilities: { tools: {} },
      instructions: 'test tools',
      ttlMs: 0,
      cacheScope: 'private',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fwa', version: '0' } },
    },
  });
  h.send({ id: 2, method: 'tools/list', params: { _meta: META } });
  const result = last(h)['result'];
  assert.ok(typeof result === 'object' && result !== null);
  assert.deepEqual(Object.keys(result).sort(), ['_meta', 'cacheScope', 'resultType', 'tools', 'ttlMs']);
  // The newest revision has no ping.
  h.send({ id: 3, method: 'ping', params: { _meta: META } });
  assert.equal(errorCode(last(h)), -32601);
});

test('29.3: what the newest revision requires is refused with its own codes', () => {
  const h = harness();
  h.send({ id: 1, method: 'tools/list', params: { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2027-01-01' } } });
  assert.deepEqual(last(h)['error'], { code: -32022, message: 'Unsupported protocol version', data: { supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'], requested: '2027-01-01' } });
  h.send({ id: 2, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } });
  assert.equal(errorCode(last(h)), -32602, 'client capabilities are required');
  h.send({ id: 3, method: 'tools/list', params: {} });
  assert.equal(errorCode(last(h)), -32602, 'no revision and no handshake');
  h.send({ id: 4, method: 'tools/list', params: { _meta: META, cursor: 'x' } });
  assert.equal(errorCode(last(h)), -32602, 'no cursor was given out');
  h.server.receive('{not json');
  assert.deepEqual(last(h), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: a line is not JSON' } });
  h.server.receive('[1,2]');
  assert.equal(errorCode(last(h)), -32600);
  h.send({ id: 5, method: 'tools/call', params: { _meta: META, name: 'echo', arguments: [1] } });
  assert.equal(errorCode(last(h)), -32602);
});

test('29.3: initialize selects the older handshake, agreeing the client\'s revision when it is one this server speaks', () => {
  const h = harness();
  h.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } });
  assert.deepEqual(last(h)['result'], { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'fwa', version: '0' }, instructions: 'test tools' });
  h.send({ method: 'notifications/initialized' });
  assert.equal(h.written.length, 1, 'a notification is not answered');
  h.send({ id: 2, method: 'ping' });
  assert.deepEqual(last(h)['result'], {});
  h.send({ id: 3, method: 'tools/list' });
  assert.deepEqual(last(h)['result'], { tools: [{ name: 'echo', description: 'Says its text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] });

  const other = harness();
  other.send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
  const agreed = last(other)['result'];
  assert.ok(typeof agreed === 'object' && agreed !== null && 'protocolVersion' in agreed);
  assert.equal(agreed.protocolVersion, '2025-11-25', 'a revision it does not speak gets the newest of the older ones');
});

test('29.3: a call is answered when it ends; a cancelled one is stopped and not answered; an id still running is refused', async () => {
  const h = harness();
  h.send({ id: 'a', method: 'tools/call', params: { _meta: META, name: 'echo', arguments: { text: 'hi' } } });
  h.send({ id: 'a', method: 'tools/call', params: { _meta: META, name: 'echo', arguments: {} } });
  assert.equal(errorCode(last(h)), -32600);
  h.open.get('"a"')?.({ text: 'hi', isError: false });
  await h.server.settled();
  assert.deepEqual(last(h)['result'], { resultType: 'complete', content: [{ type: 'text', text: 'hi' }], isError: false, _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fwa', version: '0' } } });

  const before = h.written.length;
  h.send({ id: 7, method: 'tools/call', params: { _meta: META, name: 'echo', arguments: {} } });
  h.send({ method: 'notifications/cancelled', params: { requestId: 7 } });
  await h.server.settled();
  assert.deepEqual(h.cancelled, ['7']);
  assert.equal(h.written.length, before, 'no answer to a cancelled request');
  // A cancellation for a request that is not running changes nothing.
  h.send({ method: 'notifications/cancelled', params: { requestId: 99 } });
  assert.deepEqual(h.cancelled, ['7']);
});
