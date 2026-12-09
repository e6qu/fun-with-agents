// The deployment's egress hooks judge every request an agent's work sends
// (26.3, H5; finding M7 of docs/SECURITY-REVIEW.md), not only `web_fetch`:
// git, MCP tools, package installation and model calls pass them too, each
// verdict is in the log before the request goes on, and a kill neither loses
// a verdict nor asks a hook twice. Real components, a scripted or SDK model,
// and in-process stand-ins for the network.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { AgentEvent } from '@fwa/core';
import { agentProcess } from '@fwa/host-node/testing';
import { anthropicProvider } from '@fwa/provider-anthropic';
import { ALL_TOOLS, DEFAULT_EXAMPLE, EXTENSION_TOOLS, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { git, gitText, remote, repository } from '../../../agent/tools/test/support/git-remote.ts';
import { DEFAULT_MCP, ISSUE_TOOLS, fakeMcp } from '../../../agent/ext/test/fake-mcp.ts';
import { log, open, settled, tempDirectory, toolResults, untilKilled } from './support.ts';
// The release the python package pins: a test that names another would look in the wrong cache.
import { PYODIDE_PINS } from '../../../sandbox/python/src/runtime/pins.ts';

const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };
const MODEL_KEY = 'sk-ant-test-4f9c2e7a1b8d';

interface HookSpec {
  readonly name: string;
  readonly points: readonly string[];
  readonly source: string;
}

function withHooks(config: ReturnType<typeof JSON.parse>, hooks: readonly HookSpec[]): ReturnType<typeof JSON.parse> {
  const any = { kind: 'Any' };
  config.hooks = hooks.map((hook) => ({ kind: 'Program', ...hook, filter: { tools: any, roles: any, hosts: any } }));
  return config;
}

function egressHooks(events: readonly AgentEvent[]): Extract<AgentEvent, { kind: 'egress_hook' }>[] {
  return events.flatMap((event) => (event.kind === 'egress_hook' ? [event] : []));
}

function egressRecords(events: readonly AgentEvent[]): Extract<AgentEvent, { kind: 'egress_request' }>['record'][] {
  return events.flatMap((event) => (event.kind === 'egress_request' ? [event.record] : []));
}

// --- git ----------------------------------------------------------------------------------

const GIT_HOST = 'git.fixture.example';
const REPO = '/team/project.git';
const REMOTE = `https://${GIT_HOST}${REPO}`;
const GIT_TOKEN = 'ghp_S3cretValue-With+Odd/Chars=4242';
const AUTHORIZATION = `Basic ${Buffer.from(`agent:${GIT_TOKEN}`).toString('base64')}`;

/** "No POST to the fixture host": fetching is a POST to upload-pack, so that one is let through. */
const NO_PUSH: HookSpec = {
  name: 'no-push',
  points: ['BeforeEgress'],
  source: `if (event.method === "POST" && event.host === "${GIT_HOST}" && !event.path.endsWith("/git-upload-pack")) return { kind: "Deny", reason: "nothing is sent to the fixture host" }; return { kind: "Allow" };`,
};

test('M7, H5: a BeforeEgress hook that refuses POST to a host stops git_push there, as it stops web_fetch; the fetch it allows goes through', async () => {
  const repo = repository(tempDirectory('hook-git-remote'));
  repo.write('README.md', '# Project\n');
  const tip = repo.commit('first');
  repo.publish();
  const server = remote({ host: GIT_HOST, repositories: { [REPO]: repo.bare }, authorization: AUTHORIZATION });

  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config.egress.rules.push({ id: 'git', roles: ['lead'], host: GIT_HOST, methods: ['GET', 'POST'], pathPrefix: `${REPO}/` });
  config.egress.bindings.push({ secret: 'git-token', hosts: [GIT_HOST], requests: { kind: 'Every' }, attach: { kind: 'Basic', username: 'agent' }, roles: ['lead'] });
  config.secrets.names.push({ id: 'git-token', variable: 'GIT_TOKEN' });
  config.git.identity = { name: 'Fixture Agent', email: 'agent@fixture.example' };
  withHooks(config, [NO_PUSH]);

  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: { kind: 'Branch', name: 'main' }, directory: 'project' })),
    reply(call('c2', 'write_file', { path: 'project/notes.md', content: 'notes\n' })),
    reply(call('c3', 'git_push', { directory: 'project', branch: 'agent/notes', message: 'Add notes' }), call('c4', 'web_fetch', { url: `${REMOTE}/hooks`, method: 'POST', body: 'x' })),
    reply(say('Could not push.')),
  ]);
  const opened = await open(tempDirectory('hook-git'), JSON.stringify(config), scripted.provider, server.fetch, { ANTHROPIC_API_KEY: MODEL_KEY, GIT_TOKEN });
  try {
    opened.session.send('Add notes and push them.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const results = toolResults(scripted.requests[3]!.items);
    assert.match(results[0]!, /^Ok: Fetched branch main/);
    assert.match(results[2]!, /^Error: .*the egress hook "no-push" refused POST to git\.fixture\.example\/team\/project\.git\/git-receive-pack: nothing is sent to the fixture host/);
    // web_fetch is judged by the core's gate as before: a hook verdict on the tool call, and nothing sent.
    assert.match(results[3]!, /^Error: .*nothing is sent to the fixture host/);

    assert.equal(server.requests.filter((request) => request.url.endsWith('/git-receive-pack')).length, 0, 'the push was never sent');
    assert.equal(server.requests.some((request) => request.url.endsWith('/hooks')), false);
    assert.equal(gitText(repo.bare, ['for-each-ref', '--format=%(refname)']), 'refs/heads/main');
    assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/main']), tip);

    const events = log(opened);
    const verdicts = egressHooks(events);
    // One verdict per request the git tools made: the fetch's three, and the push's two (its GET was allowed).
    assert.deepEqual(
      verdicts.map((verdict) => [verdict.event.method, verdict.event.path.slice(REPO.length), verdict.answer.kind === 'Verdict' ? verdict.answer.verdict.kind : verdict.answer.kind]),
      [
        ['GET', '/info/refs', 'Allow'],
        ['POST', '/git-upload-pack', 'Allow'],
        ['POST', '/git-upload-pack', 'Allow'],
        ['GET', '/info/refs', 'Allow'],
        ['POST', '/git-receive-pack', 'Deny'],
      ],
    );
    assert.ok(verdicts.every((verdict) => verdict.event.agent === 'main' && verdict.event.role === 'lead' && verdict.hook.hook === 'no-push'));
    // The refused request is on record, not sent, naming the hook (24.5).
    const refused = egressRecords(events).find((record) => record.disposition.kind === 'Denied');
    assert.ok(refused !== undefined && refused.disposition.kind === 'Denied');
    assert.deepEqual(refused.disposition.denial, { kind: 'HookDenied', hook: 'no-push', reason: 'nothing is sent to the fixture host', method: 'POST', host: GIT_HOST, path: `${REPO}/git-receive-pack` });
    assert.deepEqual(refused.rule, { kind: 'NoRule' });
    // The web_fetch call went through the core's gate, and left no egress_hook of its own.
    const webVerdict = events.find((event) => event.kind === 'hook_verdict' && event.hook.point === 'BeforeEgress');
    assert.ok(webVerdict !== undefined);
    assert.equal(verdicts.length, 5);
    git(repo.bare, ['fsck', '--strict']);
  } finally {
    await opened.workspace.terminate();
  }
});

// --- MCP ----------------------------------------------------------------------------------

const MCP_URL = 'https://mcp.example.com/mcp';
const TRACKER_TOKEN = 'trk_S3cretValue-With+Odd/Chars=7719';
const REMOTE_TOOLS = [{ name: 'issue_get', remote: 'issues.get', access: 'ReadOnly' }];

function trackerConfig(hooks: readonly HookSpec[]): ReturnType<typeof JSON.parse> {
  const config = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, tools: [...ALL_TOOLS, ...EXTENSION_TOOLS, ...REMOTE_TOOLS.map((tool) => tool.name)] }));
  config.sources.push({ source: 'tracker', style: 'Direct' });
  config.extensions.mcp.servers = [{ name: 'tracker', url: MCP_URL, source: 'tracker', listAs: 'lead', tools: REMOTE_TOOLS.map((tool) => ({ ...tool })) }];
  config.egress.rules.push({ id: 'tracker', roles: ['lead'], host: 'mcp.example.com', methods: ['POST'], pathPrefix: '/mcp' });
  config.egress.bindings.push({ secret: 'tracker-token', hosts: ['mcp.example.com'], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' }, roles: ['lead'] });
  config.secrets.names.push({ id: 'tracker-token', variable: 'TRACKER_TOKEN' });
  return withHooks(config, hooks);
}

test('M7, H5: a BeforeEgress hook that refuses POST to a host stops an MCP tool call there; only the tool list fetched at start, before any agent, is exempt', async () => {
  const server = fakeMcp({ ...DEFAULT_MCP, url: MCP_URL, tools: ISSUE_TOOLS });
  const hook: HookSpec = {
    name: 'no-tracker',
    points: ['BeforeEgress'],
    source: 'if (event.method === "POST" && event.host === "mcp.example.com") return { kind: "Deny", reason: "the tracker is read by people only" }; return { kind: "Allow" };',
  };
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'tool_search', { query: 'tracker' })), reply(call('c2', 'issue_get', { number: 7 })), reply(say('I may not.'))]);
  const opened = await open(tempDirectory('hook-mcp'), JSON.stringify(trackerConfig([hook])), scripted.provider, server.fetch, { ANTHROPIC_API_KEY: MODEL_KEY, TRACKER_TOKEN });
  try {
    const listed = server.seen.length;
    opened.session.send('What does issue 7 say?', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    assert.match(toolResults(scripted.requests[2]!.items)[1]!, /^Error: denied: the egress hook "no-tracker" refused POST https:\/\/mcp\.example\.com\/mcp: the tracker is read by people only/);
    assert.equal(server.seen.length, listed, 'nothing reached the server after the session opened');
    assert.equal(server.count('tools/call'), 0);
    const events = log(opened);
    const denied = events.find((event) => event.kind === 'policy_denied');
    assert.ok(denied?.kind === 'policy_denied' && denied.denial.kind === 'Egress' && denied.denial.denial.kind === 'HookDenied');
    assert.equal(denied.denial.denial.hook, 'no-tracker');
    const verdicts = egressHooks(events);
    assert.equal(verdicts.length, 1, 'one request was asked about, and refused; nothing followed it');
    assert.deepEqual(verdicts[0]!.event, { point: 'BeforeEgress', agent: 'main', role: 'lead', method: 'POST', host: 'mcp.example.com', path: '/mcp' });
  } finally {
    await opened.workspace.terminate();
  }
});

test('H4: an AfterEgress hook that fails on an MCP request stops the agent with HookFailed', async () => {
  const server = fakeMcp({ ...DEFAULT_MCP, url: MCP_URL, tools: ISSUE_TOOLS });
  const hook: HookSpec = { name: 'broken-audit', points: ['AfterEgress'], source: 'throw new Error("the audit is broken");' };
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'tool_search', { query: 'tracker' })), reply(call('c2', 'issue_get', { number: 7 })), reply(say('Done.'))]);
  const opened = await open(tempDirectory('hook-mcp-broken'), JSON.stringify(trackerConfig([hook])), scripted.provider, server.fetch, { ANTHROPIC_API_KEY: MODEL_KEY, TRACKER_TOKEN });
  try {
    opened.session.send('What does issue 7 say?', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'HookFailed', hook: 'broken-audit' } });
    const events = log(opened);
    assert.ok(events.some((event) => event.kind === 'error' && event.error.kind === 'HookFailed' && event.error.hook === 'broken-audit'));
    const verdict = egressHooks(events)[0];
    assert.ok(verdict !== undefined && verdict.answer.kind === 'Threw' && verdict.event.point === 'AfterEgress' && verdict.event.status === 200);
  } finally {
    await opened.workspace.terminate();
  }
});

// --- model calls --------------------------------------------------------------------------

function sse(text: string): Response {
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function modelNetwork(): { readonly fetch: typeof fetch; readonly seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      seen.push(`${request.method} ${request.url}`);
      return sse('Hello.');
    },
  };
}

test('M7, A8: a BeforeEgress hook on the model host stops a model call, and the turn fails with the hook named; nothing is sent', async () => {
  const hook: HookSpec = {
    name: 'no-model',
    points: ['BeforeEgress'],
    source: 'if (event.host === "api.anthropic.com") return { kind: "Deny", reason: "this deployment calls no model today" }; return { kind: "Allow" };',
  };
  const network = modelNetwork();
  const opened = await open(tempDirectory('hook-model'), JSON.stringify(withHooks(JSON.parse(exampleConfig(DEFAULT_EXAMPLE)), [hook])), anthropicProvider(), network.fetch, { ANTHROPIC_API_KEY: MODEL_KEY });
  try {
    opened.session.send('Say hello.', 'Next');
    const state = await settled(opened);
    assert.ok(state.phase.kind === 'Stopped' && state.phase.reason.kind === 'Failed', JSON.stringify(state.phase));
    assert.deepEqual(network.seen, [], 'the model was never asked');
    const events = log(opened);
    const failed = events.find((event) => event.kind === 'error' && event.error.kind === 'ModelFailed');
    assert.ok(failed?.kind === 'error' && failed.error.kind === 'ModelFailed' && failed.error.failure.kind === 'ProviderError');
    assert.match(failed.error.failure.detail, /the egress hook "no-model" refused POST to api\.anthropic\.com\/v1\/messages: this deployment calls no model today/);
    assert.equal(failed.error.failure.status, 403, 'a refusal is a decision, and is not repeated');
    const verdicts = egressHooks(events);
    assert.equal(verdicts.length, 1);
    assert.deepEqual(verdicts[0]!.event, { point: 'BeforeEgress', agent: 'main', role: 'lead', method: 'POST', host: 'api.anthropic.com', path: '/v1/messages' });
    const records = egressRecords(events);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.caller.kind, 'Model');
    assert.equal(records[0]!.disposition.kind === 'Denied' && records[0]!.disposition.denial.kind, 'HookDenied');
  } finally {
    await opened.workspace.terminate();
  }
});

const driver = fileURLToPath(new URL('../src/drivers/crash-driver.ts', import.meta.url));

/** Runs the session in another process until it kills itself at `dieAt`. Returns the events it committed. */
function runUntilKilled(directory: string, config: string, dieAt: string): Promise<string[]> {
  const configFile = join(directory, 'config.json');
  const scriptFile = join(directory, 'script.json');
  writeFileSync(configFile, config);
  writeFileSync(scriptFile, '[]');
  return untilKilled(agentProcess(driver, [directory, configFile, scriptFile, 'Say hello.', dieAt, 'fetching-model'], directory, configFile), dieAt, 60_000);
}

test('M7, K1: a verdict committed before a kill is in the log, and the model call asked again on recovery takes it: the hook is not asked twice', async () => {
  // AddContext at a point before a request lets it go and shows whether the hook was run: each run is one more verdict.
  const hook: HookSpec = { name: 'model-audit', points: ['BeforeEgress'], source: 'return { kind: "AddContext", text: "asked about " + event.method + " " + event.host };' };
  const config = JSON.stringify(withHooks(JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' })), [hook]));
  const directory = tempDirectory('hook-kill');
  // Killed the instant the verdict is committed: the model request was never sent.
  const before = await runUntilKilled(directory, config, 'egress_hook:model-audit');
  assert.deepEqual(before, ['user_message', 'model_call', 'egress_hook:model-audit']);

  const network = modelNetwork();
  const opened = await open(directory, config, anthropicProvider(), network.fetch, { ANTHROPIC_API_KEY: MODEL_KEY });
  try {
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    assert.deepEqual(network.seen, ['POST https://api.anthropic.com/v1/messages'], 'the request was sent once, after the restart');
    const events = log(opened);
    const verdicts = egressHooks(events);
    assert.equal(verdicts.length, 1, 'the recorded verdict was taken; the hook was not asked again');
    const call = events.find((event) => event.kind === 'model_call');
    assert.ok(call?.kind === 'model_call' && verdicts[0]!.effect === call.effect && verdicts[0]!.index === 0);
    const records = egressRecords(events);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.disposition.kind, 'Sent');
  } finally {
    await opened.workspace.terminate();
  }
});

test('M7, K1: killed between two hooks\' verdicts at one point, the session takes the first from the log and asks only the second; the request is sent once', async () => {
  const audit = (name: string): HookSpec => ({ name, points: ['BeforeEgress'], source: `return { kind: "AddContext", text: "${name} asked about " + event.host };` });
  const config = JSON.stringify(withHooks(JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' })), [audit('first-audit'), audit('second-audit')]));
  const directory = tempDirectory('hook-kill-between');
  // Killed the instant the first verdict is committed: the second hook was not asked, and nothing was sent.
  const before = await runUntilKilled(directory, config, 'egress_hook:first-audit');
  assert.deepEqual(before, ['user_message', 'model_call', 'egress_hook:first-audit']);

  const network = modelNetwork();
  const opened = await open(directory, config, anthropicProvider(), network.fetch, { ANTHROPIC_API_KEY: MODEL_KEY });
  try {
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    assert.deepEqual(network.seen, ['POST https://api.anthropic.com/v1/messages'], 'the request was sent once, after the restart');
    const events = log(opened);
    const call = events.find((event) => event.kind === 'model_call');
    assert.ok(call?.kind === 'model_call');
    // One verdict per hook, both for the one request of the one effect: the first from before the kill, the second after.
    assert.deepEqual(egressHooks(events).map((verdict) => [verdict.hook.hook, verdict.effect === call.effect, verdict.index]), [['first-audit', true, 0], ['second-audit', true, 0]]);
    const records = egressRecords(events);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.disposition.kind, 'Sent');
  } finally {
    await opened.workspace.terminate();
  }
});

// --- install --------------------------------------------------------------------------------

const WHEELS = PYODIDE_PINS.wheelBaseUrl;
const WHEEL = 'numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl';
const CACHE = process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? `/opt/toolchains/pyodide-cache/v${PYODIDE_PINS.version}`;

test('M7, H5: an AfterEgress hook sees the status of the wheel an install downloads, and what it adds reaches the next turn', async () => {
  const cached = join(CACHE, WHEEL);
  if (!existsSync(cached)) throw new Error(`The wheel cache is missing ${WHEEL}. Fetch it with: bash scripts/fetch-test-wheels.sh`);
  const seen: string[] = [];
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push(request.url);
    return request.url === `${WHEELS}${WHEEL}` ? new Response(readFileSync(cached), { status: 200, headers: { 'content-type': 'application/zip' } }) : new Response('not found', { status: 404 });
  };
  const hook: HookSpec = { name: 'download-audit', points: ['AfterEgress'], source: 'return { kind: "AddContext", text: event.method + " " + event.host + event.path + " answered " + event.status };' };
  const scripted = scriptedProvider('anthropic', [reply(call('i1', 'install', { packages: ['numpy'] })), reply(say('Installed.'))]);
  const opened = await open(tempDirectory('hook-install'), JSON.stringify(withHooks(JSON.parse(exampleConfig(DEFAULT_EXAMPLE)), [hook])), scripted.provider, network, { ANTHROPIC_API_KEY: MODEL_KEY });
  try {
    opened.session.send('Install numpy.', 'Next');
    assert.deepEqual((await settled(opened, 120_000)).phase, COMPLETED);
    assert.deepEqual(seen, [`${WHEELS}${WHEEL}`]);
    assert.equal(toolResults(scripted.requests[1]!.items)[0], 'Ok: numpy 2.4.6: installed');
    const verdicts = egressHooks(log(opened));
    assert.equal(verdicts.length, 1);
    assert.deepEqual(verdicts[0]!.event, { point: 'AfterEgress', agent: 'main', role: 'lead', method: 'GET', host: 'cdn.jsdelivr.net', path: `/pyodide/v314.0.8/full/${WHEEL}`, status: 200 });
    const note = scripted.requests[1]!.items.find((item) => item.kind === 'Note' && item.text.startsWith('[hook download-audit]'));
    assert.ok(note?.kind === 'Note');
    assert.equal(note.text, `[hook download-audit] GET cdn.jsdelivr.net/pyodide/v314.0.8/full/${WHEEL} answered 200`);
  } finally {
    await opened.workspace.terminate();
  }
});
