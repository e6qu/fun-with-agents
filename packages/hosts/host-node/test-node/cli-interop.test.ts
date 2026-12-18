// The command line's parity with other CLI agents (30.6) and its output for
// other programs (29.5), as a user runs it, each command its own process:
// `chat` steering a running turn at a terminal, Ctrl-C typed there, switching
// the model, the cost line, named sessions listed and forked, `run`'s prompt read from
// standard input, `run --events jsonl`, and `export --pi-session` checked
// against pi's documented session format (`fixtures/pi-session-format.json`).
// Run by Node only: it starts the Node entry point, with the model scripted at
// the far end of the network (`fake-anthropic.ts`).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { client, parseJson } from '@fwa/codec';
import type { AgentEvent } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import { readSessionStore } from '../src/session/read-session.ts';
import { tempDirectory } from '../test/support.ts';
import { shapeProblem } from './fixture-shape.ts';
import type { Expected } from './fixture-shape.ts';
import { ASKED, CONFIG, ROOT, SMALL, twoModels } from './stdio-client.ts';
import type { FakeModel } from './stdio-client.ts';

const CLI = resolve(ROOT, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
// Made up. The egress proxy sends it to the fake model, which does not look at it.
const KEY = 'sk-ant-test-0000';
function environment(model: FakeModel): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: model.kind };
  if (model.kind === 'script') {
    const file = join(model.directory, 'fake-script.json');
    writeFileSync(file, JSON.stringify(model.replies));
    env['FWA_FAKE_SCRIPT'] = file;
  }
  return env;
}

function fwa(model: FakeModel, line: readonly string[], input = ''): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, ...line], { cwd: ROOT, env: environment(model), input, encoding: 'utf8', timeout: 120_000 });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

function events(directory: string): readonly AgentEvent[] {
  return readSessionStore(directory).events(MAIN_AGENT);
}

function said(log: readonly AgentEvent[]): readonly string[] {
  return log.flatMap((event) => (event.kind === 'user_message' ? [event.text] : []));
}

type Shaped = { readonly documented: string; readonly shape: { readonly [key: string]: Expected } };

interface PiFormat {
  readonly header: Shaped;
  readonly entries: { readonly [kind: string]: Shaped };
  readonly content: { readonly [kind: string]: Shaped };
  readonly stopReasons: readonly string[];
}

/** Each problem `text` has as a pi session file: its header, each entry against the documented one of its kind, and the tree of a single path. */
function piSessionProblems(text: string): readonly string[] {
  const format = JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures/pi-session-format.json'), 'utf8')) as PiFormat;
  assert.ok(text.endsWith('\n'), 'each line ends with a newline');
  const lines = text
    .slice(0, -1)
    .split('\n')
    .map((line) => JSON.parse(line) as { readonly [key: string]: unknown });
  const [header, ...entries] = lines;
  const problems: (string | undefined)[] = [shapeProblem(format.header.shape, header, 'header')];
  let parent: unknown = null;
  for (const [index, entry] of entries.entries()) {
    const message = entry['message'] as { readonly [key: string]: unknown } | undefined;
    const kind = entry['type'] === 'message' ? String(message?.['role']) : String(entry['type']);
    const documented = format.entries[kind];
    if (documented === undefined) {
      problems.push(`entry ${index} is a ${kind}, which the fixture does not document`);
      continue;
    }
    problems.push(shapeProblem(documented.shape, entry, `entry ${index} (${kind})`));
    // A conversation that never branched is one path: each entry is the child of the one before it.
    if (entry['parentId'] !== parent) problems.push(`entry ${index} has parent ${JSON.stringify(entry['parentId'])}, not ${JSON.stringify(parent)}`);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(String(entry['timestamp']))) problems.push(`entry ${index}'s timestamp is not ISO 8601`);
    parent = entry['id'];
    if (kind !== 'assistant' || message === undefined) continue;
    if (!format.stopReasons.includes(String(message['stopReason']))) problems.push(`entry ${index}'s stopReason is ${String(message['stopReason'])}`);
    for (const [at, block] of (message['content'] as readonly { readonly [key: string]: unknown }[]).entries()) {
      const shape = format.content[String(block['type'])];
      problems.push(shape === undefined ? `entry ${index}'s content ${at} is a ${String(block['type'])}` : shapeProblem(shape.shape, block, `entry ${index}'s content ${at}`));
    }
  }
  const ids = entries.map((entry) => entry['id']);
  if (new Set(ids).size !== ids.length) problems.push('two entries have the same id');
  return problems.flatMap((problem) => (problem === undefined ? [] : [problem]));
}

test('30.6, 29.5, F2, F3: a named session is chatted with from a script, the model switched and a cost line written after each turn; it is listed, forked, and exported as a pi session', async (t) => {
  const sessions = tempDirectory('cli-named');
  const config = twoModels(sessions);
  const script: FakeModel = {
    kind: 'script',
    directory: sessions,
    replies: [{ tool: 'write_file', input: { path: 'answer.txt', content: 'yes\n' } }, { text: 'Written.' }, { text: 'The user asked for the answer to be written.' }, { text: 'Again.' }],
  };
  const chatted = fwa(script, ['chat', '--config', config, '--dir', sessions, '--session', 'work'], `Write the answer.\n/model\n/model no-such-model\n/model ${SMALL}\nAnd again.\n/usage\n`);
  assert.equal(chatted.status, 0, chatted.stderr);
  assert.match(chatted.stdout, /Written\./);
  assert.doesNotMatch(chatted.stdout, /The user asked for the answer to be written/);
  const work = join(sessions, 'work');
  assert.ok(existsSync(join(work, 'session.sqlite')), '--session names a directory inside --dir');
  // The configuration rings the terminal's bell when a turn ends, so a line can start with it.
  assert.match(chatted.stderr, /^\x07?# model: claude-opus-5-5 \(anthropic\); it can be switched to: claude-test-small$/m);
  assert.match(chatted.stderr, /^! the configuration names no model "no-such-model"/m);
  assert.match(chatted.stderr, /^# the main agent switches to claude-test-small: the conversation is summarized for it$/m);
  // Each model call of the fake costs 10 tokens in and 2 out, at the price the configuration gives the model.
  const costs = chatted.stderr.split('\n').filter((line) => line.startsWith('# turn: '));
  assert.equal(costs.length, 3, `a line after the first turn, the summary and the second turn: ${chatted.stderr}`);
  assert.match(costs[0] ?? '', /^# turn: 20 in, 4 out tokens, \$0\.\d{4}; session: 20 in, 4 out tokens, \$0\.\d{4}$/);
  assert.match(costs[2] ?? '', /^# turn: 10 in, 2 out tokens, \$0\.\d{4}; session: 40 in, 8 out tokens, \$0\.\d{4}$/);
  assert.match(chatted.stderr, /^\x07?# this turn so far: 0 in, 0 out tokens, \$0\.0000; session: 40 in, 8 out tokens/m);
  const log = events(work);
  assert.deepEqual(said(log), ['Write the answer.', 'And again.']);
  assert.ok(log.some((event) => event.kind === 'epoch_start' && event.reason === 'ModelChanged' && event.model.model === SMALL), 'the switch is in the log');
  assert.deepEqual(
    log.flatMap((event) => (event.kind === 'model_call' && event.purpose === 'Turn' ? [event.model.model] : [])),
    ['claude-opus-5-5', 'claude-opus-5-5', SMALL],
  );

  // pi's session format, one way: the conversation, the tool call and its result, and the switch.
  const exported = join(sessions, 'work.jsonl');
  const piExport = fwa({ kind: 'say' }, ['export', '--pi-session', exported, '--config', config, '--dir', sessions, '--session', 'work']);
  assert.equal(piExport.status, 0, piExport.stderr);
  const text = readFileSync(exported, 'utf8');
  assert.deepEqual(piSessionProblems(text), []);
  const kinds = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { readonly type: string; readonly message?: { readonly role: string } })
    .map((line) => line.message?.role ?? line.type);
  assert.deepEqual(kinds, ['session', 'user', 'assistant', 'toolResult', 'assistant', 'model_change', 'user', 'assistant']);
  const again = fwa({ kind: 'say' }, ['export', '--pi-session', join(sessions, 'again.jsonl'), '--config', config, '--dir', sessions, '--session', 'work']);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readFileSync(join(sessions, 'again.jsonl'), 'utf8'), text, 'the same session exports to the same file');

  symlinkSync(work, join(sessions, 'alias'));
  const listed = fwa({ kind: 'say' }, ['sessions', 'list', '--dir', sessions]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^work\tclosed\tat rest\tlast event \d{4}-\d\d-\d\dT[\d:.]+Z \w+\n$/);

  const forked = fwa({ kind: 'say' }, ['sessions', 'fork', 'work', 'copy', '--dir', sessions]);
  assert.equal(forked.status, 0, forked.stderr);
  assert.match(forked.stdout, /^forked session "work" into "copy"/);
  const copy = join(sessions, 'copy');
  assert.deepEqual(events(copy), log, 'the fork starts from the whole conversation');
  const goneOn = fwa({ kind: 'say' }, ['run', '--config', config, '--dir', sessions, '--session', 'copy', 'Only in the copy.']);
  assert.equal(goneOn.status, 0, goneOn.stderr);
  assert.deepEqual(said(events(copy)), ['Write the answer.', 'And again.', 'Only in the copy.']);
  assert.deepEqual(events(work), log, 'the session it was forked from is as it was');
  // The fork is on the model the switch chose: the switch is in its log too.
  assert.equal(events(copy).findLast((event) => event.kind === 'model_call')?.model.model, SMALL);
  const both = fwa({ kind: 'say' }, ['sessions', 'list', '--dir', sessions]);
  assert.deepEqual(
    both.stdout.split('\n').filter((line) => line !== '').map((line) => line.split('\t')[0]),
    ['copy', 'work'],
  );

  mkdirSync(join(sessions, 'broken'));
  writeFileSync(join(sessions, 'broken', 'session.sqlite'), 'not a database');
  const partial = fwa({ kind: 'say' }, ['sessions', 'list', '--dir', sessions]);
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /broken/);
  assert.equal(partial.stdout, both.stdout, 'one bad store does not hide the healthy sessions');

  const refusals: readonly (readonly [readonly string[], RegExp])[] = [
    [['sessions', 'fork', 'work', 'copy', '--dir', sessions], /copy exists already/],
    [['sessions', 'fork', 'alias', 'other', '--dir', sessions], /there is no session "alias"/],
    [['sessions', 'fork', 'WORK', 'other', '--dir', sessions], /there is no session "WORK"/],
    [['sessions', 'fork', 'nothing', 'other', '--dir', sessions], /there is no session "nothing"/],
    [['sessions', 'fork', 'work', '../out', '--dir', sessions], /"\.\.\/out" is not a session name/],
    [['sessions', 'fork', 'work', '--dir', sessions], /takes two arguments/],
    [['sessions', 'list'], /needs --dir/],
    [['run', '--config', config, '--dir', sessions, '--session', '../x', 'go'], /--session: "\.\.\/x" is not a session name/],
  ];
  for (const [line, reason] of refusals) {
    const ran = fwa({ kind: 'say' }, line);
    assert.notEqual(ran.status, 0, line.join(' '));
    assert.match(ran.stderr, reason, line.join(' '));
  }
  t.diagnostic(`exported ${text.split('\n').length - 1} lines`);
});

test('30.6, F2: `run` reads its prompt from standard input when it is given none, and refuses to be given both', () => {
  const directory = join(tempDirectory('cli-stdin'), 'session');
  const piped = fwa({ kind: 'say' }, ['run', '--config', CONFIG, '--dir', directory], 'Say hello from a pipe.\n');
  assert.equal(piped.status, 0, piped.stderr);
  assert.equal(piped.stdout, 'Done.\n');
  assert.deepEqual(said(events(directory)), ['Say hello from a pipe.\n']);

  // Given both as a shell gives them, from a pipe or from a file: which one was meant would be a guess.
  const other = join(tempDirectory('cli-stdin'), 'session');
  const line = [process.execPath, '--import', FAKE, CLI, 'run', '--config', CONFIG, '--dir', other, 'Say hello.'];
  const input = join(tempDirectory('cli-stdin'), 'prompt.txt');
  writeFileSync(input, 'and this\n');
  const fromPipe = spawnSync('sh', ['-c', 'printf "and this\\n" | "$@"', 'sh', ...line], { cwd: ROOT, env: environment({ kind: 'say' }), encoding: 'utf8', timeout: 60_000 });
  const fromFile = spawnSync('sh', ['-c', '"$@" < "$0"', input, ...line], { cwd: ROOT, env: environment({ kind: 'say' }), encoding: 'utf8', timeout: 60_000 });
  for (const both of [fromPipe, fromFile]) {
    assert.equal(both.status, 2, both.stderr);
    assert.equal(both.stderr, 'fwa: `run` was given a prompt and standard input as well; give one of them\n');
  }
  assert.equal(existsSync(other), false, 'nothing was opened');
  const none = fwa({ kind: 'say' }, ['run', '--config', CONFIG, '--dir', other], '  \n');
  assert.equal(none.status, 2);
  assert.match(none.stderr, /^fwa: `run` needs the prompt, after the options or on standard input/);
});

test('29.5, F3: `run --events jsonl` writes every event as a frame of the client protocol, a line each, and nothing else, with run\'s exit codes', () => {
  const directory = join(tempDirectory('cli-events'), 'session');
  const ran = fwa({ kind: 'say' }, ['run', '--events', 'jsonl', '--config', CONFIG, '--dir', directory, 'Say hello.']);
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(ran.stdout.endsWith('\n'));
  const frames = ran.stdout
    .slice(0, -1)
    .split('\n')
    .map((line) => {
      const parsed = parseJson(client.frame, line);
      if (!parsed.ok) throw new Error(`a line is not a frame: ${line} (at ${parsed.error.path})`);
      return parsed.value;
    });
  const kinds = frames.flatMap((frame) => (frame.kind === 'Event' && frame.event.kind === 'Agent' ? [frame.event.event.kind] : frame.kind === 'Delta' ? ['Delta'] : []));
  for (const kind of ['user_message', 'model_call', 'Delta', 'assistant_message', 'stopped']) assert.ok(kinds.includes(kind), `${kind} is among ${kinds.join(', ')}`);
  assert.equal(kinds.at(-1), 'stopped');
  const logged = events(directory).map((event) => event.kind);
  assert.deepEqual(
    kinds.filter((kind) => kind !== 'Delta'),
    logged,
    'each event of the log, in its order',
  );

  for (const [line, reason] of [
    [['run', '--events', 'xml', '--config', CONFIG, '--dir', directory, 'x'], /--events takes "jsonl"/],
    [['chat', '--events', 'jsonl', '--config', CONFIG, '--dir', directory], /--events is an option of `run` only/],
    [['run', '--events', 'jsonl', '--json-schema', 'schema.json', '--config', CONFIG, '--dir', directory, 'x'], /--events cannot go with --json-schema/],
  ] as const) {
    const refused = fwa({ kind: 'say' }, line);
    assert.equal(refused.status, 2, line.join(' '));
    assert.match(refused.stderr, reason);
  }
});

/** `chat` at a terminal: `script` gives it a pseudo-terminal, and what is written here is typed there. */
function atTerminal(t: TestContext, model: FakeModel, line: readonly string[]): { readonly type: (text: string) => void; readonly until: (text: string, count?: number) => Promise<void>; readonly output: () => string; readonly ended: Promise<number | null> } {
  const command = [process.execPath, '--import', FAKE, CLI, ...line];
  // BSD script takes argv directly and needs a pipe, not Node's socket pair,
  // for stdin. exec keeps its exit status and lets us stop it on test failure.
  const mac = process.platform === 'darwin';
  const args = mac
    ? ['-c', 'exec /usr/bin/script -qF /dev/null "$@" < <(cat)', 'script', ...command]
    : ['-qfec', command.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(' '), '/dev/null'];
  const child = spawn(mac ? '/bin/bash' : 'script', args, { cwd: ROOT, env: environment(model), stdio: ['pipe', 'pipe', 'pipe'] });
  if (mac) child.once('exit', () => child.stdin.end());
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  const ended = new Promise<number | null>((done) => child.once('close', done));
  const until = async (text: string, count = 1): Promise<void> => {
    const deadline = Date.now() + 60_000;
    while (output.split(text).length - 1 < count) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`the terminal never showed ${JSON.stringify(text)} ${count} times; it showed: ${output}`);
      await new Promise((wake) => setTimeout(wake, 100));
    }
  };
  return { type: (text) => child.stdin.write(text), until, output: () => output, ended };
}

test('9.2, 30.6, F2: at a terminal, a line typed while a turn runs steers it, and `/later` waits for it to end and starts the next', async (t) => {
  const directory = tempDirectory('cli-steer');
  const session = join(directory, 'session');
  const script: FakeModel = { kind: 'script', directory, replies: [{ text: 'First.', waitMs: 3000 }, { text: 'Steered.', waitMs: 3000 }, { text: 'Queued.' }] };
  const terminal = atTerminal(t, script, ['chat', '--config', CONFIG, '--dir', session]);
  await terminal.until('> ');
  terminal.type('Start.\r');
  await terminal.until(ASKED);
  terminal.type('Also this.\r');
  await terminal.until('# sent into the running turn');
  await terminal.until(ASKED, 2);
  terminal.type('/later Then this.\r');
  await terminal.until('# queued: it starts a turn when this one ends');
  await terminal.until(ASKED, 3);
  await terminal.until('# turn: ', 2);
  // Ctrl-D at the prompt ends the chat.
  terminal.type('\u0004');
  assert.equal(await terminal.ended, 0, terminal.output());

  const log = events(session);
  assert.deepEqual(said(log), ['Start.', 'Also this.', 'Then this.']);
  const stops = log.flatMap((event, index) => (event.kind === 'stopped' ? [index] : []));
  assert.equal(stops.length, 2, 'the steered message went into the first turn; the queued one had a turn of its own');
  const steered = log.findIndex((event) => event.kind === 'user_message' && event.text === 'Also this.');
  const queued = log.findIndex((event) => event.kind === 'user_message' && event.text === 'Then this.');
  assert.ok(steered < (stops[0] ?? -1) && (stops[0] ?? -1) < queued, log.map((event) => event.kind).join(', '));
});

test('30.2: at a terminal, a template typed at the `chat` prompt sends what it expands to, an unknown one is refused with the list, and a `//` line is sent with one `/` removed', async (t) => {
  const directory = tempDirectory('cli-template');
  const project = join(directory, 'project');
  mkdirSync(join(project, 'prompts'), { recursive: true });
  writeFileSync(join(project, 'prompts/fix.md'), ['---', 'description: Fix a failing test.', 'argument-hint: <test> [why]', '---', 'Make $1 pass. The reason it fails: $2.', ''].join('\n'));
  const session = join(directory, 'session');
  const script: FakeModel = { kind: 'script', directory, replies: [{ text: 'Fixed.' }, { text: 'Read.' }] };
  const imported = fwa(script, ['import', project, '--config', CONFIG, '--dir', session]);
  assert.equal(imported.status, 0, imported.stderr);
  const terminal = atTerminal(t, script, ['chat', '--config', CONFIG, '--dir', session]);
  await terminal.until('> ');
  terminal.type('/deploy now\r');
  await terminal.until('! there is no command /deploy. The commands, from /workspace/prompts:');
  await terminal.until('/fix <test> [why]  Fix a failing test.');
  terminal.type('/fix a.test.ts "the clock is mocked"\r');
  await terminal.until(ASKED);
  await terminal.until('# turn: ');
  terminal.type('//etc/hosts is read-only\r');
  await terminal.until(ASKED, 2);
  await terminal.until('# turn: ', 2);
  terminal.type('\u0004');
  assert.equal(await terminal.ended, 0, terminal.output());
  assert.deepEqual(said(events(session)), ['Make a.test.ts pass. The reason it fails: the clock is mocked.', '/etc/hosts is read-only']);
});

/** Longer than the CLI takes two interrupts to be one press of Ctrl-C (`SAME_PRESS_MS`). */
function apart(): Promise<void> {
  return new Promise((done) => setTimeout(done, 700));
}

test('K1, M5: at a terminal, Ctrl-C is a key readline reads: typed while a turn runs it stops the turn and the chat goes on; at the prompt it ends the chat', async (t) => {
  const directory = tempDirectory('cli-terminal-interrupt');
  const terminal = atTerminal(t, { kind: 'hang' }, ['chat', '--config', CONFIG, '--dir', join(directory, 'session')]);
  await terminal.until('> ');
  terminal.type('Think for a long time.\r');
  await terminal.until(ASKED);
  terminal.type('\u0003');
  await terminal.until('^C stopping the turn; Ctrl-C again ends the process');
  await terminal.until('! stopped: UserStopped');
  await terminal.until('> ', 2);
  terminal.type('Think again.\r');
  await terminal.until(ASKED, 2);
  await apart();
  terminal.type('\u0003');
  await terminal.until('! stopped: UserStopped', 2);
  await terminal.until('> ', 3);
  await apart();
  terminal.type('\u0003');
  assert.equal(await terminal.ended, 0, terminal.output());
  assert.deepEqual(said(events(join(directory, 'session'))), ['Think for a long time.', 'Think again.']);
});

test('K1, M5: at a terminal, a second Ctrl-C while the turn stops ends the process with 130; the session opens again as it was left', async (t) => {
  const directory = tempDirectory('cli-terminal-interrupt-twice');
  // A hook told that the turn has ended, which never answers: the turn stays stopping until its deadline. It runs on
  // the process's hook thread (H3), so readline reads the second Ctrl-C meanwhile.
  const HOOK_DEADLINE_MS = 4_000;
  const config = JSON.parse(readFileSync(CONFIG, 'utf8'));
  config.hooks.push({ kind: 'Program', name: 'slow-notice', points: ['Notification'], filter: { tools: { kind: 'Any' }, roles: { kind: 'Any' }, hosts: { kind: 'Any' } }, source: 'for (;;) {}' });
  config.deadlines.runHook = HOOK_DEADLINE_MS;
  const configFile = join(directory, 'config.json');
  writeFileSync(configFile, JSON.stringify(config));
  const session = join(directory, 'session');

  const terminal = atTerminal(t, { kind: 'hang' }, ['chat', '--config', configFile, '--dir', session]);
  await terminal.until('> ');
  terminal.type('Think for a long time.\r');
  await terminal.until(ASKED);
  terminal.type('\u0003');
  await terminal.until('! stopped: UserStopped');
  await apart();
  const pressed = Date.now();
  terminal.type('\u0003');
  assert.equal(await terminal.ended, 130, terminal.output());
  const took = Date.now() - pressed;
  assert.ok(took < HOOK_DEADLINE_MS, `the second Ctrl-C took ${took} ms: it waited for the hook`);

  // The hook told of the stop was left unanswered: asked again as the session opens, it fails, and the new turn is not stopped by it (H4).
  const next = fwa({ kind: 'say' }, ['run', '--config', configFile, '--dir', session, 'Say done.']);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stderr.includes('resuming'), false);
  const log = events(session);
  const stops = log.flatMap((event) => (event.kind === 'stopped' ? [event.reason.kind] : []));
  assert.deepEqual(stops, ['UserStopped', 'Completed'], log.map((event) => event.kind).join(', '));
  // A hook past its deadline is answered once, as timed out: not again, late, by the runner that keeps the same deadline.
  const late = log.filter((event) => event.kind === 'error' && event.error.kind === 'LateAnswer' && event.error.message === 'HookVerdict');
  assert.deepEqual(late, []);
});
