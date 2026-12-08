// `fwa egress serve` as another agent uses it (29.4, I5): a process started
// with a role, listening on a loopback address, called over HTTP the way the
// vendors' SDKs call their APIs, with the token where the API key would go.
// The vendors are the far end of the network, scripted (`fake-vendor.ts`).
// Run by Node only: it starts the Node entry point.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { none, some } from '@fwa/core';
import { readSignalDirectory } from '../src/observability/signal-files.ts';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-vendor.ts');
const EXAMPLE = resolve(root, 'examples/config.claude.json');
// Made up. The fake vendors accept these and nothing else.
const ANTHROPIC_KEY = 'sk-ant-test-edge-0000000000';
const OPENAI_KEY = 'sk-openai-test-edge-0000000000';
const TOKEN = 'edge-token-for-the-other-agent-0123456789';
const ENV = {
  PATH: process.env['PATH'] ?? '',
  ANTHROPIC_API_KEY: ANTHROPIC_KEY,
  OPENAI_API_KEY: OPENAI_KEY,
  FWA_FAKE_ANTHROPIC_KEY: ANTHROPIC_KEY,
  FWA_FAKE_OPENAI_KEY: OPENAI_KEY,
  EDGE_TOKEN: TOKEN,
};

type Raw = { [key: string]: unknown };

/**
 * The example configuration with the second vendor added: a role whose model
 * is an OpenAI one (for its price), a rule and a key for api.openai.com, and
 * the role served (`implementer`) given `spend` micro-dollars and, for a call
 * that sets no output limit, `insert` tokens on the OpenAI route and a
 * refusal on the Anthropic one.
 */
function config(directory: string, spend: number, hooks: readonly Raw[] = [], insert = 8000): string {
  const raw = JSON.parse(readFileSync(EXAMPLE, 'utf8')) as {
    roles: { name: string; model: Raw }[];
    egress: { rules: Raw[]; bindings: Raw[]; budgets: { perRole: { role: string; budget: Raw }[] } };
    egressServe: { missingOutputLimit: { role: string; anthropic: Raw; openai: Raw }[] };
    secrets: { names: Raw[] };
    hooks: readonly Raw[];
  };
  const reader = raw.roles.find((role) => role.name === 'reader');
  assert.ok(reader !== undefined);
  raw.roles.push({ ...reader, name: 'openai-reader', model: { ...reader.model, provider: 'openai', model: 'gpt-test', pricing: { inputPerMillion: 2_000_000, outputPerMillion: 8_000_000, cacheReadPerMillion: 500_000, cacheWritePerMillion: 0 } } });
  // The lead may start the implementer, so it holds whatever the implementer holds (L4).
  raw.egress.rules.push({ id: 'openai', roles: ['lead', 'implementer'], host: 'api.openai.com', methods: ['POST'], pathPrefix: '/v1/responses' });
  // The Messages API reads its key from x-api-key.
  raw.egress.bindings = [
    { secret: 'model-key', hosts: ['api.anthropic.com'], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'x-api-key', prefix: '' }, roles: ['lead', 'implementer', 'reviewer', 'reader', 'searcher', 'test-runner'] },
    { secret: 'openai-key', hosts: ['api.openai.com'], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: ['lead', 'implementer'] },
  ];
  raw.secrets.names.push({ id: 'openai-key', variable: 'OPENAI_API_KEY' });
  raw.egressServe.missingOutputLimit.push({ role: 'openai-reader', anthropic: { kind: 'Refuse' }, openai: { kind: 'Refuse' } });
  for (const entry of raw.egressServe.missingOutputLimit) if (entry.role === 'implementer') Object.assign(entry, { anthropic: { kind: 'Refuse' }, openai: { kind: 'Insert', tokens: insert } });
  for (const entry of raw.egress.budgets.perRole) if (entry.role === 'implementer') entry.budget = { ...entry.budget, spend };
  raw.hooks = hooks;
  const file = join(directory, 'config.json');
  writeFileSync(file, JSON.stringify(raw));
  return file;
}

interface Serving {
  readonly child: ChildProcessWithoutNullStreams;
  readonly base: string;
  readonly stderr: () => string;
  readonly stop: () => Promise<number | null>;
}

async function serve(configFile: string, directory: string): Promise<Serving> {
  const child = spawn(
    process.execPath,
    ['--import', FAKE, CLI, 'egress', 'serve', '--config', configFile, '--role', 'implementer', '--dir', directory, '--listen', '127.0.0.1:0', '--token-env', 'EDGE_TOKEN', '--max-request-bytes', '100000', '--max-concurrent', '4'],
    { cwd: root, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => (stderr += chunk));
  const ended = new Promise<number | null>((done) => child.once('close', (code) => done(code)));
  const deadline = Date.now() + 60_000;
  for (;;) {
    const found = /at (http:\/\/127\.0\.0\.1:[0-9]+)\/anthropic/.exec(stderr);
    if (found?.[1] !== undefined) {
      const base = found[1];
      return {
        child,
        base,
        stderr: () => stderr,
        stop: async () => {
          child.kill('SIGTERM');
          return ended;
        },
      };
    }
    if (child.exitCode !== null) throw new Error(`fwa egress serve ended: ${stderr}`);
    if (Date.now() > deadline) throw new Error(`fwa egress serve did not start: ${stderr}`);
    await new Promise((wake) => setTimeout(wake, 100));
  }
}

function anthropicCall(base: string, stream: boolean, token = TOKEN): Promise<Response> {
  return fetch(`${base}/anthropic/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': token },
    body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1000, stream, messages: [{ role: 'user', content: 'hi' }] }),
  });
}

function ledger(directory: string): Raw[] {
  return readFileSync(join(directory, 'egress-ledger.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Raw);
}

test('29.4, I5: the other agent\'s calls to both vendors, streamed and not, go out with the role\'s keys, come back without them, and are charged in the ledger', async () => {
  const directory = tempDirectory('egress-serve');
  const configFile = config(directory, 50_000_000);
  const usage = join(directory, 'usage');
  const proxy = await serve(configFile, usage);
  try {
    const streamed = await anthropicCall(proxy.base, true);
    assert.equal(streamed.status, 200);
    assert.equal(streamed.headers.get('content-type'), 'text/event-stream');
    const events = await streamed.text();
    assert.match(events, /event: message_delta/);
    assert.ok(!events.includes(ANTHROPIC_KEY), 'the key the vendor said back is redacted');

    const whole = await anthropicCall(proxy.base, false);
    assert.equal(whole.status, 200);
    const message = (await whole.json()) as { usage: { output_tokens: number }; content: { text: string }[] };
    assert.equal(message.usage.output_tokens, 500);
    assert.ok(!JSON.stringify(message).includes(ANTHROPIC_KEY));

    const openai = await fetch(`${proxy.base}/openai/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: 'gpt-test', max_output_tokens: 200, stream: true, input: 'hi' }),
    });
    assert.equal(openai.status, 200);
    const said = await openai.text();
    assert.match(said, /response\.completed/);
    assert.ok(!said.includes(OPENAI_KEY));

    assert.equal((await anthropicCall(proxy.base, false, 'not-the-token-not-the-token-not-the-token')).status, 401);
    assert.equal((proxy.stderr().match(/# fake vendor: \w+ with the key/g) ?? []).length, 3);
    assert.doesNotMatch(proxy.stderr(), /without the key/);
  } finally {
    assert.equal(await proxy.stop(), 0);
  }

  // What each call cost, from what the vendor said it used: opus at 4 and 20 dollars a million; gpt-test at 2, 8 and 0.5.
  const spent = ledger(usage).filter((entry) => entry['kind'] === 'Spent');
  assert.deepEqual(
    spent.map((entry) => [entry['source'], entry['amount']]),
    [
      ['Reported', 1000 * 4 + 500 * 20],
      ['Reported', 1000 * 4 + 500 * 20],
      ['Reported', Math.ceil((200 * 2_000_000 + 100 * 500_000 + 40 * 8_000_000) / 1_000_000)],
    ],
  );
  // The ledger holds neither key nor token.
  const text = readFileSync(join(usage, 'egress-ledger.jsonl'), 'utf8');
  for (const secret of [ANTHROPIC_KEY, OPENAI_KEY, TOKEN]) assert.ok(!text.includes(secret));

  // 31, OB5: each call is a span with its hop inside, the refused one a denial, in the signal files under --dir; no key or token is in them.
  const signals = join(usage, 'signals');
  const files = readdirSync(signals);
  assert.ok(files.length > 0 && files.every((file) => file.startsWith('egress-serve-')), files.join(', '));
  for (const file of files) {
    const written = readFileSync(join(signals, file), 'utf8');
    for (const secret of [ANTHROPIC_KEY, OPENAI_KEY, TOKEN]) assert.ok(!written.includes(secret), `${file} holds a secret`);
  }
  const read = readSignalDirectory(signals, { kinds: ['Span', 'Log', 'Metric'], session: none, agent: none, component: some('egress'), level: none, since: none, until: none, limit: 10_000 });
  const spans = read.flatMap((signal) => (signal.kind === 'Span' ? [signal] : []));
  const calls = spans.filter((span) => span.name.startsWith('chat '));
  assert.deepEqual(calls.map((span) => span.name), ['chat claude-opus-5-5', 'chat claude-opus-5-5', 'chat gpt-test']);
  for (const call of calls) {
    const hops = spans.filter((span) => span.name === 'POST' && span.parent.kind === 'Some' && span.parent.value === call.context.spanId);
    assert.equal(hops.length, 1, `one hop inside ${call.name}`);
    assert.ok(call.attributes.some(([key]) => key === 'fwa.egress.request.id'));
  }
  assert.ok(read.some((signal) => signal.kind === 'Log' && signal.level === 'warn' && signal.message.startsWith('egress serve refused a call (401)')));
});

test('29.4, E9: a role\'s spend budget holds across a restart of the proxy: the ledger carries what was spent', async () => {
  const directory = tempDirectory('egress-serve-budget');
  // Less than one call costs: the first goes through (nothing was spent before it), the next does not.
  const configFile = config(directory, 5_000);
  const usage = join(directory, 'usage');
  const first = await serve(configFile, usage);
  try {
    const sent = await anthropicCall(first.base, true);
    assert.equal(sent.status, 200);
    await sent.text();
    const refused = await anthropicCall(first.base, true);
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /budget/i);
  } finally {
    await first.stop();
  }
  const again = await serve(configFile, usage);
  try {
    const refused = await anthropicCall(again.base, false);
    assert.equal(refused.status, 403);
    assert.equal((again.stderr().match(/# fake vendor/g) ?? []).length, 0, 'nothing reached the vendor after the restart');
  } finally {
    await again.stop();
  }
});

test('29.4, 26.3: a BeforeEgress hook of the configuration decides on the other agent\'s calls, and its verdict is in the ledger', async () => {
  const directory = tempDirectory('egress-serve-hook');
  const configFile = config(directory, 50_000_000, [
    {
      kind: 'Program',
      name: 'no-openai',
      points: ['BeforeEgress'],
      filter: { tools: { kind: 'Any' }, roles: { kind: 'Any' }, hosts: { kind: 'Only', values: ['api.openai.com'] } },
      source: 'return { kind: "Deny", reason: "this deployment does not call OpenAI" };',
    },
  ]);
  const usage = join(directory, 'usage');
  const proxy = await serve(configFile, usage);
  try {
    const refused = await fetch(`${proxy.base}/openai/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: 'gpt-test', max_output_tokens: 200, input: 'hi' }),
    });
    assert.equal(refused.status, 403);
    assert.match(((await refused.json()) as { error: { message: string } }).error.message, /this deployment does not call OpenAI/);
    assert.equal((await anthropicCall(proxy.base, false)).status, 200);
  } finally {
    await proxy.stop();
  }
  const hooks = ledger(usage).filter((entry) => entry['kind'] === 'Hook');
  assert.deepEqual(hooks.map((entry) => [entry['hook'], entry['outcome']]), [['no-openai', 'denied: this deployment does not call OpenAI']]);
});

test('29.4: it listens on a loopback address only, and does not start without its token', () => {
  const directory = tempDirectory('egress-serve-refused');
  const configFile = config(directory, 50_000_000);
  const line = (listen: string, tokenEnv: string): string[] => [CLI, 'egress', 'serve', '--config', configFile, '--role', 'implementer', '--dir', join(directory, 'usage'), '--listen', listen, '--token-env', tokenEnv, '--max-request-bytes', '1000', '--max-concurrent', '1'];
  const open = spawnSync(process.execPath, line('0.0.0.0:0', 'EDGE_TOKEN'), { cwd: root, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.equal(open.status, 1);
  assert.match(open.stderr, /0\.0\.0\.0 is not a loopback address/);
  const tokenless = spawnSync(process.execPath, line('127.0.0.1:0', 'NO_SUCH_TOKEN'), { cwd: root, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.equal(tokenless.status, 1);
  assert.match(tokenless.stderr, /NO_SUCH_TOKEN, named by --token-env, is not set/);
  const short = spawnSync(process.execPath, line('127.0.0.1:0', 'SHORT'), { cwd: root, env: { ...ENV, SHORT: 'abc' }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(short.status, 1);
  assert.match(short.stderr, /at least 32 characters/);
});

test('29.3, I5: a call that sets no output limit is given the role\'s configured one and recorded in the ledger, and a limit no model of the vendor allows refuses the configuration', async () => {
  const directory = tempDirectory('egress-serve-limit');
  const usage = join(directory, 'usage');
  const proxy = await serve(config(directory, 50_000_000), usage);
  try {
    // As Codex CLI calls it: the Responses API with no max_output_tokens.
    const openai = await fetch(`${proxy.base}/openai/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: 'gpt-test', stream: true, input: 'hi' }),
    });
    assert.equal(openai.status, 200);
    assert.match(await openai.text(), /response\.completed/);
    // The Anthropic route says Refuse for this role.
    const anthropic = await fetch(`${proxy.base}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': TOKEN },
      body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(anthropic.status, 400);
    assert.match(((await anthropic.json()) as { error: { message: string } }).error.message, /"max_tokens" is required here/);
  } finally {
    await proxy.stop();
  }
  const entries = ledger(usage);
  assert.deepEqual(
    entries.filter((entry) => entry['kind'] === 'Call' || entry['kind'] === 'OutputLimitInserted').map((entry) => [entry['kind'], entry['field'], entry['tokens']]),
    [
      ['Call', undefined, undefined],
      ['OutputLimitInserted', 'max_output_tokens', 8000],
    ],
  );

  // The example's models write at most 16000 tokens.
  const over = config(directory, 50_000_000, [], 16001);
  const refused = spawnSync(process.execPath, [CLI, 'egress', 'serve', '--config', over, '--role', 'implementer', '--dir', join(directory, 'over'), '--listen', '127.0.0.1:0', '--token-env', 'EDGE_TOKEN', '--max-request-bytes', '1000', '--max-concurrent', '1'], { cwd: root, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /egressServe\.missingOutputLimit: role "implementer", openai: 16001 tokens is over the output limit of model "gpt-test" \(16000\)/);
});
