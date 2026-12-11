// `fwa acp` (29.5, F3) driven by the client of the official Agent Client
// Protocol library, `@agentclientprotocol/sdk` 2.14.0, as an editor built on
// it would drive it. `cli-acp.test.ts` writes the protocol by hand; this
// checks that a client we did not write reads what `fwa acp` writes the way
// we meant, through the library's own parsing and session helpers. The
// library is a test-only dependency, at an exact version, because it is the
// protocol's reference implementation; nothing outside the tests loads it.
// The model is scripted (`fake-anthropic.ts`). Run by Node only: `fwa acp` is
// Node only.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { PROTOCOL_VERSION, RequestError, client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import type { ClientContext, SessionNotification, SessionUpdate } from '@agentclientprotocol/sdk';
import { tempDirectory } from '../test/support.ts';
import { ASKED, CONFIG, ROOT } from './stdio-client.ts';
import type { FakeModel } from './stdio-client.ts';

const CLI = resolve(ROOT, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
const CWD = '/home/user/project';

interface Agent {
  /** Runs `op` on a connection to the agent, as the library's client; what the agent asked the editor is in `asked`. */
  readonly connect: <T>(op: (context: ClientContext) => Promise<T>) => Promise<T>;
  /** Every `session/update` the agent sent, in order. */
  readonly updates: SessionNotification[];
  /** Every request the agent made of the editor: this agent promises to make none. */
  readonly asked: string[];
  readonly untilStderr: (text: string) => Promise<void>;
  /** Ends the agent's standard input, as an editor that is done does: closing the library's connection leaves it open. */
  readonly close: () => Promise<number | null>;
}

/** Starts `fwa acp` with the scripted model; it is ended when the test ends. */
function startAgent(t: TestContext, sessions: string, model: FakeModel): Agent {
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: 'sk-ant-test-0000', FWA_FAKE_MODEL: model.kind };
  if (model.kind === 'script') {
    const file = join(model.directory, 'fake-script.json');
    writeFileSync(file, JSON.stringify(model.replies));
    env['FWA_FAKE_SCRIPT'] = file;
  }
  const child = spawn(process.execPath, ['--import', FAKE, CLI, 'acp', '--config', CONFIG, '--dir', sessions, '--follow-queue', '1000'], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => (stderr += chunk));
  const ended = new Promise<number | null>((done) => child.once('close', (code) => done(code)));
  const updates: SessionNotification[] = [];
  const asked: string[] = [];
  const app = client({ name: 'acp-sdk-test' })
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params);
    })
    .onRequest('*', ({ method }) => {
      asked.push(method);
      throw RequestError.methodNotFound(method);
    });
  const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
  return {
    connect: (op) => app.connectWith(stream, op),
    updates,
    asked,
    untilStderr: async (text) => {
      const deadline = Date.now() + 60_000;
      while (!stderr.includes(text)) {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`standard error never held ${JSON.stringify(text)}; it had: ${stderr}`);
        await new Promise((wake) => setTimeout(wake, 100));
      }
    },
    close: () => {
      child.stdin.end();
      return ended;
    },
  };
}

async function initialize(context: ClientContext): Promise<void> {
  const answered = await context.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } });
  assert.equal(answered.protocolVersion, PROTOCOL_VERSION);
  assert.equal(answered.agentCapabilities?.loadSession, true);
  assert.deepEqual(answered.authMethods, []);
}

function of<Kind extends SessionUpdate['sessionUpdate']>(updates: readonly SessionNotification[], kind: Kind): Extract<SessionUpdate, { sessionUpdate: Kind }>[] {
  return updates.flatMap((notification) => (notification.update.sessionUpdate === kind ? [notification.update as Extract<SessionUpdate, { sessionUpdate: Kind }>] : []));
}

function textOf(update: Extract<SessionUpdate, { sessionUpdate: 'agent_message_chunk' | 'user_message_chunk' }>): string {
  return update.content.type === 'text' ? update.content.text : `[${update.content.type}]`;
}

test(`29.5, F3: the ACP library's client (v${PROTOCOL_VERSION}) initializes fwa acp, starts a session and prompts it; the reply streams to it before the prompt ends end_turn, and the agent asks the editor nothing`, async (t) => {
  const sessions = tempDirectory('acp-sdk');
  const agent = startAgent(t, sessions, { kind: 'say' });
  await agent.connect(async (context) => {
    await initialize(context);
    await context.buildSession(CWD).withSession(async (session) => {
      assert.match(session.sessionId, /\S/);
      const reading = session.readText();
      const answered = await session.prompt([
        { type: 'text', text: 'Say hello.' },
        { type: 'resource_link', name: 'notes', uri: `file://${CWD}/notes.md` },
      ]);
      assert.equal(answered.stopReason, 'end_turn');
      assert.equal(await reading, 'Done.');
    });
  });
  assert.deepEqual(agent.asked, []);
  assert.equal(await agent.close(), 0, 'the agent ends when the editor closes its side');
});

test('29.5, F3: through the ACP library, a tool call arrives as a tool call, pending, then in progress, then completed', async (t) => {
  const sessions = tempDirectory('acp-sdk');
  const agent = startAgent(t, sessions, { kind: 'script', directory: sessions, replies: [{ tool: 'write_file', input: { path: 'answer.txt', content: 'yes\n' } }, { text: 'Written.' }] });
  await agent.connect(async (context) => {
    await initialize(context);
    await context.buildSession(CWD).withSession(async (session) => {
      const seen: SessionUpdate[] = [];
      void session.prompt('Write the answer.');
      for (;;) {
        const message = await session.nextUpdate();
        if (message.kind === 'stop') {
          assert.equal(message.stopReason, 'end_turn');
          break;
        }
        seen.push(message.update);
      }
      const call = seen.find((update) => update.sessionUpdate === 'tool_call');
      assert.ok(call?.sessionUpdate === 'tool_call', JSON.stringify(seen));
      assert.equal(call.kind, 'edit');
      assert.equal(call.status, 'pending');
      assert.equal(call.title, 'write_file /workspace/answer.txt');
      assert.deepEqual(call.rawInput, { path: 'answer.txt', content: 'yes\n' });
      const statuses = seen.flatMap((update) => (update.sessionUpdate === 'tool_call_update' && update.toolCallId === call.toolCallId ? [update.status] : []));
      assert.deepEqual(statuses, ['in_progress', 'completed']);
      assert.equal(
        seen.flatMap((update) => (update.sessionUpdate === 'agent_message_chunk' ? [textOf(update)] : [])).join(''),
        'Written.',
      );
    });
  });
  assert.deepEqual(agent.asked, []);
  assert.equal(await agent.close(), 0);
});

test('29.5, F3: through the ACP library, session/cancel ends the prompt under way cancelled', async (t) => {
  const sessions = tempDirectory('acp-sdk');
  const agent = startAgent(t, sessions, { kind: 'hang' });
  await agent.connect(async (context) => {
    await initialize(context);
    await context.buildSession(CWD).withSession(async (session) => {
      const prompted = session.prompt('Think forever.');
      await agent.untilStderr(ASKED);
      await context.notify(methods.agent.session.cancel, { sessionId: session.sessionId });
      assert.equal((await prompted).stopReason, 'cancelled');
    });
  });
  assert.deepEqual(agent.asked, []);
  assert.equal(await agent.close(), 0);
});

test('29.5, F3: through the ACP library, session/load in a new process replays the conversation before it is answered, and a session that does not exist is a resource not found', async (t) => {
  const sessions = tempDirectory('acp-sdk');
  const first = startAgent(t, sessions, { kind: 'say' });
  const sessionId = await first.connect(async (context) => {
    await initialize(context);
    return context.buildSession(CWD).withSession(async (session) => {
      assert.equal((await session.prompt('Say hello.')).stopReason, 'end_turn');
      return session.sessionId;
    });
  });
  assert.equal(await first.close(), 0);

  const second = startAgent(t, sessions, { kind: 'say' });
  await second.connect(async (context) => {
    await initialize(context);
    assert.deepEqual(await context.request(methods.agent.session.load, { sessionId, cwd: CWD, mcpServers: [] }), {});
    // The replay came before the answer: it is all here once the load is answered.
    const replayed = second.updates.filter((notification) => notification.sessionId === sessionId);
    assert.deepEqual(of(replayed, 'user_message_chunk').map(textOf), ['Say hello.']);
    assert.deepEqual(of(replayed, 'agent_message_chunk').map(textOf), ['Done.']);
    await assert.rejects(context.request(methods.agent.session.load, { sessionId: 'no-such-session', cwd: CWD, mcpServers: [] }), (error: unknown) => error instanceof RequestError && error.code === -32002);
  });
  assert.deepEqual(second.asked, []);
  assert.equal(await second.close(), 0);
});

test('29.5, F3: through the ACP library, what fwa acp does not take is refused with a reason: an MCP server from the editor, a relative directory, authentication', async (t) => {
  const sessions = tempDirectory('acp-sdk');
  const agent = startAgent(t, sessions, { kind: 'say' });
  await agent.connect(async (context) => {
    await initialize(context);
    const refused = async (made: Promise<unknown>, code: number, reason: RegExp): Promise<void> => {
      await assert.rejects(made, (error: unknown) => {
        assert.ok(error instanceof RequestError, String(error));
        assert.equal(error.code, code);
        assert.match(error.message, reason);
        return true;
      });
    };
    await refused(context.buildSession(CWD).withMcpServer({ name: 'fs', command: '/bin/fs', args: [], env: [] }).start(), -32602, /MCP servers/);
    await refused(context.request(methods.agent.session.new, { cwd: 'relative/path', mcpServers: [] }), -32602, /absolute/);
    await refused(context.request(methods.agent.authenticate, { methodId: 'x' }), -32601, /nothing to authenticate/);
  });
  assert.deepEqual(agent.asked, []);
  assert.equal(await agent.close(), 0);
});
