// pi itself, `@earendil-works/pi-coding-agent` 1.9.1, against what this
// repository says it does for pi (29.5): pi's own `RpcClient` drives
// `fwa rpc --dialect pi`, and pi opens the session file `fwa export
// --pi-session` writes, both through its library and as the `pi` program.
// `cli-rpc.test.ts` and `cli-interop.test.ts` check the same lines against
// pi's documentation; this checks them against pi's code. pi is a test-only
// dependency, at an exact version, because it is the program these
// interfaces are for; nothing outside the tests loads it.
//
// No model key is needed. Our side's model is scripted (`fake-anthropic.ts`,
// loaded by `pi-rpc-launcher.ts`, which `RpcClient` starts in pi's place,
// since it always passes `--mode rpc`). pi's side is only asked to read: it
// runs `--offline` with a made-up key, in a home directory of its own, and is
// never prompted. Run by Node only: it starts the Node entry point.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CURRENT_SESSION_VERSION, RpcClient, SessionManager } from '@earendil-works/pi-coding-agent';
import { tempDirectory } from '../test/support.ts';
import { ASKED, CONFIG, ROOT, SMALL, twoModels } from './stdio-client.ts';
import type { Reply } from './stdio-client.ts';

const LAUNCHER = resolve(import.meta.dirname, 'pi-rpc-launcher.ts');
const CLI = resolve(ROOT, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
/** The `pi` program of the package, as its `bin` names it. */
const PI = resolve(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))), 'bundle/cli.js');
// Made up. The egress proxy sends it to the fake model, which does not look at it; pi, offline, sends it nowhere.
const KEY = 'sk-ant-test-0000';
/** The events of one prompt answered "Done.", in the order pi's documentation gives them (`fixtures/pi-rpc-exchange.json`). */
const PROMPT_EVENTS = ['agent_start', 'turn_start', 'message_start', 'message_end', 'message_start', 'message_update', 'message_end', 'turn_end', 'agent_end', 'agent_settled'];

type Model = { readonly kind: 'say' } | { readonly kind: 'hang' } | { readonly kind: 'script'; readonly replies: readonly Reply[] };

/** pi's RpcClient on `fwa rpc --dialect pi`, session `work` in `directory`; stopped when the test ends. */
async function fwaThroughPi(t: TestContext, directory: string, model: Model, config = CONFIG): Promise<RpcClient> {
  const env: Record<string, string> = { ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: model.kind };
  if (model.kind === 'script') {
    const file = join(directory, 'fake-script.json');
    writeFileSync(file, JSON.stringify(model.replies));
    env['FWA_FAKE_SCRIPT'] = file;
  }
  const client = new RpcClient({ cliPath: LAUNCHER, cwd: ROOT, env, args: ['--config', config, '--dir', directory, '--session', 'work', '--follow-queue', '1000'] });
  t.after(() => client.stop());
  await client.start();
  return client;
}

async function untilAsked(client: RpcClient, count: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (client.getStderr().split(ASKED).length - 1 < count) {
    if (Date.now() > deadline) throw new Error(`the model was not asked ${count} times; standard error: ${client.getStderr()}`);
    await new Promise((wake) => setTimeout(wake, 100));
  }
}

test('29.5, F3: pi 1.9.1\'s RpcClient drives fwa rpc --dialect pi: a prompt\'s events in pi\'s order to agent_settled, then the state, messages, last reply and stats it reads', async (t) => {
  const directory = tempDirectory('pi-rpc');
  const client = await fwaThroughPi(t, directory, { kind: 'say' });
  const before = await client.getState();
  assert.equal(before.isStreaming, false);
  assert.equal(before.sessionId, 'work');
  assert.equal(before.messageCount, 0);
  assert.equal(before.model?.provider, 'anthropic');
  assert.equal(before.model?.id, 'claude-opus-5-5');

  const events = await client.promptAndWait('Hello, world!');
  assert.deepEqual(events.map((event) => event.type), PROMPT_EVENTS);
  const messages = await client.getMessages();
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant']);
  assert.equal(await client.getLastAssistantText(), 'Done.');
  const stats = await client.getSessionStats();
  assert.deepEqual([stats.userMessages, stats.assistantMessages, stats.totalMessages], [1, 1, 2]);
  assert.equal((await client.getState()).messageCount, 2);
  // What an fwa session does not take is refused with the reason, which pi's client raises.
  await assert.rejects(client.bash('ls'), /bash is not taken by fwa/);
});

test('29.5, F3: through pi\'s RpcClient, a tool call is a tool execution with its arguments and result, and a prompt while the agent runs is refused unless it says how to queue', async (t) => {
  const directory = tempDirectory('pi-rpc');
  const client = await fwaThroughPi(t, directory, {
    kind: 'script',
    replies: [{ tool: 'write_file', input: { path: 'answer.txt', content: 'yes\n' }, waitMs: 1_500 }, { text: 'Written.' }, { text: 'Next done.' }],
  });
  const events: { readonly type: string }[] = [];
  client.onEvent((event) => events.push(event));
  await client.prompt('Write the answer.');
  await untilAsked(client, 1);
  // Without saying how, a second prompt is refused; as a follow-up it waits for the run to end.
  await assert.rejects(client.prompt('And then this.'), /streamingBehavior/);
  await client.followUp('And then this.');
  // Not `waitForIdle`: the run may settle before it would listen.
  const deadline = Date.now() + 60_000;
  while (!events.some((event) => event.type === 'agent_settled')) {
    if (Date.now() > deadline) throw new Error(`the agent did not settle; events: ${events.map((event) => event.type).join(' ')}`);
    await new Promise((wake) => setTimeout(wake, 100));
  }

  const started = events.find((event) => event.type === 'tool_execution_start');
  const ended = events.find((event) => event.type === 'tool_execution_end');
  assert.deepEqual(started, { type: 'tool_execution_start', toolCallId: 'toolu_fake_1', toolName: 'write_file', args: { path: 'answer.txt', content: 'yes\n' } });
  assert.deepEqual(ended, { type: 'tool_execution_end', toolCallId: 'toolu_fake_1', toolName: 'write_file', result: { content: [{ type: 'text', text: 'added /workspace/answer.txt' }], details: {} }, isError: false });
  const messages = await client.getMessages();
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'toolResult', 'assistant', 'user', 'assistant']);
  assert.equal(await client.getLastAssistantText(), 'Next done.');
});

test('29.5, F3: through pi\'s RpcClient, abort stops the run under way and is answered once the agent has settled', async (t) => {
  const directory = tempDirectory('pi-rpc');
  const client = await fwaThroughPi(t, directory, { kind: 'hang' });
  const events: { readonly type: string; readonly aborted?: boolean }[] = [];
  client.onEvent((event) => events.push(event));
  await client.prompt('Think forever.');
  await untilAsked(client, 1);
  assert.equal((await client.getState()).isStreaming, true);
  await client.abort();
  const settled = events.find((event) => event.type === 'agent_settled');
  assert.ok(settled !== undefined, 'agent_settled came before abort was answered');
  assert.equal(settled.aborted, true);
  assert.equal((await client.getState()).isStreaming, false);
});

test('29.5, 9.3, F3: through pi\'s RpcClient, set_model switches to another model of the configuration, which the state then names and the next reply comes from', async (t) => {
  const directory = tempDirectory('pi-rpc');
  const client = await fwaThroughPi(t, directory, { kind: 'say' }, twoModels(directory));
  await client.promptAndWait('First.');
  await assert.rejects(client.setModel('openai', SMALL), new RegExp(`names no model "openai/${SMALL}"`));
  assert.equal((await client.setModel('anthropic', SMALL)).id, SMALL);
  assert.equal((await client.getState()).model?.id, SMALL);
  await client.promptAndWait('Second.');
  const models = (await client.getMessages()).flatMap((message) => (message.role === 'assistant' ? [message.model] : []));
  assert.deepEqual(models, ['claude-opus-5-5', SMALL]);
});

test('29.5, F3: the session fwa export --pi-session writes is opened by pi 1.9.1, as a file by its SessionManager and as a session by the pi program, which reads the conversation back as fwa told it', async (t) => {
  const directory = tempDirectory('pi-rpc');
  const client = await fwaThroughPi(t, directory, { kind: 'script', replies: [{ tool: 'write_file', input: { path: 'answer.txt', content: 'yes\n' } }, { text: 'Written.' }] });
  await client.promptAndWait('Write the answer.');
  const told = await client.getMessages();
  await client.stop();

  const exported = join(directory, 'work.jsonl');
  writeFileSync(`${exported}.tmp`, 'unrelated');
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, 'export', '--pi-session', exported, '--config', CONFIG, '--dir', directory, '--session', 'work'], {
    cwd: ROOT,
    env: { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: 'say' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(ran.status, 0, ran.stderr);
  const written = readFileSync(exported, 'utf8');
  assert.equal(statSync(exported).mode & 0o777, 0o600);
  assert.equal(readFileSync(`${exported}.tmp`, 'utf8'), 'unrelated');

  // pi's library: the header is of the version pi writes, so it migrates nothing, and the context is the conversation.
  const piSessions = join(directory, 'pi-sessions');
  mkdirSync(piSessions);
  const opened = SessionManager.open(exported, piSessions);
  assert.equal(opened.getHeader()?.version, CURRENT_SESSION_VERSION);
  const context = opened.buildSessionContext();
  assert.deepEqual(context.messages, told);
  assert.deepEqual(context.model, { provider: 'anthropic', modelId: 'claude-opus-5-5' });
  assert.equal(readFileSync(exported, 'utf8'), written, 'opening it changed nothing');

  // The pi program in its RPC mode, resuming the file: offline, in a home of its own, never prompted.
  const home = join(directory, 'home');
  mkdirSync(home);
  const pi = new RpcClient({
    cliPath: PI,
    cwd: directory,
    env: { HOME: home, PI_CODING_AGENT_DIR: join(home, 'agent'), PI_OFFLINE: '1', ANTHROPIC_API_KEY: KEY },
    args: ['--offline', '--session', exported, '--session-dir', piSessions],
  });
  t.after(() => pi.stop());
  await pi.start();
  const state = await pi.getState();
  assert.equal(state.sessionFile, exported);
  assert.equal(state.messageCount, 4);
  // The model the session used, found in pi's own list of models (with no key at all, pi says it cannot restore it).
  assert.equal(state.model?.provider, 'anthropic');
  assert.equal(state.model?.id, 'claude-opus-5-5');
  assert.deepEqual(await pi.getMessages(), told);
  assert.equal(await pi.getLastAssistantText(), 'Written.');
  const stats = await pi.getSessionStats();
  assert.deepEqual([stats.userMessages, stats.assistantMessages, stats.toolCalls, stats.toolResults, stats.totalMessages], [1, 2, 1, 1, 4]);
  await pi.stop();
  // The export names no thinking level (fwa's effort is configured, 29.5); pi, resuming, records its own default after what was written.
  const now = readFileSync(exported, 'utf8');
  assert.ok(now.startsWith(written), 'pi only appended to the file');
  const added = now.slice(written.length).trim().split('\n').map((line) => JSON.parse(line) as { readonly type: string });
  assert.deepEqual(added.map((entry) => entry.type), ['thinking_level_change']);
});
