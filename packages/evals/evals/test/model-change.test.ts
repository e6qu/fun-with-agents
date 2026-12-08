// The user switches the main agent's model (9.3) through the client protocol:
// the choices are the models the configuration's roles name, of any provider
// the main agent's role may reach; the switch is an event in the log that
// replays when the session is opened again, and it changes the model (and its
// provider) alone, never the role's grants or sandbox. A change of provider is
// summarized by the old model, and the new one is sent none of the old one's
// reasoning. The session is a real one, with scripted models.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { client } from '@fwa/codec';
import { none, ok, textPayload, usageCost } from '@fwa/core';
import type { AgentEvent, ModelRequest, ProviderName } from '@fwa/core';
import type { ModelProvider } from '@fwa/ports';
import { DEFAULT_EXAMPLE, SCRIPTED_SUMMARY, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import type { Scripted } from '../src/index.ts';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest, letGoOfSessionDirectory } from '@fwa/host-node/testing';
import { ClientService, MAIN_AGENT, NoticeFanout, channelCalls, modelChoiceName } from '@fwa/runtime';

/** A model only for this test; the scripted provider answers whatever model is asked. */
const SMALL = 'test-model-small';

/** The example configuration, with one role that is not the root's on a second model of the same provider. */
function twoModels(): string {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE)) as { rootRole: string; roles: { name: string; tools: string[]; model: { model: string; effort: string; pricing: { inputPerMillion: number } } }[] };
  const other = config.roles.find((role) => role.name !== config.rootRole);
  if (other === undefined) throw new Error('the example configuration has one role');
  other.model = { ...other.model, model: SMALL, effort: 'low', pricing: { ...other.model.pricing, inputPerMillion: 1 } };
  return JSON.stringify(config);
}

type Opened = Awaited<ReturnType<typeof openNodeSession>>;

async function openScripted(directory: string, configText: string, fanout: NoticeFanout): Promise<{ readonly opened: Opened; readonly requests: readonly ModelRequest[] }> {
  const scripted = scriptedProvider('anthropic', [reply(say('One.')), reply(say('Two.'))], [reply(say('Two.'))]);
  const opened = await openNodeSession({
    host: hostUnderTest(),
    directory,
    session: 'test',
    configText,
    environment: {},
    fetch: () => Promise.reject(new Error('this test must not reach the network')),
    providers: [scripted.provider],
    telemetry: silentTelemetry,
    evaluation: none,
    notify: fanout.publish,
  });
  return { opened, requests: scripted.requests };
}

async function open(directory: string, configText: string, fanout: NoticeFanout): Promise<Opened> {
  return (await openScripted(directory, configText, fanout)).opened;
}

async function until(what: string, done: () => boolean): Promise<void> {
  const started = Date.now();
  while (!done()) {
    if (Date.now() - started > 30_000) throw new Error(`${what} did not happen`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function events(opened: Opened): readonly AgentEvent[] {
  return opened.session.read(MAIN_AGENT, 0, opened.session.logEnd(MAIN_AGENT));
}

/** Whether the turn of the `count`th user message has stopped. A switch summarizes the conversation for the new model, and that summary has its own stop. */
function turnStopped(opened: Opened, count: number): boolean {
  const log = events(opened);
  const said = log.flatMap((event, index) => (event.kind === 'user_message' ? [index] : []));
  const asked = said[count - 1];
  return said.length === count && asked !== undefined && log.slice(asked).some((event) => event.kind === 'stopped');
}

test('9.3, F2: the model is switched to one the configuration names; the switch replays on reopening and leaves the role, its tools and its sandbox as they were', { timeout: 120_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-model-change-'));
  const configText = twoModels();
  try {
    const fanout = new NoticeFanout();
    const { opened, requests } = await openScripted(directory, configText, fanout);
    try {
      const service = new ClientService(opened.session, fanout, { followQueueLimit: 1000, sandbox: opened.sandbox, signals: { kind: 'Files' } });
      const before = service.models();
      assert.deepEqual(before.choices.map((choice) => choice.model), ['claude-opus-5-5', SMALL]);
      assert.equal(before.current.model, 'claude-opus-5-5');

      const refused = service.changeModel('no-such-model');
      assert.equal(refused.ok, false);
      if (!refused.ok) {
        assert.equal(refused.error.kind, 'BadRequest');
        assert.match(refused.error.detail, /names no model "no-such-model".*"claude-opus-5-5", "test-model-small"/);
      }

      assert.equal(service.send({ text: 'First.', images: [], priority: 'Next', trace: none }).ok, true);
      await until('the first turn', () => turnStopped(opened, 1));
      const changed = service.changeModel(SMALL);
      assert.equal(changed.ok && changed.value.model, SMALL);
      await until('the switch', () => events(opened).some((event) => event.kind === 'epoch_start' && event.reason === 'ModelChanged'));
      assert.equal(opened.session.stateOf(MAIN_AGENT).model.model, SMALL);

      assert.equal(service.send({ text: 'Second.', images: [], priority: 'Next', trace: none }).ok, true);
      await until('the second turn', () => turnStopped(opened, 2));
      const calls = events(opened).flatMap((event) => (event.kind === 'model_call' && event.purpose === 'Turn' ? [event.model.model] : []));
      assert.deepEqual(calls, ['claude-opus-5-5', SMALL], 'the turn after the switch went to the chosen model');
      // The switch is the model's alone: the agent's role keeps its tools and instructions, and the session its sandbox.
      const [first, second] = requests.filter((request) => request.purpose === 'Turn');
      assert.ok(first !== undefined && second !== undefined);
      assert.equal(second.model.model, SMALL);
      assert.deepEqual(second.tools.map((tool) => tool.name), first.tools.map((tool) => tool.name));
      assert.equal(second.system, first.system);
      assert.deepEqual(service.info().sandbox, { kind: 'Own' });
    } finally {
      await opened.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }

    const again = await open(directory, configText, new NoticeFanout());
    try {
      assert.equal(again.session.stateOf(MAIN_AGENT).model.model, SMALL, 'the switch is in the log, and replays');
      assert.equal(again.session.modelChoices().current.model, SMALL);
    } finally {
      await again.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('9.3, F2: over a client channel, Models lists the choices and ChangeModel to a name the configuration lacks is refused with the reason', { timeout: 60_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-model-change-'));
  try {
    const fanout = new NoticeFanout();
    const opened = await open(directory, twoModels(), fanout);
    try {
      const replies: client.ChannelReply[] = [];
      const calls = channelCalls(
        new ClientService(opened.session, fanout, { followQueueLimit: 1000, sandbox: opened.sandbox, signals: { kind: 'Files' } }),
        async (sent) => {
          // Each reply goes over the wire as the codec writes it.
          replies.push(sent);
          assert.ok(client.channelReply.encode(sent).length > 0);
        },
        (cause) => {
          throw cause;
        },
      );
      calls.call({ kind: 'Models', id: 1 });
      calls.call({ kind: 'ChangeModel', id: 2, model: 'no-such-model' });
      await until('both answers', () => replies.length === 2);
      const models = replies.find((sent) => sent.kind === 'Answer' && sent.id === 1);
      assert.ok(models?.kind === 'Answer' && models.answer.kind === 'Models');
      if (models?.kind === 'Answer' && models.answer.kind === 'Models') assert.deepEqual(models.answer.models.choices.map((choice) => choice.model), ['claude-opus-5-5', SMALL]);
      const refused = replies.find((sent) => sent.kind !== 'Welcome' && sent.id === 2);
      assert.ok(refused?.kind === 'Refused' && refused.error.kind === 'BadRequest' && refused.error.detail.includes('no-such-model'));
      calls.closeAll();
    } finally {
      await opened.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// --- a change of provider (9.3) ---------------------------------------------------------------

/** The OpenAI model only these tests name, with prices of its own, so the switch's pricing shows. */
const OPENAI = 'gpt-test-model';
const OPENAI_PRICING = { inputPerMillion: 7_000_000, outputPerMillion: 11_000_000, cacheReadPerMillion: 0, cacheWritePerMillion: 0 };
const OPENAI_RULE = { host: 'api.openai.com', methods: ['POST'], pathPrefix: '/v1/responses' };

interface RawConfig {
  rootRole: string;
  roles: { name: string; model: { provider: string; model: string; pricing: object } }[];
  egress: { rules: object[]; bindings: object[] };
  secrets: { names: { id: string; variable: string }[] };
}

/**
 * The example configuration on Anthropic, with the implementer on an OpenAI model. `reach` says whether a rule
 * lets the root's role, and the implementer, send to api.openai.com, and whether a key is bound to them there:
 * 'Root' both, 'NoKey' the rule alone, 'None' neither. A rule for the implementer alone is refused at start (L4):
 * the root's role may start it, and a child reaches no more than its parent.
 */
function crossProvider(reach: 'Root' | 'NoKey' | 'None', extra: (config: RawConfig) => void = () => undefined): string {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE)) as RawConfig;
  const implementer = config.roles.find((role) => role.name === 'implementer');
  if (implementer === undefined) throw new Error('the example configuration has no implementer');
  implementer.model = { ...implementer.model, provider: 'openai', model: OPENAI, pricing: OPENAI_PRICING };
  if (reach !== 'None') config.egress.rules.push({ id: 'openai', roles: [config.rootRole, 'implementer'], ...OPENAI_RULE });
  if (reach === 'Root') {
    config.secrets.names.push({ id: 'openai-key', variable: 'OPENAI_API_KEY' });
    config.egress.bindings.push({ secret: 'openai-key', hosts: ['api.openai.com'], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: [config.rootRole, 'implementer'] });
  }
  extra(config);
  return JSON.stringify(config);
}

const THINKING = '{"type":"thinking","thinking":"Anthropic reasoning","signature":"sig-anthropic"}';

/** A scripted Anthropic model whose every answer starts with a thinking block, as Claude's do when it reasons. */
function thinkingAnthropic(scripted: Scripted): ModelProvider {
  return {
    name: 'anthropic',
    call: async (request, context) => {
      const answered = await scripted.provider.call(request, context);
      if (!answered.ok) return answered;
      return ok({ ...answered.value, parts: [{ kind: 'Reasoning', provider: 'anthropic', content: textPayload(THINKING) }, ...answered.value.parts] });
    },
  };
}

interface TwoVendors {
  readonly opened: Opened;
  readonly anthropic: readonly ModelRequest[];
  readonly openai: readonly ModelRequest[];
}

async function openTwoVendors(directory: string, configText: string, fanout: NoticeFanout): Promise<TwoVendors> {
  const anthropic = scriptedProvider('anthropic', [reply(say('One.'))], [reply(say('One again.'))]);
  const openai = scriptedProvider('openai', [reply(say('Two.'))], [reply(say('Two.')), reply(say('Three.'))]);
  const opened = await openNodeSession({
    host: hostUnderTest(),
    directory,
    session: 'test',
    configText,
    environment: {},
    fetch: () => Promise.reject(new Error('this test must not reach the network')),
    providers: [thinkingAnthropic(anthropic), openai.provider],
    telemetry: silentTelemetry,
    evaluation: none,
    notify: fanout.publish,
  });
  return { opened, anthropic: anthropic.requests, openai: openai.requests };
}

/** The providers of the reasoning parts a request replays. */
function reasoningIn(request: ModelRequest): readonly ProviderName[] {
  return request.items.flatMap((item) => (item.kind === 'Assistant' ? item.message.parts.flatMap((part) => (part.kind === 'Reasoning' ? [part.provider] : [])) : []));
}

function service(opened: Opened, fanout: NoticeFanout): ClientService {
  return new ClientService(opened.session, fanout, { followQueueLimit: 1000, sandbox: opened.sandbox, signals: { kind: 'Files' } });
}

test('9.3: the main agent is switched from Anthropic to OpenAI after a turn; Anthropic summarizes, OpenAI is sent the summary and no Anthropic reasoning, its prices apply, and the switch replays', { timeout: 120_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-model-change-'));
  const configText = crossProvider('Root');
  try {
    const fanout = new NoticeFanout();
    const { opened, anthropic, openai } = await openTwoVendors(directory, configText, fanout);
    try {
      const user = service(opened, fanout);
      const before = user.models();
      assert.deepEqual(before.choices.map((choice) => `${choice.provider}/${choice.model}`), ['anthropic/claude-opus-5-5', `openai/${OPENAI}`]);
      assert.equal(before.current.provider, 'anthropic');

      assert.equal(user.send({ text: 'First.', images: [], priority: 'Next', trace: none }).ok, true);
      await until('the first turn', () => turnStopped(opened, 1));
      const spentBefore = opened.session.stateOf(MAIN_AGENT).counters.spend;
      const changed = user.changeModel(OPENAI);
      assert.ok(changed.ok, 'a bare name only one provider has is enough');
      assert.equal(changed.value.provider, 'openai');
      await until('the switch', () => events(opened).some((event) => event.kind === 'epoch_start' && event.reason === 'ModelChanged'));
      const switched = events(opened).find((event) => event.kind === 'epoch_start' && event.reason === 'ModelChanged');
      assert.ok(switched?.kind === 'epoch_start');
      assert.deepEqual(switched.model, changed.value, 'the event carries the whole model: provider, name, limits and prices');
      assert.equal(switched.summary, SCRIPTED_SUMMARY);

      assert.equal(user.send({ text: 'Second.', images: [], priority: 'Next', trace: none }).ok, true);
      await until('the second turn', () => turnStopped(opened, 2));
      const calls = events(opened).flatMap((event) => (event.kind === 'model_call' ? [`${event.purpose} ${event.model.provider}/${event.model.model}`] : []));
      assert.deepEqual(calls, ['Turn anthropic/claude-opus-5-5', 'Summary anthropic/claude-opus-5-5', `Turn openai/${OPENAI}`], 'the old model summarizes, the new one takes the next turn');

      // The summary is the old vendor's work, over its own conversation: its reasoning goes back to it, and to no one else.
      const summary = anthropic.find((request) => request.purpose === 'Summary');
      assert.ok(summary !== undefined);
      assert.deepEqual(reasoningIn(summary), ['anthropic']);
      assert.equal(openai.length, 1, 'OpenAI is asked the one turn after the switch');
      const [next] = openai;
      assert.ok(next !== undefined);
      assert.equal(next.purpose, 'Turn');
      assert.equal(next.model.provider, 'openai');
      assert.deepEqual(reasoningIn(next), [], 'no Anthropic reasoning reaches OpenAI');
      assert.ok(!next.items.some((item) => item.kind === 'Assistant'), 'nothing the Anthropic model said is sent to OpenAI: it starts from the summary');
      assert.ok(next.items.some((item) => item.kind === 'Note' && item.text.includes(SCRIPTED_SUMMARY)), 'the summary is');
      assert.ok(next.items.some((item) => item.kind === 'User' && item.text === 'Second.'));

      // From the switch on, a call is priced at the new model's rates; the summary, the old model's work, at the old one's.
      const answered = events(opened).flatMap((event) => (event.kind === 'assistant_message' ? [event.message.usage] : []));
      const [summarized, turned] = answered.slice(-2);
      assert.ok(summarized !== undefined && turned !== undefined);
      assert.equal(opened.session.stateOf(MAIN_AGENT).counters.spend - spentBefore, usageCost(summarized, before.current.pricing) + usageCost(turned, changed.value.pricing));
      assert.notEqual(usageCost(turned, changed.value.pricing), usageCost(turned, before.current.pricing), 'the two models are priced apart');
    } finally {
      await opened.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }

    const reopening = new NoticeFanout();
    const again = await openTwoVendors(directory, configText, reopening);
    try {
      const model = again.opened.session.stateOf(MAIN_AGENT).model;
      assert.equal(`${model.provider}/${model.model}`, `openai/${OPENAI}`, 'the switch is in the log, and replays');
      assert.deepEqual(model.pricing, OPENAI_PRICING);
      assert.equal(again.opened.session.modelChoices().current.provider, 'openai');
      assert.equal(service(again.opened, reopening).send({ text: 'Third.', images: [], priority: 'Next', trace: none }).ok, true);
      await until('the turn after reopening', () => turnStopped(again.opened, 3));
      assert.equal(again.anthropic.length, 0, 'after reopening, Anthropic is not asked');
      const [reopened] = again.openai;
      assert.ok(reopened !== undefined && reopened.model.model === OPENAI);
      assert.deepEqual(reasoningIn(reopened), []);
    } finally {
      await again.opened.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("9.3: a model whose provider the main agent's role may not reach is not offered, and a switch to it is refused with the reason", { timeout: 60_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-model-change-'));
  try {
    const fanout = new NoticeFanout();
    const { opened, openai } = await openTwoVendors(directory, crossProvider('None'), fanout);
    try {
      const user = service(opened, fanout);
      assert.deepEqual(user.models().choices.map((choice) => `${choice.provider}/${choice.model}`), ['anthropic/claude-opus-5-5']);
      for (const name of [OPENAI, `openai/${OPENAI}`]) {
        const refused = user.changeModel(name);
        assert.equal(refused.ok, false);
        if (!refused.ok) assert.match(refused.error.detail, /is not offered: no egress rule lets role "lead" send to openai \(POST https:\/\/api\.openai\.com\/v1\/responses\)/);
      }
      assert.equal(opened.session.stateOf(MAIN_AGENT).model.provider, 'anthropic');
      assert.ok(!events(opened).some((event) => event.kind === 'epoch_start' && event.reason === 'ModelChanged'), 'nothing was switched');
      assert.equal(openai.length, 0);
    } finally {
      await opened.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("9.3: a model whose provider has no key bound for the main agent's role is not offered, and a switch to it is refused with the reason", { timeout: 60_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-model-change-'));
  try {
    const fanout = new NoticeFanout();
    const { opened, openai } = await openTwoVendors(directory, crossProvider('NoKey'), fanout);
    try {
      const user = service(opened, fanout);
      assert.deepEqual(user.models().choices.map((choice) => `${choice.provider}/${choice.model}`), ['anthropic/claude-opus-5-5']);
      const refused = user.changeModel(OPENAI);
      assert.equal(refused.ok, false);
      if (!refused.ok) assert.match(refused.error.detail, /is not offered: no secret is bound to role "lead" at api\.openai\.com, so a call to openai would carry no key/);
      assert.equal(opened.session.stateOf(MAIN_AGENT).model.provider, 'anthropic');
      assert.ok(!events(opened).some((event) => event.kind === 'epoch_start' && event.reason === 'ModelChanged'), 'nothing was switched');
      assert.equal(openai.length, 0);
    } finally {
      await opened.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('9.3: a model name two providers have is named provider/model; the bare name is refused as unclear, the qualified one is taken', { timeout: 60_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-model-change-'));
  const shared = 'shared-model';
  const configText = crossProvider('Root', (config) => {
    for (const role of config.roles) if (role.name === 'implementer' || role.name === 'reviewer') role.model = { ...role.model, model: shared };
  });
  try {
    const fanout = new NoticeFanout();
    const { opened } = await openTwoVendors(directory, configText, fanout);
    try {
      const user = service(opened, fanout);
      const { choices } = user.models();
      assert.deepEqual(choices.map((choice) => modelChoiceName(choices, choice)), ['claude-opus-5-5', `openai/${shared}`, `anthropic/${shared}`]);
      const unclear = user.changeModel(shared);
      assert.equal(unclear.ok, false);
      if (!unclear.ok) assert.match(unclear.error.detail, /is named for openai and anthropic: say which, as "openai\/shared-model" or "anthropic\/shared-model"/);
      const chosen = user.changeModel(`openai/${shared}`);
      assert.ok(chosen.ok && chosen.value.provider === 'openai' && chosen.value.model === shared);
      // Before the first turn there is nothing to summarize: the switch is at once.
      await until('the switch', () => opened.session.stateOf(MAIN_AGENT).model.provider === 'openai');
      assert.ok(user.changeModel('claude-opus-5-5').ok, 'a name only one provider has stays bare');
    } finally {
      await opened.workspace.terminate();
      letGoOfSessionDirectory(directory);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
