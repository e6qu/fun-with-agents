// A session's realm is started before the rest of the session is made, so
// that the two overlap (3.8). Run by Node only, which is why it is not in
// `test/`: what it watches is Node's list of the process's child processes.

import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { ALL_TOOLS, DEFAULT_EXAMPLE, EXTENSION_TOOLS, exampleConfig, scriptedProvider } from '../../../evals/evals/src/index.ts';
import { open, tempDirectory } from '../../../evals/evals/test/support.ts';
import { DEFAULT_MCP, ISSUE_TOOLS, fakeMcp } from '../../../agent/ext/test/fake-mcp.ts';

const MCP_URL = 'https://mcp.example.com/mcp';
const ENVIRONMENT = { ANTHROPIC_API_KEY: 'sk-ant-test-4f9c2e7a1b8d', TRACKER_TOKEN: 'trk_test' };

/** The shipped example with one MCP server, whose tool list is fetched when the session is opened (A5). */
function trackerConfig(): string {
  const tools = [{ name: 'issue_get', remote: 'issues.get', access: 'ReadOnly' }];
  const config = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, tools: [...ALL_TOOLS, ...EXTENSION_TOOLS, ...tools.map((tool) => tool.name)] }));
  config.sources.push({ source: 'tracker', style: 'Direct' });
  config.extensions.mcp.servers = [{ name: 'tracker', url: MCP_URL, source: 'tracker', listAs: 'lead', tools }];
  config.egress.rules.push({ id: 'tracker', roles: ['lead'], host: 'mcp.example.com', methods: ['POST'], pathPrefix: '/mcp' });
  config.egress.bindings.push({ secret: 'tracker-token', hosts: ['mcp.example.com'], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' }, roles: ['lead'] });
  config.secrets.names.push({ id: 'tracker-token', variable: 'TRACKER_TOKEN' });
  return JSON.stringify(config);
}

/** How many child processes this process holds. */
function children(): number {
  return process.getActiveResourcesInfo().filter((resource) => resource === 'ProcessWrap').length;
}

test('3.8, K1: a session whose opening fails after its realm was started leaves no realm running', async () => {
  const server = fakeMcp({ ...DEFAULT_MCP, url: MCP_URL, tools: ISSUE_TOOLS });
  server.down = true;
  const before = children();
  // The tool list is fetched after the realm has been started, and the server cannot be reached.
  await assert.rejects(open(tempDirectory('open-failure'), trackerConfig(), scriptedProvider('anthropic', []).provider, server.fetch, ENVIRONMENT), /^Error: MCP server "tracker": its tool list could not be fetched/);
  // The realm is ended once it has started, which the failed opening does not wait for.
  const deadline = Date.now() + 20_000;
  while (children() > before && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(children(), before, 'the realm started for the session is still running');
});

test('a provider mismatch at session construction releases the sandbox slot', async () => {
  const environment = { ...ENVIRONMENT, FWA_SANDBOX_LIMIT: '1' };
  const config = exampleConfig(DEFAULT_EXAMPLE);
  const mismatch = { ...scriptedProvider('anthropic', []).provider, name: 'openai' as const };
  await assert.rejects(open(tempDirectory('missing-provider'), config, mismatch, undefined, environment), /no adapter/);
  const opened = await open(tempDirectory('after-refusal'), config, scriptedProvider('anthropic', []).provider, undefined, environment);
  await opened.workspace.terminate();
});
