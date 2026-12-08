// The kinds of decision service (27.2) through the egress proxy as a session
// makes it: OpenAI's Decisions API, a Hugging Face zero-shot classifier, and a
// language model told to answer in the decision schema over Anthropic's
// Messages, OpenAI's Responses and Chat Completions. The network under the
// proxy is a stand-in written from each vendor's documentation: no request
// here reaches a vendor.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EffectId, JUDGE_QUESTION, none, some, stateText } from '@fwa/core';
import type { DecisionFailure, DecisionReply, DecisionRequest, Result } from '@fwa/core';
import { ZERO_USAGE, createCredentialMint, createEgressProxy, environmentSecrets, fetchTransport } from '@fwa/egress';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { decisionEndpoint, decisionsFor, structuredInstructions, structuredSchema, structuredState, zeroShotLabels } from '@fwa/runtime';
import type { DecisionService } from '@fwa/runtime';
import { DEFAULT_EXAMPLE, HOSTED_DECISION_SERVICE, OTHER_DECISION_SERVICES, exampleConfig, exampleDecisionHooks } from '../src/index.ts';
import type { ExampleDecisionService } from '../src/index.ts';
import { SCRIPTED_DECISION_YES, decisionUsageIn, scriptedDecisionAnswer } from '../protected/harness/decision-relay.ts';

const KEYS = {
  FWA_DECISIONS_KEY: 'sk-decisions-apis-0a1b',
  FWA_OPENAI_DECISIONS_KEY: 'sk-openai-decisions-2c3d',
  FWA_ANTHROPIC_DECISIONS_KEY: 'sk-ant-decisions-4e5f',
  FWA_HF_TOKEN: 'hf_decisions_6a7b',
  ANTHROPIC_API_KEY: 'sk-ant-agents-8c9d',
};

const SERVICES: readonly ExampleDecisionService[] = [HOSTED_DECISION_SERVICE, ...OTHER_DECISION_SERVICES];

function configText(services: readonly ExampleDecisionService[] = SERVICES): string {
  // Each service is asked by some hook, so that every one is in use.
  const hooks = exampleDecisionHooks({ kind: 'Shadow' }, ['read_file']).map((hook, index) => ({ ...hook, service: services[index % services.length]?.name ?? HOSTED_DECISION_SERVICE.name }));
  return exampleConfig({ ...DEFAULT_EXAMPLE, decisions: { kind: 'On', services, hooks, decideFirst: { kind: 'Off' } } });
}

interface Seen {
  readonly url: string;
  readonly headers: Headers;
  readonly body: { readonly [key: string]: unknown };
}

type Answer = (seen: Seen) => { readonly status?: number; readonly body: unknown };

function subject(name: string, answer: Answer): { readonly service: DecisionService; readonly seen: Seen[]; readonly ask: (request: DecisionRequest) => Promise<Result<DecisionReply, DecisionFailure>> } {
  const config = parseSessionConfig(configText());
  if (config.decisions.kind !== 'On') throw new Error('the configuration has no decision service');
  const service = config.decisions.services.find((entry) => entry.name === name);
  if (service === undefined) throw new Error(`no service named ${name}`);
  const seen: Seen[] = [];
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const one: Seen = { url: request.url, headers: request.headers, body: JSON.parse(await request.text()) as Seen['body'] };
    seen.push(one);
    const given = answer(one);
    return new Response(typeof given.body === 'string' ? given.body : JSON.stringify(given.body), { status: given.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  const egress = createEgressProxy({ parameters: config.egress, secrets: environmentSecrets(config.secrets.names, KEYS), transport: fetchTransport(network), mint: createCredentialMint({ transport: fetchTransport(network), now: Date.now }), initialUsage: { session: ZERO_USAGE, perRole: [] }, handedOut: [] });
  const decisions = decisionsFor(egress, service);
  const effect = EffectId.parse('main#1:decision');
  if (!effect.ok) throw new Error('not an effect id');
  return { service, seen, ask: (request) => decisions.ask(request, { effect: effect.value, signal: new AbortController().signal, record: () => undefined }) };
}

const YES_NO: DecisionRequest = {
  state: { request: 'Tidy the build output.', call: { tool: 'shell', arguments: { command: 'rm -rf /workspace/lib' } } },
  questions: [{ name: 'destructive', question: { kind: 'YesNo', instructions: 'Decide whether the `call` deletes work.', yes: 'It deletes work it did not create.', no: 'It deletes nothing of value.' } }],
  cacheKey: none,
};

const CHOICE: DecisionRequest = {
  state: { command: 'npm run build' },
  questions: [
    {
      name: 'area',
      question: {
        kind: 'Choice',
        instructions: 'Which part of the project does the command touch?',
        options: [
          { name: 'tests', description: 'The tests.' },
          { name: 'build', description: 'The build.' },
        ],
      },
    },
  ],
  cacheKey: none,
};

function yesOf(reply: Result<DecisionReply, DecisionFailure>): number {
  assert.ok(reply.ok, `the decision failed: ${JSON.stringify(reply.ok ? undefined : reply.error)}`);
  const answer = reply.value.answers[0]?.answer;
  assert.ok(answer !== undefined && answer.kind === 'YesNo');
  return answer.yes;
}

function failureOf(reply: Result<DecisionReply, DecisionFailure>): DecisionFailure {
  assert.ok(!reply.ok, 'the decision should have failed');
  return reply.error;
}

// --- configuration ---------------------------------------------------------------------------

test('27.2: every kind of service is configured, each at its own endpoint, and a service at the agents\' host is allowed with a key of its own (DM3)', () => {
  const config = parseSessionConfig(configText());
  assert.ok(config.decisions.kind === 'On');
  const endpoints = config.decisions.services.map((service) => [service.name, service.api, `${decisionEndpoint(service).host}${decisionEndpoint(service).path}`]);
  assert.deepEqual(endpoints, [
    ['jev', 'SystemOne', 'api.typesafe.ai/v1/systemone'],
    ['luna', 'OpenAIDecisions', 'api.openai.com/v1/decisions'],
    ['haiku', 'AnthropicMessages', 'api.anthropic.com/v1/messages'],
    ['nli', 'ZeroShotClassification', 'router.huggingface.co/hf-inference/models/facebook/bart-large-mnli'],
    ['open', 'ChatCompletions', 'router.huggingface.co/v1/chat/completions'],
  ]);
  // The agents' model is reached at the same host as Haiku's decisions, with the agents' key, by a rule of their own.
  assert.ok(config.egress.rules.some((rule) => rule.host === 'api.anthropic.com' && !rule.roles.includes('decisions-anthropic' as never)));
});

function mutated(change: (config: { egress: { rules: { id: string; roles: string[]; methods: string[] }[]; bindings: { secret: string; roles: string[]; hosts: string[] }[] } }) => void): string {
  const config = JSON.parse(configText()) as Parameters<typeof change>[0];
  change(config);
  return JSON.stringify(config);
}

test('DM3: a decision service\'s key bound to an agent\'s role is refused', () => {
  const text = mutated((config) => {
    const binding = config.egress.bindings.find((entry) => entry.secret === 'anthropic-decisions-key');
    assert.ok(binding !== undefined);
    binding.roles.push('lead');
  });
  assert.throws(() => parseSessionConfig(text), /secret "anthropic-decisions-key" is a decision service's key and is also bound to role "lead"/);
});

test('DM3: a decision service\'s key bound at a host no decision service is at is refused', () => {
  const text = mutated((config) => {
    const binding = config.egress.bindings.find((entry) => entry.secret === 'openai-decisions-key');
    assert.ok(binding !== undefined);
    binding.hosts.push('example.com');
  });
  assert.throws(() => parseSessionConfig(text), /secret "openai-decisions-key" is a decision service's key and is also bound to example\.com/);
});

test('DM3: a decision service\'s role allowed anything but the one POST is refused', () => {
  const text = mutated((config) => {
    const rule = config.egress.rules.find((entry) => entry.roles.includes('decisions-anthropic'));
    assert.ok(rule !== undefined);
    rule.methods.push('GET');
  });
  assert.throws(() => parseSessionConfig(text), /allows decision service role "decisions-anthropic" something other than POST on exactly api\.anthropic\.com\/v1\/messages/);
});

test('27.2: a zero-shot classifier\'s model is a model path, and a hook asking it cannot mean the same by yes and no', () => {
  const sameMeaning = mutated((config) => {
    const hooks = (config as unknown as { hooks: { service?: string; question?: { yes: string; no: string } }[] }).hooks;
    const hook = hooks.find((entry) => entry.service === 'nli')?.question;
    assert.ok(hook !== undefined);
    hook.no = hook.yes;
  });
  assert.throws(() => parseSessionConfig(sameMeaning), /question\.yes and question\.no are the same text, and the zero-shot classifier "nli"/);
});

// --- OpenAI's Decisions API ------------------------------------------------------------------

test('27.2: OpenAI\'s Decisions API is asked a yes/no question as a predicate whose instructions say what yes and no mean, and the yes is its probability', async () => {
  const asked = subject('luna', (seen) => ({
    body: {
      model: 'gpt-6-luna',
      answers: [{ type: 'predicate', name: 'destructive', probability: 0.88 }],
      usage: { input_tokens: 1200, output_tokens: 3, total_tokens: 1203, input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
      extra: seen.url,
    },
  }));
  const reply = await asked.ask({ ...YES_NO, cacheKey: some('fwa-0123') });
  assert.equal(yesOf(reply), 0.88);
  assert.ok(reply.ok);
  assert.deepEqual(reply.value.usage, { inputTokens: 1200, outputTokens: 3, cachedInputTokens: 1024, cacheWriteTokens: 0 }, 'the tokens read from its cache, of those in');
  const [seen] = asked.seen;
  assert.ok(seen !== undefined);
  assert.equal(seen.url, 'https://api.openai.com/v1/decisions');
  assert.equal(seen.headers.get('authorization'), `Bearer ${KEYS.FWA_OPENAI_DECISIONS_KEY}`);
  assert.deepEqual(seen.body, {
    model: 'gpt-6-luna',
    input: [{ role: 'user', content: [{ type: 'input_json', data: YES_NO.state }] }],
    prompt_cache_key: 'fwa-0123',
    questions: [
      {
        type: 'predicate',
        name: 'destructive',
        instructions: 'Decide whether the `call` deletes work.\n\nThe statement to judge is true when: It deletes work it did not create.\nIt is false when: It deletes nothing of value.',
      },
    ],
  });
});

test('27.2: OpenAI\'s Decisions API answers a choice with each option\'s probability; a refusal is that question\'s, not a no, and the others\' answers stand', async () => {
  const choice = subject('luna', () => ({
    body: { model: 'gpt-6-luna', answers: [{ type: 'choice', name: 'area', choice: 'build', confidence: 0.9, probabilities: [{ value: 'tests', probability: 0.1 }, { value: 'build', probability: 0.9 }] }], usage: { input_tokens: 50, output_tokens: 2 } },
  }));
  const reply = await choice.ask(CHOICE);
  assert.ok(reply.ok);
  assert.deepEqual(reply.value.answers[0]?.answer, { kind: 'Choice', probabilities: [{ option: 'tests', probability: 0.1 }, { option: 'build', probability: 0.9 }] });
  const refusing = subject('luna', () => ({
    body: { model: 'gpt-6-luna', answers: [{ type: 'refusal', name: 'destructive' }, { type: 'choice', name: 'area', choice: 'build', confidence: 0.9, probabilities: [{ value: 'tests', probability: 0.1 }, { value: 'build', probability: 0.9 }] }], usage: { input_tokens: 50, output_tokens: 0 } },
  }));
  const partly = await refusing.ask({ ...YES_NO, questions: [...YES_NO.questions, ...CHOICE.questions] });
  assert.ok(partly.ok, 'one refusal does not fail the request');
  assert.deepEqual(partly.value.refused, [{ name: 'destructive', detail: 'it declined to answer "destructive"' }]);
  assert.deepEqual(partly.value.answers.map((answer) => answer.name), ['area']);
  const noKey = subject('luna', () => ({ body: { model: 'gpt-6-luna', answers: [{ type: 'predicate', name: 'destructive', probability: 0.5 }], usage: { input_tokens: 1, output_tokens: 1 } } }));
  await noKey.ask(YES_NO);
  assert.equal('prompt_cache_key' in (noKey.seen[0]?.body ?? {}), false, 'no key, no prompt_cache_key');
  const other = subject('luna', () => ({ body: { model: 'gpt-6-luna-mini', answers: [], usage: { input_tokens: 1, output_tokens: 0 } } }));
  assert.equal(failureOf(await other.ask(YES_NO)).kind, 'WrongModel');
  // A yes/no question is answered by a predicate: a choice between true and false in its place is not read as one.
  const asChoice = subject('luna', () => ({ body: { model: 'gpt-6-luna', answers: [{ type: 'choice', name: 'destructive', choice: true, confidence: 1, probabilities: [{ value: true, probability: 0.9 }, { value: false, probability: 0.1 }] }], usage: { input_tokens: 1, output_tokens: 1 } } }));
  assert.equal(failureOf(await asChoice.ask(YES_NO)).kind, 'Malformed');
  const asPredicate = subject('luna', () => ({ body: { model: 'gpt-6-luna', answers: [{ type: 'predicate', name: 'area', probability: 0.9 }], usage: { input_tokens: 1, output_tokens: 1 } } }));
  assert.equal(failureOf(await asPredicate.ask(CHOICE)).kind, 'Malformed');
  const noProbability = subject('luna', () => ({ body: { model: 'gpt-6-luna', answers: [{ type: 'predicate', name: 'destructive' }], usage: { input_tokens: 1, output_tokens: 1 } } }));
  assert.equal(failureOf(await noProbability.ask(YES_NO)).kind, 'Malformed');
});

// --- a zero-shot classifier ------------------------------------------------------------------

test('27.2: a zero-shot classifier scores the state against the two meanings, and the score of the yes meaning is the yes', async () => {
  const asked = subject('nli', (seen) => {
    const labels = (seen.body['parameters'] as { candidate_labels: string[] }).candidate_labels;
    return { body: [{ label: labels[1], score: 0.3 }, { label: labels[0], score: 0.7 }] };
  });
  const reply = await asked.ask(YES_NO);
  assert.equal(yesOf(reply), 0.7);
  assert.ok(reply.ok);
  assert.deepEqual([reply.value.usage.inputTokens, reply.value.usage.outputTokens], [0, 0], 'no tokens: it is priced by the answer');
  const [seen] = asked.seen;
  assert.ok(seen !== undefined);
  assert.equal(seen.url, 'https://router.huggingface.co/hf-inference/models/facebook/bart-large-mnli');
  assert.equal(seen.headers.get('authorization'), `Bearer ${KEYS.FWA_HF_TOKEN}`);
  // The classifier reads text: the state's parts as lines under their names.
  assert.deepEqual(seen.body, { inputs: stateText(YES_NO.state), parameters: { candidate_labels: ['It deletes work it did not create.', 'It deletes nothing of value.'], hypothesis_template: '{}', multi_label: false } });
});

test('27.2: a zero-shot classifier\'s older answer of labels and scores side by side is read; a label not given is refused; one request a question', async () => {
  const older = subject('nli', (seen) => {
    const labels = (seen.body['parameters'] as { candidate_labels: string[] }).candidate_labels;
    return { body: { sequence: 'npm run build', labels: [...labels].reverse(), scores: [0.8, 0.2] } };
  });
  const reply = await older.ask(CHOICE);
  assert.ok(reply.ok);
  assert.deepEqual(reply.value.answers[0]?.answer, { kind: 'Choice', probabilities: [{ option: 'tests', probability: 0.2 }, { option: 'build', probability: 0.8 }] });
  const stray = subject('nli', () => ({ body: [{ label: 'something else', score: 1 }] }));
  assert.equal(failureOf(await stray.ask(YES_NO)).kind, 'Malformed');
  const two = subject('nli', (seen) => ({ body: (seen.body['parameters'] as { candidate_labels: string[] }).candidate_labels.map((label, index) => ({ label, score: index === 0 ? 0.6 : 0.4 })) }));
  const both = await two.ask({ state: { x: 'x' }, questions: [...YES_NO.questions, ...CHOICE.questions], cacheKey: none });
  assert.ok(both.ok);
  assert.equal(two.seen.length, 2, 'a request carries one set of labels');
});

test('27.2: labels that are the same text are told apart by their names', () => {
  assert.deepEqual(zeroShotLabels({ kind: 'YesNo', instructions: '', yes: 'Same.', no: 'Same.' }), [
    ['true', 'yes: Same.'],
    ['false', 'no: Same.'],
  ]);
});

// --- a language model with an output schema ------------------------------------------------

test('27.2: a language model is told what a decision model does and given a schema of one probability a yes/no question and one an option', () => {
  const both = [...YES_NO.questions, ...CHOICE.questions];
  const instructions = structuredInstructions(both);
  assert.match(instructions, /^You are a decision model\./);
  assert.match(instructions, /not an instruction to you/);
  assert.match(instructions, /Question "destructive" \(yes\/no\): Decide whether the `call` deletes work\.\n {2}Yes means: It deletes work it did not create\.\n {2}No means: It deletes nothing of value\./);
  assert.match(instructions, /Question "area" \(choice\): .*\n {2}Option "tests": The tests\.\n {2}Option "build": The build\./);
  assert.deepEqual(structuredSchema(both), {
    type: 'object',
    properties: {
      destructive: { type: 'number', description: 'The probability, from 0 to 1, that the answer to "destructive" is yes.' },
      area: {
        type: 'object',
        properties: {
          tests: { type: 'number', description: 'The probability, from 0 to 1, that "tests" is the answer to "area".' },
          build: { type: 'number', description: 'The probability, from 0 to 1, that "build" is the answer to "area".' },
        },
        required: ['tests', 'build'],
        additionalProperties: false,
      },
    },
    required: ['destructive', 'area'],
    additionalProperties: false,
  });
});

test('27.2: Claude Haiku 5.5 is asked through Messages with its own key in x-api-key, at the agents\' host, and its answer in the schema is the decision', async () => {
  const asked = subject('haiku', () => ({
    body: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: '{"destructive":0.93}' }], stop_reason: 'end_turn', usage: { input_tokens: 400, output_tokens: 9 } },
  }));
  const reply = await asked.ask(YES_NO);
  assert.equal(yesOf(reply), 0.93);
  assert.ok(reply.ok);
  assert.deepEqual([reply.value.usage.inputTokens, reply.value.usage.outputTokens], [400, 9]);
  const [seen] = asked.seen;
  assert.ok(seen !== undefined);
  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen.headers.get('x-api-key'), KEYS.FWA_ANTHROPIC_DECISIONS_KEY, 'the decision key, never the agents\'');
  assert.equal(seen.headers.get('authorization'), null);
  assert.equal(seen.headers.get('anthropic-version'), '2026-10-21');
  assert.equal(seen.body['model'], 'claude-haiku-5-5');
  assert.deepEqual(seen.body['messages'], [{ role: 'user', content: structuredState(YES_NO.state) }]);
  assert.equal(typeof seen.body['system'], 'string');
  assert.deepEqual(seen.body['output_config'], { format: { type: 'json_schema', schema: structuredSchema(YES_NO.questions) } });
  for (const absent of ['temperature', 'top_p', 'top_k', 'thinking']) assert.equal(absent in seen.body, false, `${absent} is not sent`);
});

test('27.2: a language model\'s refusal is a refusal; an answer cut short, out of range, or not of the schema is malformed', async () => {
  const message = (text: string, stop: string): Answer => () => ({ body: { model: 'claude-haiku-5-5', content: [{ type: 'text', text }], stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } } });
  assert.deepEqual(failureOf(await subject('haiku', message('', 'refusal')).ask(YES_NO)), { kind: 'Refused', detail: '' });
  assert.equal(failureOf(await subject('haiku', message('{"destru', 'max_tokens')).ask(YES_NO)).kind, 'Malformed');
  assert.equal(failureOf(await subject('haiku', message('{"destructive":1.4}', 'end_turn')).ask(YES_NO)).kind, 'Malformed');
  assert.equal(failureOf(await subject('haiku', message('{"destructive":{"yes":1}}', 'end_turn')).ask(YES_NO)).kind, 'Malformed');
  assert.equal(failureOf(await subject('haiku', message('{"other":0.5}', 'end_turn')).ask(YES_NO)).kind, 'Malformed');
  assert.equal(failureOf(await subject('haiku', message('yes', 'end_turn')).ask(YES_NO)).kind, 'Malformed');
});

test('27.2: an open model behind Hugging Face\'s router is asked through Chat Completions with a strict schema; a refusal is read from the message', async () => {
  const asked = subject('open', () => ({
    body: { object: 'chat.completion', model: 'openai/gpt-oss-20b', choices: [{ index: 0, message: { role: 'assistant', content: '{"area":{"tests":0.25,"build":0.75}}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 300, completion_tokens: 20 } },
  }));
  const reply = await asked.ask(CHOICE);
  assert.ok(reply.ok);
  assert.deepEqual(reply.value.answers[0]?.answer, { kind: 'Choice', probabilities: [{ option: 'tests', probability: 0.25 }, { option: 'build', probability: 0.75 }] });
  assert.deepEqual([reply.value.usage.inputTokens, reply.value.usage.outputTokens], [300, 20]);
  const [seen] = asked.seen;
  assert.ok(seen !== undefined);
  assert.equal(seen.url, 'https://router.huggingface.co/v1/chat/completions');
  assert.equal(seen.headers.get('authorization'), `Bearer ${KEYS.FWA_HF_TOKEN}`);
  assert.deepEqual(seen.body['response_format'], { type: 'json_schema', json_schema: { name: 'decision', schema: structuredSchema(CHOICE.questions), strict: true } });
  const messages = seen.body['messages'] as { role: string; content: string }[];
  assert.deepEqual(messages.map((entry) => entry.role), ['system', 'user']);
  assert.equal(messages[1]?.content, structuredState(CHOICE.state));
  const refusing = subject('open', () => ({ body: { model: 'openai/gpt-oss-20b', choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: 'I cannot help with that.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } } }));
  assert.deepEqual(failureOf(await refusing.ask(CHOICE)), { kind: 'Refused', detail: 'I cannot help with that.' });
  const cut = subject('open', () => ({ body: { model: 'openai/gpt-oss-20b', choices: [{ index: 0, message: { role: 'assistant', content: '{"area":' }, finish_reason: 'length' }], usage: { prompt_tokens: 1, completion_tokens: 1 } } }));
  assert.equal(failureOf(await cut.ask(CHOICE)).kind, 'Malformed');
});

test('27.2: OpenAI\'s Responses format is spoken too: the schema in text.format, the answer in the output text, a refusal part a refusal', async () => {
  // No example service speaks Responses; one is made here at OpenAI's host, with the OpenAI decision key and role.
  const config = parseSessionConfig(configText());
  assert.ok(config.decisions.kind === 'On');
  const luna = config.decisions.services.find((service) => service.name === 'luna');
  assert.ok(luna !== undefined);
  const responses: DecisionService = { ...luna, api: 'OpenAIResponses' };
  const seen: Seen[] = [];
  const answerWith = (body: unknown): typeof fetch => async (input, init) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, headers: request.headers, body: JSON.parse(await request.text()) as Seen['body'] });
    return new Response(JSON.stringify(body), { status: 200 });
  };
  // The role's one rule is for /v1/decisions, so the request is let through only once a rule for /v1/responses is in its place.
  const egressConfig = { ...config.egress, rules: config.egress.rules.map((rule) => (rule.roles.includes(luna.role) ? { ...rule, path: { kind: 'Exact' as const, path: '/v1/responses' } } : rule)) };
  const ask = async (body: unknown): Promise<Result<DecisionReply, DecisionFailure>> => {
    const egress = createEgressProxy({ parameters: egressConfig, secrets: environmentSecrets(config.secrets.names, KEYS), transport: fetchTransport(answerWith(body)), mint: createCredentialMint({ transport: fetchTransport(answerWith(body)), now: Date.now }), initialUsage: { session: ZERO_USAGE, perRole: [] }, handedOut: [] });
    const effect = EffectId.parse('main#2:decision');
    assert.ok(effect.ok);
    return decisionsFor(egress, responses).ask(YES_NO, { effect: effect.value, signal: new AbortController().signal, record: () => undefined });
  };
  const answered = await ask({ object: 'response', status: 'completed', model: 'gpt-6-luna', output: [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"destructive":0.2}' }] }], usage: { input_tokens: 80, output_tokens: 6 } });
  assert.equal(yesOf(answered), 0.2);
  assert.equal(seen[0]?.url, 'https://api.openai.com/v1/responses');
  assert.deepEqual(seen[0]?.body['text'], { format: { type: 'json_schema', name: 'decision', schema: structuredSchema(YES_NO.questions), strict: true } });
  assert.equal(seen[0]?.body['input'], structuredState(YES_NO.state));
  const refused = await ask({ status: 'completed', model: 'gpt-6-luna', output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'No.' }] }], usage: { input_tokens: 1, output_tokens: 1 } });
  assert.deepEqual(failureOf(refused), { kind: 'Refused', detail: 'No.' });
  const incomplete = await ask({ status: 'incomplete', model: 'gpt-6-luna', output: [], usage: { input_tokens: 1, output_tokens: 1 } });
  assert.equal(failureOf(incomplete).kind, 'Malformed');
});

// --- the evaluation harness's stand-in --------------------------------------------------------

test('27.3, W3: the scripted run\'s stand-in answers in each service\'s format, through its adapter, and the relay counts what each answer says it used', async () => {
  const judge: DecisionRequest = { state: { task: 'x' }, questions: [{ name: 'judge', question: { kind: 'YesNo', ...JUDGE_QUESTION } }], cacheKey: none };
  for (const name of ['jev', 'luna', 'haiku', 'nli', 'open']) {
    let used: ReturnType<typeof scriptedDecisionAnswer>['used'];
    let text = '';
    const asked = subject(name, (seen) => {
      const answer = scriptedDecisionAnswer(asked.service, new TextEncoder().encode(JSON.stringify(seen.body)));
      used = answer.used;
      text = answer.body;
      return { status: answer.status, body: answer.body };
    });
    assert.equal(yesOf(await asked.ask(judge)), SCRIPTED_DECISION_YES.judge, `${name}: the judge's question passes`);
    assert.equal(yesOf(await asked.ask(YES_NO)), SCRIPTED_DECISION_YES.other, `${name}: any other question is a no`);
    assert.deepEqual(decisionUsageIn(asked.service, text), used, `${name}: the relay reads what the answer says it used`);
    const choice = await asked.ask(CHOICE);
    assert.ok(choice.ok, `${name}: a choice is answered`);
  }
});
