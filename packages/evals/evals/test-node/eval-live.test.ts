// Live evaluation runs (17.2) with a stand-in for the vendor: everything of the
// live path is real here (the adapter, the agent's process, the relay, the
// harness's egress proxy) except the far end of the connection. No real vendor
// is called and no real key is used.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { usageCost } from '@fwa/core';
import { anthropicProvider } from '@fwa/provider-anthropic';
import { decisionEndpoint } from '@fwa/runtime';
import { openaiProvider } from '@fwa/provider-openai';
import { readResults, runEvaluation, startRelay } from '../protected/harness/index.ts';
import type { LiveAccess } from '../protected/harness/index.ts';
import { RELAY_METHOD, RELAY_PLACEHOLDER, RELAY_TARGET, RELAY_TOKEN } from '../src/index.ts';
import { COMPLETED, config, evaluation, repository, sessionTask, statement, suiteOf } from '../test/eval-support.ts';

const SECRET = 'sk-ant-evaluation-7c1e9a4d2b6f';

/** The root role's model, and its prices in the evaluation's configuration. */
const ROOT = (() => {
  const made = config();
  const root = made.roles.find((role) => role.name === made.rootRole);
  if (root === undefined) throw new Error('the example configuration has no root role');
  return root.model;
})();
/** The body of a model call the relay can count: it names its model and its output limit. */
const MODEL_CALL = JSON.stringify({ model: ROOT.model, max_tokens: 64, messages: [] });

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
  const relay = await startRelay(config(), access(seen), { kind: 'Off' });
  try {
    const ask = (target: string, token: string): Promise<Response> =>
      fetch(relay.url, {
        method: 'POST',
        headers: { [RELAY_TARGET]: target, [RELAY_METHOD]: 'POST', [RELAY_TOKEN]: token, authorization: `Bearer ${RELAY_PLACEHOLDER}`, 'content-type': 'application/json' },
        body: MODEL_CALL,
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

/** A vendor that answers nothing until the request is given up on, and counts the requests given up on. */
function waitingVendor(arrived: () => void, ended: { count: number }): LiveAccess {
  const fetchFn: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      arrived();
      init?.signal?.addEventListener('abort', () => {
        ended.count += 1;
        reject(init.signal?.reason);
      });
    });
  return { environment: { ANTHROPIC_API_KEY: SECRET }, fetch: fetchFn, providers: [anthropicProvider(), openaiProvider()] };
}

/** Waits until `holds`, and fails after ten seconds. */
async function until(what: string, holds: () => boolean): Promise<void> {
  for (const started = Date.now(); !holds(); await new Promise((resolve) => setTimeout(resolve, 10))) {
    if (Date.now() - started > 10_000) throw new Error(`${what} did not happen within 10 s`);
  }
}

function relayed(relay: { readonly url: string; readonly token: string }, signal?: AbortSignal): Promise<Response> {
  return fetch(relay.url, {
    method: 'POST',
    headers: { [RELAY_TARGET]: 'https://api.anthropic.com/v1/messages', [RELAY_METHOD]: 'POST', [RELAY_TOKEN]: relay.token, 'content-type': 'application/json' },
    body: MODEL_CALL,
    ...(signal === undefined ? {} : { signal }),
  });
}

/** A vendor whose answer to each call is the next of `answers`. */
function answering(answers: (() => Response)[]): LiveAccess {
  return {
    environment: { ANTHROPIC_API_KEY: SECRET },
    fetch: async () => {
      const next = answers.shift();
      if (next === undefined) throw new Error('the vendor was asked more than the test expected');
      return next();
    },
    providers: [anthropicProvider(), openaiProvider()],
  };
}

test('W3, 17.2: the relay counts what each model call used from the vendor\'s own answer, a call it cannot read at its bound, and a call it could not count is not made', async () => {
  const answers = [
    () => textReply('streamed'),
    () => new Response(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 5 } }), { status: 200, headers: { 'content-type': 'application/json' } }),
    () => new Response('{"type":"error"}', { status: 529, headers: { 'content-type': 'application/json' } }),
    () => new Response('not what the vendor documents', { status: 200, headers: { 'content-type': 'application/json' } }),
  ];
  const relay = await startRelay(config(), answering(answers), { kind: 'Off' });
  const ask = (target: string, body: string): Promise<Response> =>
    fetch(relay.url, { method: 'POST', headers: { [RELAY_TARGET]: target, [RELAY_METHOD]: 'POST', [RELAY_TOKEN]: relay.token, 'content-type': 'application/json' }, body });
  try {
    for (const expected of [200, 200, 529, 200]) {
      const answer = await ask('https://api.anthropic.com/v1/messages', MODEL_CALL);
      assert.equal(answer.status, expected);
      await answer.arrayBuffer();
    }
    // Calls the relay could not count: another path on the vendor's host, a model the configuration does not price, no output limit.
    const refused = [
      await ask('https://api.anthropic.com/v1/messages/batches', MODEL_CALL),
      await ask('https://api.anthropic.com/v1/messages', JSON.stringify({ model: 'a-model-nobody-priced', max_tokens: 64 })),
      await ask('https://api.anthropic.com/v1/messages', JSON.stringify({ model: ROOT.model })),
    ];
    assert.deepEqual(refused.map((answer) => answer.status), [403, 403, 403]);
    assert.match(await refused[0]?.text() ?? '', /passes to api\.anthropic\.com only the model calls it can count/);
    assert.equal(answers.length, 0, 'the refused calls did not reach the vendor');
  } finally {
    await relay.close();
  }
  // 20 in and 9 out streamed; 7, 3 and 5 from the cache answered whole; nothing for the answer the vendor did not bill;
  // and the bound for the one whose usage could not be read: every byte of the request in, the output limit out.
  const bound = new TextEncoder().encode(MODEL_CALL).length;
  const expected = [
    { input: 20, output: 9, cacheRead: 0, cacheWrite: 0 },
    { input: 7, output: 3, cacheRead: 5, cacheWrite: 0 },
    { input: bound, output: 64, cacheRead: 0, cacheWrite: 0 },
  ];
  const sum = (key: 'input' | 'output' | 'cacheRead' | 'cacheWrite'): number => expected.reduce((total, usage) => total + usage[key], 0);
  assert.deepEqual(relay.measured().usage, { input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite') });
  assert.equal(relay.measured().spend, expected.reduce((total, usage) => total + usageCost(usage as Parameters<typeof usageCost>[0], ROOT.pricing), 0));
});

test('17.2: a request the agent\'s process stops waiting for, or one still open when the run ends, is ended at the vendor too: nothing paid for goes on unread', async () => {
  const ended = { count: 0 };
  let arrivals = 0;
  const relay = await startRelay(config(), waitingVendor(() => (arrivals += 1), ended), { kind: 'Off' });
  try {
    const gaveUp = new AbortController();
    const first = relayed(relay, gaveUp.signal);
    await until('the first request reaching the vendor', () => arrivals === 1);
    gaveUp.abort();
    await assert.rejects(first);
    await until('the vendor request given up on by the agent\'s process ending', () => ended.count === 1);

    const second = relayed(relay);
    await until('the second request reaching the vendor', () => arrivals === 2);
    await relay.close();
    await assert.rejects(second);
    assert.equal(ended.count, 2, 'the request open when the run ended was ended');
  } finally {
    await relay.close();
  }
});

test('17.2: a vendor answer that fails part way through reaches the agent\'s process as a cut connection, not with the relay\'s words appended to it', async () => {
  const failing: LiveAccess = {
    environment: { ANTHROPIC_API_KEY: SECRET },
    fetch: async () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            controller.error(new Error('the vendor went away'));
            return;
          }
          sent = true;
          controller.enqueue(new TextEncoder().encode('event: message_start\n'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    providers: [anthropicProvider(), openaiProvider()],
  };
  const relay = await startRelay(config(), failing, { kind: 'Off' });
  try {
    // Whether the status line had left yet or not, what the agent's process reads fails.
    await assert.rejects(relayed(relay).then((answer) => answer.text()));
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
  // What the vendor's reply reported, as the harness's relay read it on its way past (W3).
  assert.deepEqual(record.usage, { input: 20, output: 9, cacheRead: 0, cacheWrite: 0 });
  assert.equal(record.spend, usageCost(record.usage, ROOT.pricing));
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

test('27.2, 27.3, W3: the relay sends a decision request as the service\'s own role with the service\'s key, and counts what the answer says it used apart from model calls', async () => {
  const decisionsText = readFileSync(join(repository, 'examples/config.decisions.json'), 'utf8');
  const made = config(decisionsText);
  if (made.decisions.kind !== 'On') throw new Error('the example has no decision service');
  const [service] = made.decisions.services;
  if (service === undefined) throw new Error('the example has no decision service');
  const DECISIONS_SECRET = 'sk-decisions-evaluation-4e2a9c';
  const seen: Seen[] = [];
  const answering: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, authorization: request.headers.get('authorization') });
    return new Response(JSON.stringify({ model: service.model, answers: { q: { type: 'noul', noul: 0.2 } }, usage: { input_tokens: 1200, output_tokens: 4 }, echo: DECISIONS_SECRET }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const relay = await startRelay(made, { environment: { ANTHROPIC_API_KEY: SECRET, FWA_DECISIONS_KEY: DECISIONS_SECRET }, fetch: answering, providers: [anthropicProvider(), openaiProvider()] }, made.decisions);
  const endpoint = decisionEndpoint(service);
  const target = `https://${endpoint.host}${endpoint.path}`;
  try {
    const sent = await fetch(relay.url, {
      method: 'POST',
      headers: { [RELAY_TARGET]: target, [RELAY_METHOD]: 'POST', [RELAY_TOKEN]: relay.token, authorization: `Bearer ${RELAY_PLACEHOLDER}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: service.model, questions: [] }),
    });
    const text = await sent.text();
    assert.equal(sent.status, 200, text);
    assert.deepEqual(seen, [{ url: target, authorization: `Bearer ${DECISIONS_SECRET}` }], 'the service\'s own key, attached by the proxy');
    assert.equal(text.includes(DECISIONS_SECRET), false, 'the key is not handed back to the agent\'s process');
    // The same request by GET is not a decision request: no rule of the run lets it through.
    const other = await fetch(relay.url, { method: 'POST', headers: { [RELAY_TARGET]: target, [RELAY_METHOD]: 'GET', [RELAY_TOKEN]: relay.token } });
    assert.equal(other.status, 403);
    await other.text();
  } finally {
    await relay.close();
  }
  const measured = relay.measured();
  assert.equal(measured.decisions.calls, 1);
  assert.deepEqual([measured.decisions.inputTokens, measured.decisions.outputTokens], [1200, 4]);
  assert.equal(measured.decisions.spend, Math.ceil((1200 * service.pricing.inputPerMillion + 4 * service.pricing.outputPerMillion) / 1_000_000));
  assert.equal(measured.usage.input + measured.usage.output, 0, 'not counted as a model call');
});

test('27.3, W3: a decision answer the service began with success and that was cut part way is counted at its bound: the service may have billed it', async () => {
  const decisionsText = readFileSync(join(repository, 'examples/config.decisions.json'), 'utf8');
  const made = config(decisionsText);
  if (made.decisions.kind !== 'On') throw new Error('the example has no decision service');
  const [service] = made.decisions.services;
  if (service === undefined) throw new Error('the example has no decision service');
  const cut: typeof fetch = async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.error(new Error('the service went away'));
          return;
        }
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"model":'));
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const relay = await startRelay(made, { environment: { ANTHROPIC_API_KEY: SECRET, FWA_DECISIONS_KEY: 'sk-decisions-evaluation-4e2a9c' }, fetch: cut, providers: [anthropicProvider(), openaiProvider()] }, made.decisions);
  const endpoint = decisionEndpoint(service);
  const body = JSON.stringify({ model: service.model, questions: [] });
  try {
    const sent = await fetch(relay.url, {
      method: 'POST',
      headers: { [RELAY_TARGET]: `https://${endpoint.host}${endpoint.path}`, [RELAY_METHOD]: 'POST', [RELAY_TOKEN]: relay.token, 'content-type': 'application/json' },
      body,
    });
    assert.equal(sent.status, 502);
    await sent.text();
  } finally {
    await relay.close();
  }
  const measured = relay.measured();
  assert.equal(measured.decisions.calls, 1, 'the cut answer is counted');
  assert.equal(measured.decisions.inputTokens, new TextEncoder().encode(body).length, 'every byte of the request as an input token');
});
