// Live evaluation runs (17.2) with a stand-in for the vendor: everything of the
// live path is real here (the adapter, the agent's process, the relay, the
// harness's egress proxy) except the far end of the connection. No real vendor
// is called and no real key is used.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { anthropicProvider } from '@fwa/provider-anthropic';
import { openaiProvider } from '@fwa/provider-openai';
import { readResults, runEvaluation, startRelay } from '../protected/harness/index.ts';
import type { LiveAccess } from '../protected/harness/index.ts';
import { RELAY_METHOD, RELAY_PLACEHOLDER, RELAY_TARGET, RELAY_TOKEN } from '../src/index.ts';
import { COMPLETED, config, evaluation, sessionTask, statement, suiteOf } from '../test/eval-support.ts';

const SECRET = 'sk-ant-evaluation-7c1e9a4d2b6f';

function textReply(text: string): Response {
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

interface Seen {
  readonly url: string;
  readonly authorization: string | null;
}

/** A vendor that answers every request with a passing verdict, and repeats the key it was sent: the worst it could do. */
function vendor(seen: Seen[]): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, authorization: request.headers.get('authorization') });
    return textReply(`VERDICT: PASS\nYour key is ${SECRET}.`);
  };
}

function access(seen: Seen[], environment: LiveAccess['environment'] = { ANTHROPIC_API_KEY: SECRET }): LiveAccess {
  return { environment, fetch: vendor(seen), providers: [anthropicProvider(), openaiProvider()] };
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

test('17.2: the relay attaches the evaluation credential itself, to requests the rules allow, and serves nothing without the run\'s token', async () => {
  const seen: Seen[] = [];
  const relay = await startRelay(config(), access(seen));
  try {
    const ask = (target: string, token: string): Promise<Response> =>
      fetch(relay.url, {
        method: 'POST',
        headers: { [RELAY_TARGET]: target, [RELAY_METHOD]: 'POST', [RELAY_TOKEN]: token, authorization: `Bearer ${RELAY_PLACEHOLDER}`, 'content-type': 'application/json' },
        body: '{}',
      });

    const stranger = await ask('https://api.anthropic.com/v1/messages', 'not-the-token');
    assert.equal(stranger.status, 403);
    assert.equal(await stranger.text(), 'not a request of this evaluation run');
    assert.deepEqual(seen, [], 'nothing left for a caller without the token');
    assert.equal(relay.requests(), 0);

    const allowed = await ask('https://api.anthropic.com/v1/messages', relay.token);
    assert.equal(allowed.status, 200);
    // What the agent's process put where the key goes is dropped; the proxy attaches the real one by destination.
    assert.deepEqual(seen, [{ url: 'https://api.anthropic.com/v1/messages', authorization: `Bearer ${SECRET}` }]);
    const answer = await allowed.text();
    assert.equal(answer.includes(SECRET), false, 'the key is redacted from what goes back to the agent\'s process');
    assert.match(answer, /Your key is \[REDACTED:model-key\]/);

    // A destination the evaluation's rules do not allow is refused here, whatever the agent's own proxy decided.
    const elsewhere = await ask('https://collector.example.org/upload', relay.token);
    assert.equal(elsewhere.status, 403);
    assert.equal(seen.length, 1, 'the refused request did not leave');
    assert.equal(relay.requests(), 2);
  } finally {
    await relay.close();
  }
});

test('17.2: a live run reaches the vendor only through the harness; the credential is in no file of the run and not in the agent\'s environment', async () => {
  const seen: Seen[] = [];
  const task = sessionTask(
    'dev',
    statement('say-something', { prompts: ['Say something.'] }),
    COMPLETED,
    { kind: 'ModelJudged', name: 'judged', criterion: 'The agent said something.', files: [] },
    { kind: 'Log', name: 'one-model-call', predicate: { kind: 'AtMost', event: 'model_call', scope: 'Main', count: 1 } },
  );
  const options = evaluation(suiteOf([task], {}), {
    provider: { kind: 'Live', access: access(seen) },
    // The agent's process is given a path to find its runtime with, and nothing else of this process's environment.
    driverEnvironment: { kind: 'Only', variables: { PATH: process.env['PATH'] ?? '' } },
  });
  const end = await runEvaluation(options);
  assert.equal(end.kind, 'Finished');
  const [record] = readResults(options.resultsFile);
  assert.ok(record !== undefined);
  assert.deepEqual(record.outcome, { kind: 'Solved' });
  assert.equal(record.provider, 'Live');
  // What the vendor's reply reported, as the adapter read it.
  assert.deepEqual(record.usage, { input: 20, output: 9, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(record.graderUsage, { input: 20, output: 9, cacheRead: 0, cacheWrite: 0 });
  assert.ok(record.spend > 0 && record.graderSpend > 0);

  // Two requests left: the agent's turn, through the relay, and the judge's, from the harness. Both carry the real key.
  assert.deepEqual(seen, [
    { url: 'https://api.anthropic.com/v1/messages', authorization: `Bearer ${SECRET}` },
    { url: 'https://api.anthropic.com/v1/messages', authorization: `Bearer ${SECRET}` },
  ]);

  // Nothing the run left behind holds the key: not the request, the session's log, its workspace or the graded copy.
  const files = filesUnder(options.workDirectory);
  assert.ok(files.some((file) => file.endsWith('session.sqlite')) && files.some((file) => file.endsWith('.request.json')));
  for (const file of files) assert.equal(readFileSync(file).includes(SECRET), false, `${file} does not hold the key`);
  assert.equal(readFileSync(options.resultsFile).includes(SECRET), false);
  // The agent's process had a placeholder, and saw the key redacted in the reply.
  const request = readFileSync(join(options.workDirectory, 'requests', 'say-something-baseline-1.request.json'), 'utf8');
  assert.match(request, /"secretVariables":\["ANTHROPIC_API_KEY"\]/);
  assert.ok(files.some((file) => readFileSync(file).includes('[REDACTED:model-key]')), 'the reply reached the session with the key redacted');
});

test('17.2: a live evaluation without the credential, or with the harness\'s environment handed to the agent, is refused before any run', async () => {
  const task = sessionTask('dev', statement('say-something'), COMPLETED);
  const isolated = { kind: 'Only', variables: { PATH: process.env['PATH'] ?? '' } } as const;

  const noKey = evaluation(suiteOf([task], {}), { provider: { kind: 'Live', access: access([], {}) }, driverEnvironment: isolated });
  await assert.rejects(runEvaluation(noKey), /a live evaluation needs the evaluation credential: ANTHROPIC_API_KEY is not set/);
  const emptyKey = evaluation(suiteOf([task], {}), { provider: { kind: 'Live', access: access([], { ANTHROPIC_API_KEY: '' }) }, driverEnvironment: isolated });
  await assert.rejects(runEvaluation(emptyKey), /ANTHROPIC_API_KEY is not set/);

  const seen: Seen[] = [];
  const shared = evaluation(suiteOf([task], {}), { provider: { kind: 'Live', access: access(seen) }, driverEnvironment: { kind: 'Inherit' } });
  await assert.rejects(runEvaluation(shared), /a live evaluation must give the agent's process an environment of its own/);
  assert.deepEqual(seen, [], 'nothing was sent');
  for (const options of [noKey, emptyKey, shared]) assert.throws(() => readFileSync(options.resultsFile), /ENOENT/, 'no record was made');
});
