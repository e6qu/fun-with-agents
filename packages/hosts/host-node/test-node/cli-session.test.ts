// The command line as a user runs it, each command its own process: one
// process at a time has a session open, the commands that read a session open
// only its store, a session that has ended says so rather than wait, Ctrl-C
// stops a turn, and a command line it does not take is told why. Run by Node
// only: it starts the Node entry point. The model is the far end of the
// network, scripted (`fake-anthropic.ts`).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { exhaustRecovery } from './recovery-fixture.ts';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
const CONFIG = resolve(root, 'examples/config.claude.json');
// Made up. The egress proxy sends it to the fake model, which does not look at it.
const KEY = 'sk-ant-test-0000';
// What the fake model writes to standard error for each request (`fake-anthropic.ts`, which is a preload and not imported here).
const ASKED = '# fake model: asked';

type Model = 'say' | 'hang';

function args(model: Model, line: readonly string[]): { readonly args: string[]; readonly env: NodeJS.ProcessEnv } {
  return { args: ['--import', FAKE, CLI, ...line], env: { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: model } };
}

function fwa(model: Model, line: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const started = args(model, line);
  const ran = spawnSync(process.execPath, started.args, { cwd: root, env: started.env, encoding: 'utf8', timeout: 60_000 });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

interface Running {
  readonly child: ChildProcessWithoutNullStreams;
  /** Everything it wrote to standard error so far. */
  readonly stderr: () => string;
  /** Resolves once standard error holds `text`, `count` times. */
  readonly until: (text: string, count?: number) => Promise<void>;
  readonly ended: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}

function start(model: Model, line: readonly string[]): Running {
  const started = args(model, line);
  const child = spawn(process.execPath, started.args, { cwd: root, env: started.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  const waiting: (() => void)[] = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    for (const wake of waiting.splice(0)) wake();
  });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.once('close', (code, signal) => done({ code, signal })));
  const until = async (text: string, count = 1): Promise<void> => {
    const deadline = Date.now() + 60_000;
    while (stderr.split(text).length - 1 < count) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the process ended before it wrote ${JSON.stringify(text)}; it wrote: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`the process did not write ${JSON.stringify(text)}; it wrote: ${stderr}`);
      await new Promise<void>((wake) => {
        waiting.push(wake);
        setTimeout(wake, 200);
      });
    }
  };
  return { child, stderr: () => stderr, until, ended };
}

/** Longer than the CLI takes two interrupts to be one press of Ctrl-C (`SAME_PRESS_MS`): the next is a press of its own. */
function apart(): Promise<void> {
  return new Promise((done) => setTimeout(done, 700));
}

function session(directory: string, config = CONFIG): string[] {
  return ['--config', config, '--dir', directory];
}

test('K2: a session is open in one process at a time; one that reads it opens its store alone, and a killed holder blocks nothing', async () => {
  const directory = join(tempDirectory('cli-lock'), 'session');
  const chat = start('say', ['chat', ...session(directory)]);
  let killed = false;
  try {
    // At the prompt: the session is open, and its turn is not running.
    await chat.until('> ');
    const second = fwa('say', ['run', ...session(directory), 'Say done.']);
    assert.equal(second.status, 1, second.stderr);
    assert.match(second.stderr, /the session in .* is open in another process/);
    assert.equal(second.stderr.includes(ASKED), false, 'the second process asked the model nothing');
    assert.equal(fwa('say', ['record', ...session(directory), JSON.stringify({ kind: 'Improvement', summary: 's', rationale: 'r', component: 'c', evidence: '' })]).status, 1);

    // Reading is not opening: it works beside the open session, and needs no lock.
    const log = fwa('say', ['log', ...session(directory)]);
    assert.equal(log.status, 0, log.stderr);

    // Killed, the holder leaves its lock file behind, and the system has let go of the lock with the process.
    chat.child.kill('SIGKILL');
    killed = true;
    await chat.ended;
    assert.ok(existsSync(join(directory, 'session.lock')));
    assert.equal(existsSync(join(directory, 'session.lock-journal')), false, 'the lock keeps no journal on disk');
    const after = fwa('say', ['run', ...session(directory), 'Say done.']);
    assert.equal(after.status, 0, after.stderr);
    assert.match(after.stdout, /Done\./);
  } finally {
    if (!killed) chat.child.kill('SIGKILL');
  }
});

test('K2, M5: `log`, `records` and `decisions` read the store without recovering the session, and refuse a directory that holds no session', async () => {
  const parent = tempDirectory('cli-read');
  const missing = join(parent, 'sesion-typo');
  for (const command of ['log', 'records', 'decisions']) {
    const refused = fwa('say', [command, ...session(missing)]);
    assert.equal(refused.status, 1, `${command}: ${refused.stderr}`);
    assert.match(refused.stderr, /^no session in .*sesion-typo: it holds no session\.sqlite\n$/);
  }
  assert.equal(existsSync(missing), false, 'nothing was made');

  // A turn killed while its model call is unanswered: opening the session would ask the model again.
  const directory = join(parent, 'session');
  const run = start('hang', ['run', ...session(directory), 'Think.']);
  await run.until(ASKED);
  run.child.kill('SIGKILL');
  await run.ended;
  const files = readdirSync(directory).sort();
  const before = readFileSync(join(directory, 'session.sqlite'));

  const log = fwa('say', ['log', ...session(directory)]);
  assert.equal(log.status, 0, log.stderr);
  assert.equal(log.stderr, '', 'the model was not asked, and nothing was resumed');
  assert.match(log.stdout, /^0\tuser_message\t\n/);
  assert.match(log.stdout, /\tmodel_call\t\n/);
  assert.equal(log.stdout.includes('assistant_message'), false);
  for (const command of ['records', 'decisions']) {
    const read = fwa('say', [command, ...session(directory)]);
    assert.equal(read.status, 0, `${command}: ${read.stderr}`);
    assert.equal(read.stderr, '');
  }
  assert.deepEqual(readdirSync(directory).sort(), files, 'reading made no file');
  assert.deepEqual(readFileSync(join(directory, 'session.sqlite')), before, 'and wrote nothing to the store');

  // Opened, the session resumes the killed turn before it takes the next prompt, and both are answered.
  const resumed = fwa('say', ['run', ...session(directory), 'Say done.']);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stderr, /# resuming the turn that was running when this session was last open/);
  assert.equal(resumed.stderr.split(ASKED).length - 1, 2, 'one answer for the resumed turn, one for the prompt');
  const user = fwa('say', ['log', ...session(directory)]).stdout.split('\n').filter((line) => line.includes('\tuser_message\t'));
  assert.equal(user.length, 2);
});

test('M5: `run` and `chat` on a session that has ended and cannot be resumed say so and end, rather than wait for ever', async () => {
  const parent = tempDirectory('cli-ended');
  const settings: unknown = JSON.parse(readFileSync(CONFIG, 'utf8'));
  assert.ok(typeof settings === 'object' && settings !== null && 'bounds' in settings && typeof settings.bounds === 'object' && settings.bounds !== null);
  // One model turn for the whole session: the second turn reaches the session's bound, which no new turn lifts.
  const config = join(parent, 'config.json');
  writeFileSync(config, JSON.stringify({ ...settings, bounds: { ...settings.bounds, modelTurnsPerSession: 1 } }));
  const directory = join(parent, 'session');

  assert.equal(fwa('say', ['run', ...session(directory, config), 'First.']).status, 0);
  const limited = fwa('say', ['run', ...session(directory, config), 'Second.']);
  assert.equal(limited.status, 4, `30.5: a run stopped by a bound exits with the code for LimitReached: ${limited.stderr}`);
  assert.match(limited.stderr, /! stopped: LimitReached \(ModelTurnsPerSession\)/);

  const ended = fwa('say', ['run', ...session(directory, config), 'Third.']);
  assert.equal(ended.status, 1, `it ended: ${String(ended.status)} ${ended.stderr}`);
  assert.doesNotMatch(ended.stderr, /UnexpectedMessage|fake model: asked/, 'an ended session rejects the prompt before delivery');
  assert.match(ended.stderr, /! this session has ended \(LimitReached \(ModelTurnsPerSession\)\) and takes no more messages/);

  const chat = start('say', ['chat', ...session(directory, config)]);
  try {
    await chat.until('> ');
    chat.child.stdin.write('Fourth.\n');
    const end = await chat.ended;
    assert.equal(end.code, 1, chat.stderr());
    assert.match(chat.stderr(), /and takes no more messages/);
  } finally {
    chat.child.kill('SIGKILL');
  }
});

test('K1, M5: Ctrl-C stops the turn that is running, in `run` and in `chat`, and at the prompt it ends the chat', async () => {
  const parent = tempDirectory('cli-interrupt');

  const run = start('hang', ['run', ...session(join(parent, 'run')), 'Think for a long time.']);
  try {
    await run.until(ASKED);
    run.child.kill('SIGINT');
    const end = await run.ended;
    assert.deepEqual(end, { code: 7, signal: null }, run.stderr());
    assert.match(run.stderr(), /\^C stopping the turn/);
    assert.match(run.stderr(), /! stopped: UserStopped/);
  } finally {
    run.child.kill('SIGKILL');
  }
  // The turn was stopped, not killed: the next run has nothing to resume.
  const next = fwa('say', ['run', ...session(join(parent, 'run')), 'Say done.']);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stderr.includes('resuming'), false);

  const chat = start('hang', ['chat', ...session(join(parent, 'chat'))]);
  try {
    await chat.until('> ');
    chat.child.stdin.write('Think for a long time.\n');
    await chat.until(ASKED);
    chat.child.kill('SIGINT');
    await chat.until('! stopped: UserStopped');
    // Back at the prompt, the chat goes on: another turn, stopped the same way.
    await chat.until('> ', 2);
    chat.child.stdin.write('Think again.\n');
    await chat.until(ASKED, 2);
    await apart();
    chat.child.kill('SIGINT');
    await chat.until('! stopped: UserStopped', 2);
    await chat.until('> ', 3);
    // At the prompt, Ctrl-C ends the chat.
    await apart();
    chat.child.kill('SIGINT');
    assert.deepEqual(await chat.ended, { code: 0, signal: null }, chat.stderr());
  } finally {
    chat.child.kill('SIGKILL');
  }
});

test('K1, M5: a second Ctrl-C while the turn stops ends the process with 130 at once, while a hook runs on the hook thread; the session opens again as it was left', async () => {
  const parent = tempDirectory('cli-interrupt-twice');
  // A hook told that the turn has ended: the process waits for it while the turn stops. It never answers, and is
  // ended at the hook's deadline. It runs on the process's hook thread (H3), so the agent's thread reads a Ctrl-C meanwhile.
  const HOOK_DEADLINE_MS = 4_000;
  const config = JSON.parse(readFileSync(CONFIG, 'utf8'));
  config.hooks.push({ kind: 'Program', name: 'slow-notice', points: ['Notification'], filter: { tools: { kind: 'Any' }, roles: { kind: 'Any' }, hosts: { kind: 'Any' } }, source: 'for (;;) {}' });
  config.deadlines.runHook = HOOK_DEADLINE_MS;
  const configFile = join(parent, 'config.json');
  writeFileSync(configFile, JSON.stringify(config));

  const run = start('hang', ['run', ...session(join(parent, 'run'), configFile), 'Think for a long time.']);
  try {
    await run.until(ASKED);
    run.child.kill('SIGINT');
    await run.until('! stopped: UserStopped');
    // Longer than the CLI takes two interrupts to be one press of Ctrl-C (`SAME_PRESS_MS`).
    await new Promise((done) => setTimeout(done, 700));
    const pressed = Date.now();
    run.child.kill('SIGINT');
    assert.deepEqual(await run.ended, { code: 130, signal: null }, run.stderr());
    const took = Date.now() - pressed;
    assert.ok(took < HOOK_DEADLINE_MS, `the second Ctrl-C took ${took} ms: it waited for the hook`);
    assert.match(run.stderr(), /\^C stopping the turn; Ctrl-C again ends the process/);
  } finally {
    run.child.kill('SIGKILL');
  }
  // The turn had stopped: the next run has no turn to resume, and its own turn completes, the hook told of the
  // earlier stop asked again and failing without stopping it (H4).
  const next = fwa('say', ['run', ...session(join(parent, 'run'), configFile), 'Say done.']);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stderr.includes('resuming'), false);
});

test('M5: help is printed with exit 0, and a command line that is not taken is refused with the reason and the usage', () => {
  for (const line of [['--help'], ['-h'], ['help'], ['run', '--help'], ['sandbox', '--help'], ['sandbox', 'help'], ['relay', '--help']]) {
    const ran = fwa('say', line);
    assert.equal(ran.status, 0, `${line.join(' ')}: ${ran.stderr}`);
    assert.match(ran.stdout, /fwa /, line.join(' '));
    assert.equal(ran.stderr, '');
  }
  const full = fwa('say', ['--help']).stdout;
  for (const part of ['fwa run', '--trace', 'fwa serve', 'fwa relay', 'fwa sandbox create']) assert.ok(full.includes(part), part);

  const directory = join(tempDirectory('cli-usage'), 'session');
  const refusals: readonly (readonly [readonly string[], RegExp])[] = [
    [[], /^fwa: no command was given\n\nusage:/],
    [['frob'], /^fwa: there is no command "frob"/],
    [['run', '--dir', directory, 'x'], /^fwa: `run` needs --config <file>/],
    [['run', ...session(directory)], /^fwa: `run` needs the prompt/],
    [['log', ...session(directory), 'extra'], /^fwa: `log` takes no arguments; it was given "extra"/],
    [['chat', ...session(directory), 'extra'], /^fwa: `chat` takes no arguments/],
    [['record', ...session(directory), '{"kind":"Bug"', '}'], /^fwa: `record` takes the record as one argument/],
    [['run', ...session(directory), '--sandbox', 'x', 'go'], /^fwa: --sandbox <name> and --sandboxes <directory> go together/],
    [['run', ...session(directory), '--sandbox', '../x', '--sandboxes', directory, 'go'], /^fwa: "\.\.\/x" is not a sandbox name/],
    [['run', ...session(directory), '--bogus', 'go'], /^fwa: Unknown option '--bogus'/],
    [['log', ...session(directory), '--listen', '127.0.0.1:1'], /^fwa: --listen is an option of `serve` only/],
    [['chat', ...session(directory), '--goal', 'goal.json'], /^fwa: --goal is an option of `run` only/],
    [['log', ...session(directory), '--goal', 'g', '--json-schema', 's'], /^fwa: --goal, --json-schema are options of `run` only/],
    [['serve', ...session(directory), '--listen', '127.0.0.1:1', '--token-env', 'T'], /^fwa: `serve` needs --follow-queue <frames>/],
    [['serve', ...session(directory), 'somewhere'], /^fwa: `serve` takes no arguments/],
    [['serve', ...session(directory), '--listen', '127.0.0.1:1', '--token-env', 'T', '--follow-queue', '8', '--goal', 'g', '--events', 'jsonl'], /^fwa: --goal, --events are not options of `serve`/],
    [['serve', ...session(directory), '--listen', '127.0.0.1:1', '--token-env', 'T', '--follow-queue', '8', '--stat'], /^fwa: --stat is not an option of `serve`/],
    [['log', ...session(directory), '--sessions'], /^fwa: --sessions is an option of `serve` only/],
    [['serve', ...session(directory), '--sessions', '--session', 'a'], /^fwa: --sessions serves every session in --dir: it takes no --session/],
    [['serve', ...session(directory), '--sessions', '--sandbox', 'a', '--sandboxes', directory], /^fwa: --sessions serves every workspace in --sandboxes: it takes no --sandbox/],
    [['sandbox', 'frob', '--sandboxes', directory], /^fwa sandbox: there is no command "frob"\n\nnamed sandboxes/],
    [['sandbox', 'list', '--bogus'], /^fwa sandbox: Unknown option '--bogus'/],
    [['relay', '--config', CONFIG], /^fwa relay: it needs --listen <host>:<port>\n\nalso:/],
  ];
  for (const [line, reason] of refusals) {
    const ran = fwa('say', line);
    assert.equal(ran.status, 2, `${line.join(' ')}: ${ran.stderr}`);
    assert.match(ran.stderr, reason, line.join(' '));
    assert.equal(ran.stdout, '');
  }
  assert.equal(existsSync(directory), false, 'no command that was refused made a session');
});

test('a halted session refuses run on the first failed recovery and subsequent opens', () => {
  const directory = tempDirectory('cli-halted');
  assert.equal(fwa('say', ['run', ...session(directory), 'First.']).status, 0);
  exhaustRecovery(directory);
  for (const prompt of ['Second.', 'Third.']) {
    const ran = fwa('say', ['run', ...session(directory), prompt]);
    assert.equal(ran.status, 1, ran.stderr);
    assert.match(ran.stderr, /RecoveryFailed/);
    assert.doesNotMatch(ran.stderr, /fake model: asked/);
  }
});
