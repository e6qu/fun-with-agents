// The user's terminals on Cloudflare (design 32.5, D58), through the client
// protocol over the agent object's WebSocket, in local workerd: the sandbox
// shell in the main agent's working tree, run in the workspace facet on its
// SQLite. Each terminal keeps its own directory and variables, the program
// limits end a command that runs away, and the log keeps every run as the
// user's. Ctrl+C is not tried here: the shell runs a command without yielding,
// and in local workerd the facet runs on its object's thread, so a Stop is
// read only once the command has ended (STATUS, "Cloudflare host").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { client, parseJson } from '@fwa/codec';
import { SessionClient, cloudflareConfig, startHost } from './support/host.ts';
import type { Host } from './support/host.ts';

let host: Host;
let session: SessionClient;

before(async () => {
  // Limits small enough to reach in a test, as the Node host's terminal test sets them.
  const config = JSON.parse(cloudflareConfig()) as { processLimits: { [limit: string]: number } };
  config.processLimits = { ...config.processLimits, outputBytes: 1000, wallMs: 1500 };
  host = await startHost('terminal', 'scripted', JSON.stringify(config));
  session = await SessionClient.connect(host.origin(), 'terminals');
});

after(async () => {
  session?.close();
  await host?.close();
});

type Answered = { readonly answer: client.TerminalAnswer } | { readonly error: client.ClientError };

/** A terminal request, asked as the page asks it: a channel call in an `Ask`. */
async function ask(request: client.TerminalRequest): Promise<Answered> {
  const reply = await session.call({ kind: 'Ask', body: client.channelCall.encode({ kind: 'Terminal', id: 0, request }) });
  if (reply.kind === 'Refused') {
    const error = parseJson(client.clientError, reply.error);
    if (!error.ok) throw new Error(`the refusal does not parse: ${reply.error}`);
    return { error: error.value };
  }
  if (reply.kind !== 'Ok') throw new Error(`${request.kind} was answered ${JSON.stringify(reply)}`);
  const answer = parseJson(client.channelAnswer, reply.body);
  if (!answer.ok || answer.value.kind !== 'Terminal') throw new Error(`${request.kind} was answered ${reply.body}`);
  return { answer: answer.value.answer };
}

async function answer(request: client.TerminalRequest): Promise<client.TerminalAnswer> {
  const got = await ask(request);
  if ('error' in got) throw new Error(`${request.kind} was refused: ${got.error.kind}: ${got.error.detail}`);
  return got.answer;
}

async function refused(request: client.TerminalRequest): Promise<client.ClientError> {
  const got = await ask(request);
  if ('answer' in got) throw new Error(`${request.kind} was answered: ${JSON.stringify(got.answer)}`);
  return got.error;
}

async function open(name: string): Promise<number> {
  const opened = await answer({ kind: 'Open', name });
  if (opened.kind !== 'Opened') throw new Error(`Open was answered with ${opened.kind}`);
  return opened.terminal;
}

async function events(): Promise<readonly client.TerminalEvent[]> {
  const all: client.TerminalEvent[] = [];
  for (;;) {
    const page = await answer({ kind: 'Log', from: all.length, limit: client.MAX_TERMINAL_PAGE });
    if (page.kind !== 'Log') throw new Error(`Log was answered with ${page.kind}`);
    all.push(...page.events);
    if (all.length >= page.end) return all;
  }
}

type Ended = Extract<client.TerminalEventBody, { kind: 'Ended' }>;

function endOf(log: readonly client.TerminalEvent[], terminal: number, run: number): Ended {
  for (const event of log) if (event.body.kind === 'Ended' && event.body.terminal === terminal && event.body.run === run) return event.body;
  throw new Error(`terminal ${terminal} has no end of run ${run}`);
}

/** Runs a command to its end and gives the end as the log keeps it. */
async function run(terminal: number, command: string): Promise<Ended> {
  const started = await answer({ kind: 'Run', terminal, command });
  if (started.kind !== 'Started') throw new Error(`Run was answered with ${started.kind}`);
  assert.deepEqual(await answer({ kind: 'Wait', terminal, run: started.run }), { kind: 'Ended', run: started.run });
  return endOf(await events(), terminal, started.run);
}

const variable = (ended: Ended, name: string): string | undefined => ended.env.find((entry) => entry.name === name)?.value;

test('32.5, D58 on Cloudflare: a command runs in the facet on the main agent\'s working tree; two terminals keep their own directories and variables; the log records each run as the user\'s', { timeout: 120_000 }, async () => {
  assert.deepEqual(await answer({ kind: 'Log', from: 0, limit: 10 }), { kind: 'Log', shell: { kind: 'Allowed' }, events: [], end: 0 });
  const first = await open('build');
  const second = await open('docs');
  assert.deepEqual([first, second], [1, 2]);

  const made = await run(first, 'echo hello; mkdir -p src/deep\ncd src/deep\nexport GREETING="hi there"\npwd');
  assert.deepEqual(made.end, { kind: 'Exited', code: 0 });
  assert.equal(made.stdout, 'hello\n/workspace/src/deep\n');
  assert.equal(made.cwd, '/workspace/src/deep');
  assert.equal(variable(made, 'GREETING'), 'hi there');

  const other = await run(second, 'pwd; echo "[$GREETING]"; printf "%s\\n" note > note.txt; false');
  assert.deepEqual(other.end, { kind: 'Exited', code: 1 });
  assert.equal(other.stdout, '/workspace\n[]\n');

  const again = await run(first, 'pwd; echo "$GREETING"; cd ..; cat ../note.txt');
  assert.deepEqual(again.end, { kind: 'Exited', code: 0 });
  assert.equal(again.stdout, '/workspace/src/deep\nhi there\nnote\n');
  assert.equal(again.cwd, '/workspace/src');

  // What the user wrote is in the agent's working tree, as the session's file listing shows it.
  const main = await session.main();
  const listing = await session.call({ kind: 'Files', conversation: main, path: '/workspace' });
  const entries = listing.kind === 'Ok' ? parseJson(client.workspaceListing, listing.body) : undefined;
  assert.ok(entries?.ok === true, JSON.stringify(listing));
  assert.deepEqual(entries.value.entries.map((entry) => [entry.path, entry.kind]), [['/workspace/note.txt', 'File'], ['/workspace/src', 'Directory']]);

  const all = await events();
  assert.ok(all.every((event, index) => event.seq === index && event.by === 'User'));
  assert.deepEqual(
    all.map((event) => event.body.kind),
    ['Opened', 'Opened', 'Started', 'Ended', 'Started', 'Ended', 'Started', 'Ended'],
  );

  assert.deepEqual(await answer({ kind: 'Rename', terminal: second, name: 'notes' }), { kind: 'Done' });
  assert.deepEqual(await answer({ kind: 'Close', terminal: second }), { kind: 'Done' });
  assert.deepEqual(await refused({ kind: 'Run', terminal: second, command: 'pwd' }), { kind: 'BadRequest', detail: 'terminal 2 is closed' });
  assert.deepEqual(await refused({ kind: 'Run', terminal: 9, command: 'pwd' }), { kind: 'NotFound', detail: 'there is no terminal 9' });
});

test('32.5, 7.1 on Cloudflare: a user\'s command runs under the program limits in the facet: output past the cap is cut and reported, a command past the time limit ends, and the terminal keeps what it had', { timeout: 120_000 }, async () => {
  const terminal = await open('limits');
  assert.equal((await run(terminal, 'mkdir here; cd here; export KEPT=1')).cwd, '/workspace/here');

  const long = await run(terminal, 'cd ..; seq 1 1000');
  assert.deepEqual(long.end, { kind: 'LimitExceeded', limit: 'Output' });
  assert.equal(new TextEncoder().encode(long.stdout).length, 1000);
  assert.ok(long.stdout.startsWith('1\n2\n3\n'));
  assert.equal(long.cwd, '/workspace/here');

  const slow = await run(terminal, 'cd ..; seq 1 100000000 | wc -l');
  assert.ok(slow.end.kind === 'LimitExceeded' && (slow.end.limit === 'Time' || slow.end.limit === 'Memory'), JSON.stringify(slow.end));
  assert.equal(slow.cwd, '/workspace/here');
  assert.equal(variable(slow, 'KEPT'), '1');

  const next = await run(terminal, 'echo still here');
  assert.deepEqual(next.end, { kind: 'Exited', code: 0 });
  assert.equal(next.stdout, 'still here\n');
});
