// `fwa mcp serve` (29.3, I3) used by the client of the official MCP
// TypeScript SDK, `@modelcontextprotocol/client` 2.5.0, as another agent
// would use it. The hand-written client in `cli-mcp.test.ts` checks the
// bytes; this one checks that a client we did not write agrees with them, in
// each of its three ways of choosing a revision. The SDK is a test-only
// dependency, at an exact version, because it is the protocol's reference
// client; nothing outside the tests loads it. Run by Node only: it starts the
// Node entry point.
//
// The session has no model of its own to call: the client chooses every
// call, so no fake model is loaded, and the key is made up.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Client, ProtocolError, SdkError, UnsupportedProtocolVersionError } from '@modelcontextprotocol/client';
import type { CallToolResult, VersionNegotiationMode } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const EXAMPLE = resolve(root, 'examples/config.claude.json');
const ENV = { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: 'sk-ant-test-0000' };
const REVISIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];

/** Starts `fwa mcp serve` through the SDK's stdio transport and connects; the client is closed when the test ends. */
async function connect(t: TestContext, directory: string, mode: VersionNegotiationMode): Promise<Client> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', 'serve', '--config', EXAMPLE, '--dir', directory, '--role', 'implementer'], cwd: root, env: ENV, stderr: 'pipe' });
  const client = new Client({ name: 'sdk-client', version: '1' }, { versionNegotiation: { mode } });
  // Closed even when an assertion fails: the child's pipes would keep the test process alive.
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

function said(result: CallToolResult): { readonly text: string; readonly isError: boolean } {
  assert.equal(result.content.length, 1, JSON.stringify(result.content));
  const block = result.content[0];
  assert.ok(block?.type === 'text', JSON.stringify(block));
  return { text: block.text, isError: result.isError === true };
}

function log(directory: string): string {
  const ran = spawnSync(process.execPath, [CLI, 'log', '--config', EXAMPLE, '--dir', directory], { cwd: root, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout;
}

const MODES: readonly { readonly mode: VersionNegotiationMode; readonly revision: string; readonly era: string }[] = [
  { mode: { pin: '2026-07-28' }, revision: '2026-07-28', era: 'modern' },
  // The SDK's default: the 2025 handshake, as clients before 2026-07-28 open.
  { mode: 'legacy', revision: '2025-11-25', era: 'legacy' },
  // A probe in a short-lived second process started the same way, then the connection; both open the same session directory.
  { mode: 'auto', revision: '2026-07-28', era: 'modern' },
];

for (const { mode, revision, era } of MODES) {
  test(`29.3, I3: the MCP SDK client 2.5.0, choosing its revision by ${JSON.stringify(mode)}, connects to fwa mcp serve at ${revision}, lists the role's tools and calls them`, async (t) => {
    const directory = join(tempDirectory('mcp-sdk'), 'session');
    const client = await connect(t, directory, mode);
    assert.equal(client.getNegotiatedProtocolVersion(), revision);
    assert.equal(client.getProtocolEra(), era);
    assert.deepEqual(client.getServerVersion(), { name: 'fwa', version: '0.1.0' });
    assert.match(client.getInstructions() ?? '', /The tools of role "implementer" of an fwa session/);
    if (era === 'modern') assert.deepEqual(client.getDiscoverResult()?.supportedVersions, REVISIONS);
    else assert.deepEqual(await client.ping(), {});

    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes('write_file') && names.includes('read_file') && names.includes('shell'), names.join(', '));
    assert.ok(!names.includes('spawn') && !names.includes('web_fetch') && !names.includes('self_config'), names.join(', '));

    assert.deepEqual(said(await client.callTool({ name: 'write_file', arguments: { path: 'notes.txt', content: 'from the SDK' } })), { text: 'added /workspace/notes.txt', isError: false });
    assert.deepEqual(said(await client.callTool({ name: 'read_file', arguments: { path: 'notes.txt' } })), { text: 'from the SDK', isError: false });
    await client.close();
    assert.match(log(directory), /tool_result\t {2}ok: from the SDK/);
  });
}

test('29.3, I3: through the MCP SDK client, a refused call, a tool the role lacks, bad arguments and an unknown tool are tool errors that say why; a method the server lacks is a protocol error', async (t) => {
  const client = await connect(t, join(tempDirectory('mcp-sdk-errors'), 'session'), { pin: '2026-07-28' });
  assert.deepEqual(said(await client.callTool({ name: 'write_file', arguments: { path: '/etc/passwd', content: 'x' } })), { text: 'denied: no policy rule allows role "implementer" to write /etc/passwd', isError: true });
  assert.deepEqual(said(await client.callTool({ name: 'web_fetch', arguments: { url: 'https://example.com/' } })), { text: 'denied: no policy rule allows tool "web_fetch" for role "implementer"', isError: true });
  assert.deepEqual(said(await client.callTool({ name: 'write_file', arguments: { path: 3 } })), { text: 'invalid tool call "write_file": $.path: expected text, found number 3', isError: true });
  assert.deepEqual(said(await client.callTool({ name: 'nothing', arguments: {} })), { text: 'invalid tool call "nothing": there is no tool named "nothing"', isError: true });
  assert.deepEqual(said(await client.callTool({ name: 'read_file', arguments: { path: 'missing.txt' } })), { text: 'no such file or directory: /workspace/missing.txt', isError: true });
  await assert.rejects(client.request({ method: 'resources/list', params: {} }), (error: unknown) => error instanceof ProtocolError && error.code === -32601);
  // After all of them, the connection still serves.
  assert.deepEqual(said(await client.callTool({ name: 'write_file', arguments: { path: 'after.txt', content: 'x' } })), { text: 'added /workspace/after.txt', isError: false });
});

test('29.3, I3: the MCP SDK client pinned to a revision fwa mcp serve does not speak fails to connect, told the revisions it does', async (t) => {
  await assert.rejects(connect(t, join(tempDirectory('mcp-sdk-pin'), 'session'), { pin: '2030-01-01' }), (error: unknown) => {
    assert.ok(error instanceof UnsupportedProtocolVersionError, String(error));
    assert.equal(error.code, -32022);
    assert.deepEqual(error.data, { supported: REVISIONS, requested: '2030-01-01' });
    return true;
  });
});

test('29.3, I3: a call the MCP SDK client gives up on, by its signal or by its timeout, is cancelled at fwa mcp serve, which goes on serving', async (t) => {
  const directory = join(tempDirectory('mcp-sdk-cancel'), 'session');
  const client = await connect(t, directory, { pin: '2026-07-28' });
  const forever = { name: 'run_code', arguments: { code: 'for (;;) {}' } };

  const abandoned = new AbortController();
  setTimeout(() => abandoned.abort(new Error('the caller gave up')), 1_000);
  await assert.rejects(client.callTool(forever, { signal: abandoned.signal }), (error: unknown) => error instanceof SdkError && /the caller gave up/.test(error.message));
  assert.deepEqual(said(await client.callTool({ name: 'write_file', arguments: { path: 'one.txt', content: 'after the signal' } })), { text: 'added /workspace/one.txt', isError: false });

  await assert.rejects(client.callTool(forever, { timeout: 1_000 }), (error: unknown) => error instanceof SdkError && error.message === 'Request timed out');
  assert.deepEqual(said(await client.callTool({ name: 'read_file', arguments: { path: 'one.txt' } })), { text: 'after the signal', isError: false });
  await client.close();

  // Each cancellation stopped the turn its call ran in, as a user's stop does. The first comes while the turn's
  // snapshot is still being taken: that must not leave the session on the sealed layer, refusing every later write.
  const written = log(directory);
  assert.equal(written.match(/stopped: UserStopped/g)?.length, 2, written);
});
