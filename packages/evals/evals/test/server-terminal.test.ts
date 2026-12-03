// The user's terminals through the client protocol (design 32.5, D58): the
// session's sandbox shell in the main agent's working tree, over HTTP and the
// WebSocket, with the token the other calls need. Each tab keeps its own
// directory and variables, the program limits apply, Ctrl+C stops a command
// the shell cannot hear, and the log keeps every run as the user's, across a
// restart. The agent sees none of it but the files. On Node and on Deno.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { ActorId, WorkspacePath, none } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { ClientService, NoticeFanout } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { hostUnderTest } from '@fwa/host-node/testing';
import { openNodeSession, openSqliteStore, stderrTelemetry } from '@fwa/host-node';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { TOKEN, answerTo, serve, welcomedChannel } from './server-support.ts';
import type { Served } from './server-support.ts';
import { offline, readFile, settled, tempDirectory, toolResults } from './support.ts';

type Answered = { readonly status: number; readonly answer: client.TerminalAnswer } | { readonly status: number; readonly error: client.ClientError };

async function post(served: Served, request: client.TerminalRequest, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }): Promise<Answered> {
  const response = await fetch(`${served.base}/v3/terminal`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: client.terminalRequest.encode(request) });
  const text = await response.text();
  if (response.status === 200) {
    const parsed = parseJson(client.terminalAnswer, text);
    if (!parsed.ok) throw new Error(`the answer does not parse at ${parsed.error.path}: ${text}`);
    return { status: 200, answer: parsed.value };
  }
  const refused = parseJson(client.clientError, text);
  if (!refused.ok) throw new Error(`${response.status} ${text}`);
  return { status: response.status, error: refused.value };
}

async function answer(served: Served, request: client.TerminalRequest): Promise<client.TerminalAnswer> {
  const got = await post(served, request);
  if (!('answer' in got)) throw new Error(`${request.kind} was refused: ${got.error.kind}: ${got.error.detail}`);
  return got.answer;
}

async function refused(served: Served, request: client.TerminalRequest): Promise<client.ClientError> {
  const got = await post(served, request);
  if ('answer' in got) throw new Error(`${request.kind} was answered: ${JSON.stringify(got.answer)}`);
  return got.error;
}

async function open(served: Served, name: string): Promise<number> {
  const opened = await answer(served, { kind: 'Open', name });
  assert.equal(opened.kind, 'Opened');
  return opened.kind === 'Opened' ? opened.terminal : 0;
}

type Ended = Extract<client.TerminalEventBody, { kind: 'Ended' }>;

/** Runs a command to its end and gives the end as the log keeps it. */
async function run(served: Served, terminal: number, command: string): Promise<Ended> {
  const started = await answer(served, { kind: 'Run', terminal, command });
  if (started.kind !== 'Started') throw new Error(`Run was answered with ${started.kind}`);
  assert.deepEqual(await answer(served, { kind: 'Wait', terminal, run: started.run }), { kind: 'Ended', run: started.run });
  return endOf(await events(served), terminal, started.run);
}

async function events(served: Served): Promise<readonly client.TerminalEvent[]> {
  const all: client.TerminalEvent[] = [];
  for (;;) {
    const page = await answer(served, { kind: 'Log', from: all.length, limit: client.MAX_TERMINAL_PAGE });
    if (page.kind !== 'Log') throw new Error(`Log was answered with ${page.kind}`);
    all.push(...page.events);
    if (all.length >= page.end) return all;
  }
}

function endOf(log: readonly client.TerminalEvent[], terminal: number, run: number): Ended {
  for (const event of log) if (event.body.kind === 'Ended' && event.body.terminal === terminal && event.body.run === run) return event.body;
  throw new Error(`terminal ${terminal} has no end of run ${run}`);
}

function variable(ended: Ended, name: string): string | undefined {
  return ended.env.find((entry) => entry.name === name)?.value;
}

function configWith(change: (config: { [key: string]: unknown }) => void): string {
  const config: { [key: string]: unknown } = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  change(config);
  return JSON.stringify(config);
}

/** A command the shell cannot hear a kill in: a regular expression that backtracks for far longer than any limit. */
const UNSTOPPABLE = "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' | grep -E '^(a+)+b$'";

test('32.5, D58: a command runs in the main agent\'s working tree and its output and exit come back; two terminals keep their own directories and variables; the log records each run as the user\'s', async () => {
  const served = await serve('terminal-run', scriptedProvider('anthropic', []).provider);
  try {
    const log = await answer(served, { kind: 'Log', from: 0, limit: 10 });
    assert.deepEqual(log, { kind: 'Log', shell: { kind: 'Allowed' }, events: [], end: 0 });

    const first = await open(served, 'build');
    const second = await open(served, '  docs  ');
    assert.deepEqual([first, second], [1, 2]);

    const made = await run(served, first, 'echo hello; mkdir -p src/deep\ncd src/deep\nexport GREETING="hi there"\npwd');
    assert.deepEqual(made.end, { kind: 'Exited', code: 0 });
    assert.equal(made.stdout, 'hello\n/workspace/src/deep\n');
    assert.equal(made.stderr, '');
    assert.equal(made.cwd, '/workspace/src/deep');
    assert.equal(variable(made, 'GREETING'), 'hi there');
    // HOME stays where the terminal started.
    assert.equal(variable(made, 'HOME'), '/workspace');

    // The other terminal is where it started, without the first one's variables.
    const other = await run(served, second, 'pwd; echo "[$GREETING]"; printf "%s\\n" note > note.txt; false');
    assert.deepEqual(other.end, { kind: 'Exited', code: 1 });
    assert.equal(other.stdout, '/workspace\n[]\n');
    assert.equal(other.cwd, '/workspace');

    // The first goes on where it was, with what it set.
    const again = await run(served, first, 'pwd; echo "$GREETING"; cd ..; ls ../note.txt');
    assert.deepEqual(again.end, { kind: 'Exited', code: 0 });
    assert.equal(again.stdout, '/workspace/src/deep\nhi there\n../note.txt\n');
    assert.equal(again.cwd, '/workspace/src');

    // A syntax error is the shell's, and changes nothing.
    const broken = await run(served, first, 'echo "never closed');
    assert.deepEqual(broken.end, { kind: 'Exited', code: 2 });
    assert.match(broken.stderr, /^sh: syntax error/);
    assert.equal(broken.cwd, '/workspace/src');

    // What the user wrote is in the agent's working tree.
    assert.equal(await readFile(served.opened, '/workspace/note.txt'), 'note\n');

    // Everything is in the log, in order, as the user's.
    const all = await events(served);
    assert.ok(all.every((event, index) => event.seq === index && event.by === 'User'));
    assert.deepEqual(
      all.map((event) => [event.body.kind, event.body.terminal]),
      [
        ['Opened', 1],
        ['Opened', 2],
        ['Started', 1],
        ['Ended', 1],
        ['Started', 2],
        ['Ended', 2],
        ['Started', 1],
        ['Ended', 1],
        ['Started', 1],
        ['Ended', 1],
      ],
    );
    const opened = all[1]!.body;
    assert.deepEqual(opened, { kind: 'Opened', terminal: 2, name: 'docs', cwd: '/workspace' });
    const started = all[2]!.body;
    assert.ok(started.kind === 'Started' && started.command.startsWith('echo hello') && started.cwd === '/workspace');

    // Renamed and closed; a closed terminal runs nothing.
    assert.deepEqual(await answer(served, { kind: 'Rename', terminal: second, name: 'notes' }), { kind: 'Done' });
    assert.deepEqual(await answer(served, { kind: 'Close', terminal: second }), { kind: 'Done' });
    assert.deepEqual(await refused(served, { kind: 'Run', terminal: second, command: 'pwd' }), { kind: 'BadRequest', detail: 'terminal 2 is closed' });
    assert.deepEqual(await refused(served, { kind: 'Run', terminal: 9, command: 'pwd' }), { kind: 'NotFound', detail: 'there is no terminal 9' });
    assert.equal((await refused(served, { kind: 'Open', name: ' ' })).kind, 'BadRequest');
    assert.equal((await refused(served, { kind: 'Stop', terminal: first })).detail, 'nothing runs in terminal 1');
    const tail = (await events(served)).slice(-2).map((event) => event.body);
    assert.deepEqual(tail, [
      { kind: 'Renamed', terminal: 2, name: 'notes' },
      { kind: 'Closed', terminal: 2 },
    ]);

    // The same calls need the token, as every other call does.
    const anonymous = await post(served, { kind: 'Open', name: 'x' }, {});
    assert.equal(anonymous.status, 401);
    assert.ok('error' in anonymous && anonymous.error.kind === 'Unauthorized');

    // Over the WebSocket, the same answers.
    const { channel } = await welcomedChannel(served.channel);
    try {
      channel.send({ kind: 'Terminal', id: 1, request: { kind: 'Run', terminal: first, command: 'echo over the channel' } });
      const sent = await answerTo(channel, 1);
      assert.ok(sent.kind === 'Answer' && sent.answer.kind === 'Terminal' && sent.answer.answer.kind === 'Started');
      const runNumber = sent.answer.answer.run;
      channel.send({ kind: 'Terminal', id: 2, request: { kind: 'Wait', terminal: first, run: runNumber } });
      assert.deepEqual(await answerTo(channel, 2), { kind: 'Answer', id: 2, answer: { kind: 'Terminal', answer: { kind: 'Ended', run: runNumber } } });
      assert.equal(endOf(await events(served), first, runNumber).stdout, 'over the channel\n');
    } finally {
      channel.socket.close();
      await channel.closed;
    }
  } finally {
    await served.close();
  }
});

test('32.5, D58: with userShell "off" the terminals are refused with the reason, and the log says why', async () => {
  const served = await serve('terminal-off', scriptedProvider('anthropic', []).provider, undefined, configWith((config) => (config['userShell'] = 'off')));
  try {
    const log = await answer(served, { kind: 'Log', from: 0, limit: 10 });
    assert.deepEqual(log, { kind: 'Log', shell: { kind: 'Refused', reason: 'the session\'s configuration sets "userShell" to "off"' }, events: [], end: 0 });
    const error = await refused(served, { kind: 'Open', name: 'one' });
    assert.deepEqual(error, { kind: 'BadRequest', detail: 'the terminals are off: the session\'s configuration sets "userShell" to "off"' });
  } finally {
    await served.close();
  }
});

test('32.5, 7.1: a user\'s command runs under the program limits: output past the cap is cut and reported, a command past the time limit ends, and the terminal keeps what it had', async () => {
  const config = configWith((config) => {
    const limits = config['processLimits'];
    if (typeof limits !== 'object' || limits === null) throw new Error('the example has no processLimits');
    config['processLimits'] = { ...limits, outputBytes: 1000, wallMs: 1500 };
  });
  const served = await serve('terminal-limits', scriptedProvider('anthropic', []).provider, undefined, config);
  try {
    const terminal = await open(served, 'limits');
    const moved = await run(served, terminal, 'mkdir here; cd here; export KEPT=1');
    assert.equal(moved.cwd, '/workspace/here');

    // Past the cap, but not so far that the shell itself stops: cut to the cap, and the directory the command reached is not kept.
    const long = await run(served, terminal, 'cd ..; seq 1 1000');
    assert.deepEqual(long.end, { kind: 'LimitExceeded', limit: 'Output' });
    assert.equal(new TextEncoder().encode(long.stdout).length, 1000);
    assert.ok('1\n2\n3\n'.length < long.stdout.length && long.stdout.startsWith('1\n2\n3\n'));
    assert.equal(long.cwd, '/workspace/here');

    // Far past it: the shell stops the command.
    const huge = await run(served, terminal, 'seq 1 1000000');
    assert.deepEqual(huge.end, { kind: 'LimitExceeded', limit: 'Output' });
    assert.ok(new TextEncoder().encode(huge.stdout).length <= 1000);

    const slow = await run(served, terminal, 'cd ..; seq 1 100000000 | wc -l');
    assert.ok(slow.end.kind === 'LimitExceeded' && (slow.end.limit === 'Time' || slow.end.limit === 'Memory'), JSON.stringify(slow.end));
    assert.equal(slow.cwd, '/workspace/here');
    assert.equal(variable(slow, 'KEPT'), '1');

    // A command has no tools and no network: nothing in the shell reaches the network.
    const fetched = await run(served, terminal, 'curl https://example.com');
    assert.deepEqual(fetched.end, { kind: 'Exited', code: 127 });
    assert.match(fetched.stderr, /curl: command not found/);
  } finally {
    await served.close();
  }
});

test('32.5, 7.1: Ctrl+C stops a command the shell cannot hear, by ending the realm after the grace period; the next command runs, and the agent\'s program after it', async () => {
  const scripted = scriptedProvider('anthropic', [reply(call('w1', 'write_file', { path: 'after.txt', content: 'written\n' })), reply(say('Done.'))]);
  const served = await serve('terminal-stop', scripted.provider);
  try {
    const terminal = await open(served, 'stop');
    const started = await answer(served, { kind: 'Run', terminal, command: UNSTOPPABLE });
    if (started.kind !== 'Started') throw new Error('not started');
    // Running: a second command is refused until it ends.
    assert.match((await refused(served, { kind: 'Run', terminal, command: 'pwd' })).detail, /runs a command/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const asked = Date.now();
    assert.deepEqual(await answer(served, { kind: 'Stop', terminal }), { kind: 'Stopping' });
    assert.deepEqual(await answer(served, { kind: 'Wait', terminal, run: started.run }), { kind: 'Ended', run: started.run });
    // Well before the time limit of two minutes: the grace period of two seconds, and a little.
    assert.ok(Date.now() - asked < 20_000, `the stop took ${Date.now() - asked} ms`);
    const stopped = endOf(await events(served), terminal, started.run);
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.end.kind, 'Killed');

    const next = await run(served, terminal, 'echo still here');
    assert.deepEqual(next.end, { kind: 'Exited', code: 0 });
    assert.equal(next.stdout, 'still here\n');

    // The agent works on, in a realm started afresh.
    served.opened.session.send('Write the file.', 'Next');
    await settled(served.opened);
    assert.equal(await readFile(served.opened, '/workspace/after.txt'), 'written\n');

    // Closing a terminal stops its command too.
    const again = await answer(served, { kind: 'Run', terminal, command: UNSTOPPABLE });
    if (again.kind !== 'Started') throw new Error('not started');
    assert.deepEqual(await answer(served, { kind: 'Close', terminal }), { kind: 'Done' });
    assert.deepEqual(await answer(served, { kind: 'Wait', terminal, run: again.run }), { kind: 'Ended', run: again.run });
    const closed = await events(served);
    assert.deepEqual(closed.slice(-2).map((event) => event.body.kind), ['Closed', 'Ended']);
  } finally {
    await served.close();
  }
});

test('32.5, PJ5: a file the user changed after the agent read it is refused to the agent\'s write as changed since read; the user\'s commands are in no model request', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('r1', 'read_file', { path: 'shared.txt' })),
    reply(say('Read it.')),
    reply(call('w1', 'write_file', { path: 'shared.txt', content: 'from the agent\n' })),
    reply(say('Tried.')),
  ]);
  const served = await serve('terminal-stale', scripted.provider);
  try {
    const terminal = await open(served, 'user');
    await run(served, terminal, "printf 'from the user, first\\n' > shared.txt");
    served.opened.session.send('Read shared.txt.', 'Next');
    await settled(served.opened);
    await run(served, terminal, "printf 'from the user, second\\n' > shared.txt # a-terminal-only-marker");
    served.opened.session.send('Change shared.txt.', 'Next');
    await settled(served.opened);

    // The agent's write was refused, and the user's file stands.
    const results = toolResults(scripted.requests.at(-1)!.items);
    assert.ok(results.some((result) => /changed since/i.test(result)), results.join('\n'));
    assert.equal(await readFile(served.opened, '/workspace/shared.txt'), 'from the user, second\n');
    // Nothing the user ran reached the model.
    for (const request of scripted.requests) assert.ok(!JSON.stringify(request).includes('a-terminal-only-marker'));
  } finally {
    await served.close();
  }
});

function workspacePath(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (!parsed.ok) throw new Error(`not a workspace path: ${text}`);
  return parsed.value;
}

const TERMINALS_LOG = ((): ActorId => {
  const parsed = ActorId.parse('terminals');
  if (!parsed.ok) throw new Error('not a log name');
  return parsed.value;
})();

async function openService(directory: string, provider: ModelProvider): Promise<{ readonly service: ClientService; readonly close: () => Promise<void> }> {
  const fanout = new NoticeFanout();
  const opened = await openNodeSession({
    host: hostUnderTest(),
    directory,
    session: 'test',
    configText: exampleConfig(DEFAULT_EXAMPLE),
    environment: {},
    fetch: offline,
    providers: [provider],
    telemetry: stderrTelemetry((text) => process.stderr.write(text), false),
    evaluation: none,
    notify: fanout.publish,
  });
  const service = new ClientService(opened.session, fanout, { followQueueLimit: 10_000, sandbox: { kind: 'Own' }, signals: { kind: 'Files' } });
  return { service, close: () => opened.workspace.terminate() };
}

test('32.5: the terminals\' log is read again after a restart, so each terminal\'s history comes back; a run a restart cut short is ended as lost', async () => {
  const directory = tempDirectory('terminal-restart');
  const provider = scriptedProvider('anthropic', []).provider;
  const first = await openService(directory, provider);
  try {
    assert.ok((await first.service.terminal({ kind: 'Open', name: 'kept' })).ok);
    const started = await first.service.terminal({ kind: 'Run', terminal: 1, command: 'mkdir kept; cd kept; echo one' });
    assert.ok(started.ok && started.value.kind === 'Started');
    assert.ok((await first.service.terminal({ kind: 'Wait', terminal: 1, run: 1 })).ok);
  } finally {
    await first.close();
  }

  // A run the server recorded as started and never ended, as a crash would leave it.
  const store = openSqliteStore(join(directory, 'session.sqlite'));
  const terminals = store.readEvents(TERMINALS_LOG, 0, 100);
  assert.equal(terminals.length, 3);
  const cut: client.TerminalEvent = { seq: 3, at: 1, by: 'User', body: { kind: 'Started', terminal: 1, run: 2, command: 'echo never ends', cwd: workspacePath('/workspace/kept') } };
  store.appendEvents(TERMINALS_LOG, [{ seq: 3, at: 1, kind: 'Started', version: 1, body: client.terminalEvent.encode(cut) }]);

  const second = await openService(directory, provider);
  try {
    const log = await second.service.terminal({ kind: 'Log', from: 0, limit: client.MAX_TERMINAL_PAGE });
    assert.ok(log.ok && log.value.kind === 'Log');
    const bodies = log.value.events.map((event) => event.body);
    assert.deepEqual(
      bodies.map((body) => body.kind),
      ['Opened', 'Started', 'Ended', 'Started', 'Ended'],
    );
    const first = bodies[2];
    assert.ok(first?.kind === 'Ended' && first.stdout === 'one\n' && first.cwd === '/workspace/kept');
    assert.deepEqual(bodies[4], { kind: 'Ended', terminal: 1, run: 2, end: { kind: 'Killed', detail: 'the server stopped before the command ended' }, stopped: false, stdout: '', stderr: '', cwd: '/workspace/kept', env: first.env });

    // The terminal goes on where it was.
    const next = await second.service.terminal({ kind: 'Run', terminal: 1, command: 'pwd' });
    assert.ok(next.ok && next.value.kind === 'Started' && next.value.run === 3);
    assert.ok((await second.service.terminal({ kind: 'Wait', terminal: 1, run: 3 })).ok);
    const after = await second.service.terminal({ kind: 'Log', from: 5, limit: 10 });
    assert.ok(after.ok && after.value.kind === 'Log');
    const ended = after.value.events.at(-1)?.body;
    assert.ok(ended?.kind === 'Ended' && ended.stdout === '/workspace/kept\n', JSON.stringify(ended));
  } finally {
    await second.close();
  }
});
