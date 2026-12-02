// The user switches the main agent's model (9.3) through the client protocol:
// the choices are the models the configuration's roles name for the provider,
// the switch is an event in the log that replays when the session is opened
// again, and it changes the model alone, never the role's grants or sandbox.
// The session is a real one, with a scripted model.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { client } from '@fwa/codec';
import { none } from '@fwa/core';
import type { AgentEvent, ModelRequest } from '@fwa/core';
import { DEFAULT_EXAMPLE, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest, letGoOfSessionDirectory } from '@fwa/host-node/testing';
import { ClientService, MAIN_AGENT, NoticeFanout, channelCalls } from '@fwa/runtime';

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
