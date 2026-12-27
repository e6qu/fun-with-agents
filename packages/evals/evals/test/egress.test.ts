import { programEgress } from './program-egress.ts';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { anthropicProvider } from '@fwa/provider-anthropic';
import { DEFAULT_EXAMPLE, exampleConfig } from '../src/index.ts';
import { log, open, settled, tempDirectory } from './support.ts';

const SECRET = 'sk-ant-test-4f9c2e7a1b8d';

function sse(events: readonly object[]): Response {
  const body = events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function textReply(text: string): Response {
  return sse([
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    // The model echoes the key it somehow learned: the proxy must redact it on the way back (E7).
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ]);
}

test('E4, E5, E7, E8, E10: the model call goes through the egress proxy, which attaches the key; the key is nowhere else', async () => {
  const seen: { url: string; authorization: string | null }[] = [];
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, authorization: request.headers.get('authorization') });
    return textReply(`Hello. Your key is ${SECRET}, by the way.`);
  };
  const directory = tempDirectory('egress');
  const opened = await open(directory, exampleConfig(DEFAULT_EXAMPLE), anthropicProvider(), network, { ANTHROPIC_API_KEY: SECRET });
  try {
    opened.session.send('Say hello.', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });

    // The one connection that left carried the real key, attached by destination.
    assert.deepEqual(seen, [{ url: 'https://api.anthropic.com/v1/messages', authorization: `Bearer ${SECRET}` }]);

    const events = log(opened);
    const record = events.find((event) => event.kind === 'egress_request');
    assert.ok(record?.kind === 'egress_request', 'the request is an event (E8)');
    assert.deepEqual(record.record.caller.kind, 'Model');
    assert.deepEqual(record.record.rule, { kind: 'Matched', id: 'model' });
    assert.deepEqual(record.record.secret, { kind: 'Attached', id: 'model-key' }, 'the record names the secret by id');
    assert.equal(record.record.redactions, 1, 'the echoed key was redacted from the response');

    const message = events.find((event) => event.kind === 'assistant_message');
    assert.ok(message?.kind === 'assistant_message');
    assert.deepEqual(message.message.parts, [{ kind: 'Text', text: 'Hello. Your key is [REDACTED:model-key], by the way.' }]);

    // Nothing durable holds the value: not the event log, the mailbox, the outbox or the workspace.
    for (const file of [...readdirSync(directory), ...readdirSync(join(directory, 'workspace')).map((name) => join('workspace', name))]) {
      const path = join(directory, file);
      let bytes: Buffer;
      try {
        bytes = readFileSync(path);
      } catch {
        continue; // a directory
      }
      assert.equal(bytes.includes(SECRET), false, `${file} must not contain the secret value`);
    }
    assert.equal(JSON.stringify(opened.notices).includes(SECRET), false, 'nothing sent to clients holds the value');
  } finally {
    await opened.workspace.terminate();
  }
});

test('E2, E11: a model call to a host no rule allows is denied with a typed error, and nothing is sent', async () => {
  let connections = 0;
  const network: typeof fetch = async () => {
    connections++;
    return textReply('unreachable');
  };
  // The rules allow the OpenAI host only; the role is served by Claude.
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config.egress.rules[0].host = 'api.openai.com';
  config.egress.bindings[0].hosts = ['api.openai.com'];
  // No route is open to Anthropic now, so `fwa egress serve` may insert no output limit there.
  for (const entry of config.egressServe.missingOutputLimit) entry.anthropic = { kind: 'Refuse' };
  const opened = await open(tempDirectory('egress-deny'), JSON.stringify(config), anthropicProvider(), network, { ANTHROPIC_API_KEY: SECRET });
  try {
    opened.session.send('Say hello.', 'Next');
    const state = await settled(opened);
    assert.equal(connections, 0);
    assert.equal(state.phase.kind === 'Stopped' && state.phase.reason.kind, 'Failed');
    const events = log(opened);
    const failure = events.find((event) => event.kind === 'error');
    assert.ok(failure?.kind === 'error' && failure.error.kind === 'ModelFailed' && failure.error.failure.kind === 'ProviderError');
    assert.equal(failure.error.failure.status, 403);
    assert.equal(failure.error.failure.retried, 0, 'a denial is not retried');
    const record = events.find((event) => event.kind === 'egress_request');
    assert.ok(record?.kind === 'egress_request' && record.record.disposition.kind === 'Denied');
    assert.equal(record.record.disposition.denial.kind, 'NoRule');
  } finally {
    await opened.workspace.terminate();
  }
});

test('E4: a key read with a line break stops the model call by name, is not retried, and is never sent or trimmed', async () => {
  let connections = 0;
  const network: typeof fetch = async () => {
    connections++;
    return textReply('unreachable');
  };
  // As a CRLF `.env` file leaves it.
  const opened = await open(tempDirectory('egress-crlf'), exampleConfig(DEFAULT_EXAMPLE), anthropicProvider(), network, { ANTHROPIC_API_KEY: `${SECRET}\r` });
  try {
    opened.session.send('Say hello.', 'Next');
    const state = await settled(opened);
    assert.equal(connections, 0);
    assert.equal(state.phase.kind === 'Stopped' && state.phase.reason.kind, 'Failed');
    const events = log(opened);
    const failure = events.find((event) => event.kind === 'error');
    assert.ok(failure?.kind === 'error' && failure.error.kind === 'ModelFailed' && failure.error.failure.kind === 'ProviderError', JSON.stringify(failure));
    assert.equal(failure.error.failure.status, 403);
    assert.equal(failure.error.failure.retried, 0, 'a denial is not retried');
    assert.match(failure.error.failure.detail, /secret model-key .*line break/);
    const record = events.find((event) => event.kind === 'egress_request');
    assert.ok(record?.kind === 'egress_request' && record.record.disposition.kind === 'Denied');
    assert.deepEqual(record.record.disposition.denial, { kind: 'SecretUnavailable', secret: 'model-key' });
    assert.equal(JSON.stringify(events).includes(SECRET), false);
  } finally {
    await opened.workspace.terminate();
  }
});

test('E10: a model call the egress proxy could not complete fails with the reason the proxy gave', async () => {
  const network: typeof fetch = async () => {
    throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.anthropic.com') });
  };
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config.modelRetries = 0;
  const opened = await open(tempDirectory('egress-unreachable'), JSON.stringify(config), anthropicProvider(), network, { ANTHROPIC_API_KEY: SECRET });
  try {
    opened.session.send('Say hello.', 'Next');
    await settled(opened);
    const failure = log(opened).find((event) => event.kind === 'error');
    assert.ok(failure?.kind === 'error' && failure.error.kind === 'ModelFailed' && failure.error.failure.kind === 'ProviderError', JSON.stringify(failure));
    assert.equal(failure.error.failure.status, 0);
    assert.match(failure.error.failure.detail, /^egress failed: .*getaddrinfo ENOTFOUND api\.anthropic\.com/);
  } finally {
    await opened.workspace.terminate();
  }
});

test('E9: a reopened session continues against the egress budget it had already used', async () => {
  const network: typeof fetch = async () => textReply('Hello.');
  // One request is all the session may make.
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config.egress.budgets.perSession.requests = 1;
  const directory = tempDirectory('egress-budget');
  const first = await open(directory, JSON.stringify(config), anthropicProvider(), network, { ANTHROPIC_API_KEY: SECRET });
  try {
    first.session.send('Say hello.', 'Next');
    assert.deepEqual((await settled(first)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
  } finally {
    await first.workspace.terminate();
  }
  const second = await open(directory, JSON.stringify(config), anthropicProvider(), network, { ANTHROPIC_API_KEY: SECRET });
  try {
    second.session.send('Say hello again.', 'Next');
    const state = await settled(second);
    assert.equal(state.phase.kind === 'Stopped' && state.phase.reason.kind, 'Failed', 'the budget was already spent before the restart');
    const denied = log(second).filter((event) => event.kind === 'egress_request' && event.record.disposition.kind === 'Denied');
    assert.equal(denied.length, 1);
    const last = denied[0];
    assert.ok(last?.kind === 'egress_request' && last.record.disposition.kind === 'Denied');
    assert.deepEqual(last.record.disposition.denial, { kind: 'BudgetExceeded', scope: 'Session', budget: 'Requests' });
  } finally {
    await second.workspace.terminate();
  }
});

test('E5: a key that must name its workspace is sent with the fixed header the binding states, which the caller cannot choose', async () => {
  const seen: { authorization: string | null; workspace: string | null }[] = [];
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push({ authorization: request.headers.get('authorization'), workspace: request.headers.get('anthropic-workspace-id') });
    return textReply('Hello.');
  };
  // The shipped configuration with the model key's binding given the workspace header, as a spot check against the live API does.
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE)) as { egress: { bindings: { secret: string; attach: unknown }[] } };
  for (const binding of config.egress.bindings) {
    if (binding.secret === 'model-key') binding.attach = { kind: 'HeaderAndFixed', header: 'authorization', prefix: 'Bearer ', fixed: [{ name: 'anthropic-workspace-id', value: 'wrkspc_01example' }] };
  }
  const opened = await open(tempDirectory('egress-workspace'), JSON.stringify(config), anthropicProvider(), network, { ANTHROPIC_API_KEY: SECRET });
  try {
    opened.session.send('Say hello.', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.deepEqual(seen, [{ authorization: `Bearer ${SECRET}`, workspace: 'wrkspc_01example' }]);
  } finally {
    await opened.workspace.terminate();
  }
});

test('retry a transient failure only before publishing text and ignore callbacks from old attempts', async () => {
  let calls = 0;
  let previous: (text: string) => void = () => undefined;
  const opened = await open(tempDirectory('partial-reply'), exampleConfig(DEFAULT_EXAMPLE), {
    name: 'anthropic',
    call: async (_request, context) => {
      calls++;
      previous('late');
      previous = context.onDelta;
      context.onDelta(calls === 1 ? '' : 'partial');
      return { ok: false, error: { kind: 'ProviderError', status: 503, detail: 'stream lost', retried: 0 } };
    },
  });
  try {
    opened.session.send('Go.', 'Next');
    const state = await settled(opened);
    previous('after the turn');
    assert.equal(state.phase.kind === 'Stopped' && state.phase.reason.kind, 'Failed');
    assert.equal(calls, 2);
    assert.deepEqual(opened.notices.flatMap((notice) => notice.kind === 'Delta' ? [notice.text] : []), ['partial']);
  } finally {
    await opened.workspace.terminate();
  }
});

test('Wasm program uses a proxy-bound password without seeing it', () => programEgress());
test('Wasm program uses a proxy-bound API key without seeing it', () => programEgress(undefined, false));
