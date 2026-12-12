// What every component says about its work (design 31): logs, spans and
// metrics in the OpenTelemetry data model, written as OTLP/JSON lines files,
// with the correlation ids and the W3C trace context carried across each
// boundary, read back by the client protocol and by the agent's own tools,
// and never holding a secret's value. Real sessions, servers and relays, with
// the scripted model or a scripted far end of the network.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CORRELATION, EffectId, RoleName, SIGNAL_COMPONENTS, attributeOf, formatTraceparent, none, some, textPayload } from '@fwa/core';
import type { EgressRequest, Option, Signal, SignalQuery, TraceContext } from '@fwa/core';
import { client, otlp, parseJson } from '@fwa/codec';
import { createCredentialMint, keepNowhere, environmentSecrets, fetchTransport, parseHttpsUrl, relayEgressProxy, relayHandler, signalRedactor } from '@fwa/egress';
import { readListed, readSignalDirectory, scanDirectory, silentTelemetry } from '@fwa/host-node';
import { startRelay } from '@fwa/host-node/relay';
import { anthropicProvider } from '@fwa/provider-anthropic';
import { MAIN_AGENT, RELAY_SECTIONS, consoleTelemetry, newSpanId, newTraceId, observed, observer, parseRelaySettings, relayObserver } from '@fwa/runtime';
import { DEFAULT_EXAMPLE, call, exampleConfig, exampleSections, reply, say, scriptedProvider, scriptedProviderByAgent } from '../src/index.ts';
import { TOKEN, answerTo, serve, welcomedChannel } from './server-support.ts';
import { open, settled, tempDirectory, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);

type Span = Extract<Signal, { kind: 'Span' }>;

/** Every signal of these kinds: as many as the client protocol gives at once, which is more than these tests write. */
function everything(kinds: SignalQuery['kinds']): SignalQuery {
  return { kinds, session: none, agent: none, component: none, level: none, since: none, until: none, limit: 10_000 };
}

function spansOf(signals: readonly Signal[]): readonly Span[] {
  return signals.flatMap((signal) => (signal.kind === 'Span' ? [signal] : []));
}

function text(signal: Signal, key: string): Option<string> {
  const value = attributeOf(signal.attributes, key);
  return value.kind === 'Some' ? some(String(value.value)) : none;
}

function byActor(signal: Signal, actor: string): boolean {
  const value = text(signal, CORRELATION.actor);
  return value.kind === 'Some' && value.value === actor;
}

function the<T>(found: T | undefined, what: string): T {
  if (found === undefined) throw new Error(`there is no ${what}`);
  return found;
}

/** Every text in every file under a directory, by file. */
function filesUnder(directory: string): readonly { readonly file: string; readonly text: string }[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);
      return { file, text: readFileSync(file, 'utf8') };
    });
}

const brief = {
  role: 'implementer',
  objective: 'Create /workspace/lib/greet.py with a function greet(name) returning "hello, <name>".',
  context: [{ kind: 'Note', text: 'The project is plain Python with no dependencies.' }],
  boundaries: { kind: 'WriteScope', paths: ['/workspace/lib'] },
  output: { kind: 'Text' },
  acceptance: [{ kind: 'Executable', name: 'nothing', language: 'Python', code: 'pass' }],
  step_cap: 4,
  budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
};

test('a session writes its logs, spans and metrics to its signal files, correlated and in one trace per turn, and its own tools read the same (OB1, OB2, OB3, 31)', async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'run_code', { code: 'return 6 * 7;' })),
      reply(call('m2', 'spawn', brief)),
      reply(call('m3', 'wait', { children: ['main.1'] })),
      reply(call('m4', 'self_traces', { limit: 200 }), call('m5', 'self_metrics', {})),
      reply(say('Done.')),
    ],
    'main.1': [reply(call('s1', 'write_file', { path: 'lib/greet.py', content: 'def greet(name):\n    return "hello, " + name\n' })), reply(say('Written.'))],
  });
  const directory = tempDirectory('signals-session');
  const opened = await open(directory, config, scripted.provider);
  try {
    opened.session.send('Work, with a helper.', 'Next');
    const state = await settled(opened, 90_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const signals = readSignalDirectory(join(directory, 'signals'), everything(['Log', 'Span', 'Metric']));
    assert.deepEqual(await opened.session.signals(everything(['Log', 'Span', 'Metric'])), signals, 'the session reads its signals from its files');

    // OB1: every signal names the session.
    for (const signal of signals) assert.deepEqual(text(signal, CORRELATION.session), some('test'), JSON.stringify(otlp.signal.encode(signal)));

    // OB2: the main agent's turn is a trace; its model calls, tool calls and program runs are spans in it.
    const spans = spansOf(signals);
    const turn = the(
      spans.find((span) => span.name === 'invoke_agent' && byActor(span, MAIN_AGENT)),
      "main agent's turn",
    );
    assert.deepEqual(turn.status, { kind: 'Ok' });
    const trace = turn.context.traceId;
    const inTurn = (span: Span): boolean => span.context.traceId === trace && span.parent.kind === 'Some' && span.parent.value === turn.context.spanId;
    const chats = spans.filter((span) => span.name.startsWith('chat ') && byActor(span, MAIN_AGENT));
    assert.equal(chats.length, 5);
    for (const chat of chats) {
      assert.ok(inTurn(chat));
      assert.equal(chat.spanKind, 'Client');
    }
    const tool = the(
      spans.find((span) => span.name === 'execute_tool self_traces'),
      'self_traces span',
    );
    assert.ok(inTurn(tool));
    assert.equal(text(tool, CORRELATION.toolCall).kind, 'Some', 'a tool call names its call');
    // `run_code` is a program run in the realm, a span of its own in the turn.
    const ran = the(
      spans.find((span) => span.name === 'execute_code JavaScript'),
      'program span',
    );
    assert.ok(inTurn(ran));
    assert.equal(text(ran, CORRELATION.realmRun).kind, 'Some', 'a program run names its run');
    // A child continues the span that spawned it, so the whole delegation is one trace.
    const child = the(
      spans.find((span) => span.name === 'invoke_agent' && byActor(span, 'main.1')),
      "child's turn",
    );
    assert.equal(child.context.traceId, trace);
    assert.deepEqual(child.parent, some(turn.context.spanId));

    // OB1: a log written in a turn is in its span, with the agent and the session's turn.
    const stopped = the(
      signals.find((signal) => signal.kind === 'Log' && signal.message === 'the agent stopped: Completed' && byActor(signal, MAIN_AGENT)),
      'stop log',
    );
    assert.ok(stopped.kind === 'Log' && stopped.trace.kind === 'Some' && stopped.trace.value.traceId === trace);
    assert.deepEqual(text(stopped, CORRELATION.turn), some('1'));

    // OB3: the metrics the design lists.
    const names = new Set(signals.flatMap((signal) => (signal.kind === 'Metric' ? [signal.name] : [])));
    for (const name of [
      'gen_ai.client.token.usage',
      'gen_ai.client.operation.duration',
      'fwa.cost',
      'fwa.tool.calls',
      'fwa.tool.duration',
      'fwa.realm.runs',
      'fwa.realm.duration',
      'fwa.budget.used',
      'fwa.budget.remaining',
      'fwa.mailbox.depth',
      'process.memory.usage',
    ]) {
      assert.ok(names.has(name), `the metric ${name} is written`);
    }
    const outcomes = signals.flatMap((signal) => (signal.kind === 'Metric' && signal.name === 'fwa.tool.calls' ? [text(signal, 'fwa.outcome')] : []));
    assert.ok(outcomes.every((outcome) => outcome.kind === 'Some'), 'tool calls are counted by outcome');

    // 31: `self_traces` and `self_metrics` read the same signals the files hold.
    const [traced, metered] = toolResults(the(scripted.requestsOf(MAIN_AGENT)[4], 'fifth request').items).slice(-2);
    const read = parseJson(client.signalList, `{"signals":${the(traced, 'self_traces result').slice('Ok: '.length)}}`);
    assert.ok(read.ok);
    const written = new Set(spans.map((span) => span.context.spanId));
    assert.ok(read.value.signals.length > 0);
    for (const span of read.value.signals) assert.ok(span.kind === 'Span' && written.has(span.context.spanId), 'each span self_traces gives is in the files');
    const metrics = (JSON.parse(the(metered, 'self_metrics result').slice('Ok: '.length)) as { metrics: { name: string; count: number }[] }).metrics;
    // The program run before it is in its sums; the tool calls it is made in are not yet.
    const runs = metrics.find((metric) => metric.name === 'fwa.realm.runs');
    assert.ok(runs !== undefined && runs.count > 0, 'self_metrics sums the program runs the files count');
  } finally {
    await opened.workspace.terminate();
  }
});

const node = {
  context: [{ kind: 'Note', text: 'Part of a two-stage job.' }],
  acceptance: [{ kind: 'ModelJudged', name: 'done', criterion: 'The step is complete.' }],
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
  boundaries: { kind: 'ReadOnly' },
  output: { kind: 'Text' },
  role: 'reader',
};

const twoStages = {
  nodes: [
    { ...node, id: 'plan', objective: 'Say what to check.' },
    { ...node, id: 'check', objective: 'Check it.', inputs: ['plan'] },
  ],
  edges: [{ from: 'plan', to: 'check', input: 'plan' }],
  inputs: [],
  results: ['check'],
  on_failure: 'cancel_running',
  concurrency: 1,
  budget: { tokens: 100000, spend_micro_usd: 2500000, wall_ms: 300000 },
};

test("a workflow's node agents continue the trace of the turn that started the workflow (OB2)", async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [reply(call('m1', 'spawn_workflow', twoStages)), reply(call('m2', 'wait', { children: ['main.w1'] })), reply(say('The workflow finished.'))],
    'main.w1.plan': [reply(say('Check the readme.'))],
    'main.w1.check': [reply(say('The readme is fine.'))],
  });
  const directory = tempDirectory('signals-workflow');
  const opened = await open(directory, config, scripted.provider);
  try {
    opened.session.send('Run the check as a workflow.', 'Next');
    assert.deepEqual((await settled(opened, 120_000)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const spans = spansOf(readSignalDirectory(join(directory, 'signals'), everything(['Span'])));
    const turns = spans.filter((span) => span.name === 'invoke_agent');
    const main = the(
      turns.find((span) => byActor(span, MAIN_AGENT)),
      "main agent's turn",
    );
    for (const id of ['main.w1.plan', 'main.w1.check']) {
      const nodeTurn = the(
        turns.find((span) => byActor(span, id)),
        `turn of ${id}`,
      );
      assert.equal(nodeTurn.context.traceId, main.context.traceId, `${id} is in the trace of the turn that started its workflow`);
      assert.equal(nodeTurn.parent.kind, 'Some');
    }
  } finally {
    await opened.workspace.terminate();
  }
});

test('a model adapter that throws ends its call\'s span as an error, with what it threw: no span of an effect is left open (OB2, OB3)', async () => {
  const scripted = scriptedProvider('anthropic', [reply(say('Done.'))]);
  let threw = false;
  const breaking: typeof scripted.provider = {
    name: scripted.provider.name,
    call: async (request, context) => {
      if (threw) return scripted.provider.call(request, context);
      threw = true;
      throw new Error('the adapter broke');
    },
  };
  const directory = tempDirectory('signals-thrown');
  const opened = await open(directory, config, breaking);
  try {
    opened.session.send('Hello.', 'Next');
    await settled(opened);
    assert.ok(threw, 'the adapter was called and threw');
    const chats = spansOf(await opened.session.signals(everything(['Span']))).filter((span) => span.name.startsWith('chat ') && byActor(span, MAIN_AGENT));
    assert.ok(
      chats.some((span) => span.status.kind === 'Error' && span.status.message === 'the adapter broke'),
      `the failed call has a span that ended with its error: ${JSON.stringify(chats.map((span) => span.status))}`,
    );
  } finally {
    await opened.workspace.terminate();
  }
});

test('an import and a rewind are spans of the session, and a refused rewind is an error that says why (31, OB2, PJ1, PJ6)', async () => {
  const scripted = scriptedProvider('anthropic', [reply(call('a1', 'write_file', { path: 'a.txt', content: 'one\n' })), reply(say('Written.'))]);
  const directory = tempDirectory('signals-project');
  const source = tempDirectory('signals-project-source');
  writeFileSync(join(source, 'README.md'), 'hello\n');
  const opened = await open(directory, exampleConfig({ ...DEFAULT_EXAMPLE, turnSnapshots: { kind: 'EachTurn' } }), scripted.provider);
  try {
    const scan = scanDirectory(source, { maxFiles: 100, maxFileBytes: 1_000_000, maxTotalBytes: 1_000_000 }, []);
    assert.ok(scan.ok);
    const { root, entries, digest, bytes } = scan.value;
    assert.ok((await opened.session.project.importFiles({ source: root, entries, digest, bytes, read: async (path) => readListed(root, path) })).ok);
    opened.session.send('Write a file.', 'Next');
    assert.deepEqual((await settled(opened)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.deepEqual(await opened.session.project.rewind(9), { ok: false, error: 'there is no turn 9; `fwa turns` lists them' });
    assert.ok((await opened.session.project.rewind(1)).ok);

    const spans = spansOf(readSignalDirectory(join(directory, 'signals'), everything(['Span'])));
    const imported = the(
      spans.find((span) => span.name === 'import'),
      'import span',
    );
    assert.deepEqual(imported.status, { kind: 'Ok' });
    assert.deepEqual(attributeOf(imported.attributes, 'fwa.import.files'), some(1));
    assert.deepEqual(text(imported, CORRELATION.session), some('test'));
    const rewinds = spans.filter((span) => span.name === 'rewind');
    assert.deepEqual(
      rewinds.map((span) => [span.status, attributeOf(span.attributes, 'fwa.rewind.turn')]),
      [
        [{ kind: 'Error', message: 'there is no turn 9; `fwa turns` lists them' }, some(9)],
        [{ kind: 'Ok' }, some(1)],
      ],
    );
  } finally {
    await opened.workspace.terminate();
  }
});

test('a client request\'s trace context is the trace of the turn it starts, over HTTP and over the WebSocket, and both read the signals back (OB2, OB6)', async () => {
  const scripted = scriptedProvider('anthropic', [reply(say('One.')), reply(say('Two.'))]);
  const served = await serve('signals-client', scripted.provider);
  try {
    const auth = { authorization: `Bearer ${TOKEN}` };
    const byHeader: TraceContext = { traceId: newTraceId(), spanId: newSpanId(), sampled: true };
    const sent = await fetch(`${served.base}/v3/messages`, {
      method: 'POST',
      headers: { ...auth, traceparent: formatTraceparent(byHeader) },
      body: client.sendRequest.encode({ text: 'Say one.', images: [], priority: 'Next', trace: none }),
    });
    assert.equal(sent.status, 204);
    await settled(served.opened);

    const turns = async (read: () => Promise<readonly Signal[]>): Promise<readonly Span[]> => spansOf(await read()).filter((span) => span.name === 'invoke_agent');
    const overHttp = async (): Promise<readonly Signal[]> => {
      const response = await fetch(`${served.base}/v3/signals`, { method: 'POST', headers: auth, body: client.signalQuery.encode({ ...everything(['Span']), agent: some(MAIN_AGENT) }) });
      assert.equal(response.status, 200);
      const list = parseJson(client.signalList, await response.text());
      assert.ok(list.ok);
      return list.value.signals;
    };
    const first = the((await turns(overHttp))[0], 'first turn');
    assert.equal(first.context.traceId, byHeader.traceId);
    assert.deepEqual(first.parent, some(byHeader.spanId));

    // Over the WebSocket the trace is the message's own field.
    const byField: TraceContext = { traceId: newTraceId(), spanId: newSpanId(), sampled: true };
    const { channel } = await welcomedChannel(served.channel);
    channel.send({ kind: 'Send', id: 1, request: { text: 'Say two.', images: [], priority: 'Next', trace: some(formatTraceparent(byField)) } });
    assert.deepEqual(await answerTo(channel, 1), { kind: 'Answer', id: 1, answer: { kind: 'Sent' } });
    for (const started = Date.now(); spansOf(await served.opened.session.signals(everything(['Span']))).filter((span) => span.name === 'invoke_agent').length < 2; ) {
      if (Date.now() - started > 30_000) throw new Error('the second turn did not end');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    channel.send({ kind: 'Signals', id: 2, query: { ...everything(['Span']), agent: some(MAIN_AGENT) } });
    const answer = await answerTo(channel, 2);
    assert.ok(answer.kind === 'Answer' && answer.answer.kind === 'Signals');
    const second = the(
      spansOf(answer.answer.list.signals).filter((span) => span.name === 'invoke_agent')[1],
      'second turn',
    );
    assert.equal(second.context.traceId, byField.traceId);
    assert.deepEqual(second.parent, some(byField.spanId));

    // A trace that is not a traceparent is the client's mistake, said as one.
    const refused = await fetch(`${served.base}/v3/messages`, { method: 'POST', headers: auth, body: client.sendRequest.encode({ text: 'x', images: [], priority: 'Next', trace: some('not-a-traceparent') }) });
    assert.equal(refused.status, 400);
  } finally {
    await served.close();
  }
});

const SECRET = 'sk-ant-signals-4f9c2e7a1b8d';

function sse(answer: string): Response {
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test("no signal a session writes holds a bound secret's value, whichever component wrote it (OB5)", async () => {
  // The far end echoes the key; every component is also made to write it, in each place a signal has text.
  const network: typeof fetch = async () => sse(`Your key is ${SECRET}.`);
  const directory = tempDirectory('signals-secret');
  const opened = await open(directory, config, anthropicProvider(), network, { ANTHROPIC_API_KEY: SECRET });
  try {
    opened.session.send('Say hello.', 'Next');
    await settled(opened);
    for (const component of SIGNAL_COMPONENTS) {
      const view = opened.signals.observer(component).with([[`key.${SECRET}`, SECRET]]);
      view.error(`the key is ${SECRET}`);
      view.start(`span ${SECRET}`, 'Internal', [['fwa.value', SECRET]]).end({ kind: 'Error', message: `failed with ${SECRET}` });
      view.count(`count.${SECRET}`, `{${SECRET}}`, 1, [['fwa.value', SECRET]]);
    }
    const files = filesUnder(join(directory, 'signals'));
    assert.ok(files.length >= 3, 'logs, traces and metrics were written');
    for (const { file, text: content } of files) assert.equal(content.includes(SECRET), false, `${file} holds the secret`);
    // What was written is there, with the secret's marker in its place.
    assert.ok(files.some(({ text: content }) => content.includes('the key is [REDACTED:model-key]')));
    // The egress request made for the model call is a span and is counted (OB3).
    const signals = readSignalDirectory(join(directory, 'signals'), everything(['Span', 'Metric']));
    assert.ok(spansOf(signals).some((span) => span.name === 'POST' && span.spanKind === 'Client' && span.component === 'egress'));
    assert.ok(signals.some((signal) => signal.kind === 'Metric' && signal.name === 'fwa.egress.requests'));
  } finally {
    await opened.workspace.terminate();
  }
});

const APP = 'http://127.0.0.1:4410';
const RELAY_TOKEN = 'relay-signals-token-0123456789abcdef012345';
const browserConfig = { kind: 'Browser', appOrigin: APP, sandboxOrigin: 'http://127.0.0.1:4411', modelAccess: { kind: 'relay', origin: 'http://127.0.0.1:4412' } } as const;

function modelRequest(urlText: string): EgressRequest {
  const effect = EffectId.parse('main#3');
  const role = RoleName.parse('lead');
  const url = parseHttpsUrl(urlText);
  if (!effect.ok || !role.ok || !url.ok) throw new Error('the request does not parse');
  return { caller: { kind: 'Tool', effect: effect.value }, role: role.value, method: 'POST', url: url.value, headers: [], body: { kind: 'Body', payload: textPayload('{}') } };
}

/** The far end of a relay: it answers with the key it was sent, which the relay redacts on the way back. */
const echoing: typeof fetch = async (input, init) => {
  const sent = new Request(input, init);
  return new Response(`echo ${sent.headers.get('authorization') ?? ''}`, { status: 200, headers: { 'content-type': 'text/plain' } });
};

test("a relay's signals continue the caller's trace and hold no secret's value, in its files and on a Worker's console (OB2, OB5)", async () => {
  const relayText = exampleSections({ ...DEFAULT_EXAMPLE, browser: browserConfig }, RELAY_SECTIONS);
  const settings = parseRelaySettings(relayText);
  assert.ok(settings.ok);
  const caller: TraceContext = { traceId: newTraceId(), spanId: newSpanId(), sampled: true };
  const through = (fetchRelay: (request: Request) => Promise<Response>, origin: string, url = 'https://api.anthropic.com/v1/messages'): Promise<unknown> =>
    relayEgressProxy({
      relay: origin,
      token: () => RELAY_TOKEN,
      // What a browser does: the page's origin is stated by the browser.
      fetch: (input, init) => {
        const request = new Request(input, init);
        request.headers.set('origin', APP);
        return fetchRelay(request);
      },
      parameters: settings.value.egress,
      initialUsage: { session: { requests: 0, bytes: 0, spend: 0 }, perRole: [] },
      handedOut: [],
      now: () => 0,
      traceparent: () => some(formatTraceparent(caller)),
    }).request(modelRequest(url), new AbortController().signal);

  // `fwa relay`: a process of its own, with signal files.
  const base = tempDirectory('signals-relay');
  const running = await startRelay({
    configText: relayText,
    environment: { ANTHROPIC_API_KEY: SECRET },
    fetch: echoing,
    host: '127.0.0.1',
    port: 0,
    token: RELAY_TOKEN,
    maxRequestBytes: 100_000,
    maxConcurrent: 2,
    base,
    also: silentTelemetry,
    now: Date.now,
    version: 'test',
  });
  try {
    const outcome = await through((request) => fetch(request), `http://127.0.0.1:${running.port}`);
    assert.ok(typeof outcome === 'object' && outcome !== null && 'kind' in outcome && outcome.kind === 'Responded');
    const hop = the(
      spansOf(readSignalDirectory(join(base, 'signals'), everything(['Span']))).find((span) => span.component === 'relay' && span.name === 'POST'),
      'relay hop',
    );
    assert.equal(hop.context.traceId, caller.traceId, "the hop is in the caller's trace");
    assert.deepEqual(hop.parent, some(caller.spanId));
    for (const { file, text: content } of filesUnder(join(base, 'signals'))) assert.equal(content.includes(SECRET), false, `${file} holds the secret`);
  } finally {
    await running.close();
  }

  // A Cloudflare egress Worker: the same relay, with its signals on the console, redacted by its secrets.
  const lines: string[] = [];
  const console = { log: (line: string) => lines.push(line), warn: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
  const secrets = environmentSecrets(settings.value.secrets.names, { ANTHROPIC_API_KEY: SECRET });
  const redact = await signalRedactor(
    settings.value.secrets.names.map((name) => name.id),
    secrets,
  );
  const telemetry = observed(consoleTelemetry(console, 1), settings.value.observability, redact);
  const worker = await relayHandler({
    parameters: settings.value.egress,
    secrets,
    transport: fetchTransport(echoing),
    mint: createCredentialMint({ transport: fetchTransport(echoing), now: Date.now, keep: keepNowhere }),
    appOrigin: APP,
    token: RELAY_TOKEN,
    maxRequestBytes: 100_000,
    maxConcurrent: 2,
    observe: relayObserver(observer(telemetry, 'relay', Date.now)),
  });
  // One allowed call, and one the Worker's rules deny: its warning is a log line on the console.
  await through((request) => worker(request), 'https://egress.example');
  await through((request) => worker(request), 'https://egress.example', `https://elsewhere.example/${SECRET}`);
  assert.ok(lines.some((line) => line.includes('egress denied')), 'the denial is logged');
  telemetry.emit({ kind: 'Log', component: 'relay', timeMs: Date.now(), level: 'warn', message: `a value ${SECRET}`, attributes: [], trace: none });
  assert.ok(lines.length >= 3);
  for (const line of lines) {
    assert.equal(line.includes(SECRET), false, line);
    // Each line has the fields of the files' signals: it reads back as one.
    assert.ok(otlp.signal.read(JSON.parse(line), '$').ok, line);
  }
  const span = lines.map((line) => otlp.signal.read(JSON.parse(line), '$')).find((read) => read.ok && read.value.kind === 'Span');
  assert.ok(span?.ok && span.value.kind === 'Span' && span.value.context.traceId === caller.traceId);
});
