// A scripted client for the interfaces that speak JSON lines on standard input
// and output (`fwa rpc`, `fwa acp`): it starts the Node entry point with the
// scripted model (`fake-anthropic.ts`), writes messages, and reads what comes
// back a line at a time. Not a test file: the tests of those interfaces use it.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

export const ROOT = resolve(import.meta.dirname, '../../../..');
export const CONFIG = resolve(ROOT, 'examples/config.claude.json');
const CLI = resolve(ROOT, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
// Made up. The egress proxy sends it to the fake model, which does not look at it.
const KEY = 'sk-ant-test-0000';
/** What the fake model writes to standard error for each request. */
export const ASKED = '# fake model: asked';

/** A second model of the provider, only for these tests; the fake model answers whatever model is asked. */
export const SMALL = 'claude-test-small';

/** The example configuration with one role that is not the root's on a second model of the same provider: what `/model` can switch to. */
export function twoModels(directory: string): string {
  const config = JSON.parse(readFileSync(CONFIG, 'utf8')) as { rootRole: string; roles: { name: string; model: { model: string } }[] };
  const other = config.roles.find((role) => role.name !== config.rootRole);
  if (other === undefined) throw new Error('the example configuration has one role');
  other.model = { ...other.model, model: SMALL };
  const file = join(directory, 'config.json');
  writeFileSync(file, JSON.stringify(config));
  return file;
}

export type Reply = ({ readonly text: string; readonly stopReason?: 'max_tokens' | 'refusal' } | { readonly tool: string; readonly input: unknown }) & { readonly waitMs?: number };

/** How the fake model answers: "Done." each time, never, or the replies of a script in order. */
export type FakeModel = { readonly kind: 'say' } | { readonly kind: 'hang' } | { readonly kind: 'script'; readonly directory: string; readonly replies: readonly Reply[] };

export type Message = { readonly [key: string]: unknown };

export interface StdioClient {
  /** Writes one message, as one line. */
  readonly send: (message: Message | string) => void;
  /** Resolves with the next line not yet taken that `matches`, as parsed; the lines before it stay to be taken. */
  readonly next: (matches: (message: Message) => boolean, what: string) => Promise<Message>;
  /** Every line written so far, parsed, taken or not. */
  readonly lines: () => readonly Message[];
  readonly stderr: () => string;
  /** Resolves once standard error holds `text`, `count` times. */
  readonly untilStderr: (text: string, count?: number) => Promise<void>;
  /** Ends standard input, as a client that has gone does. */
  readonly close: () => void;
  /** Sends the process a signal, as a terminal or a supervisor does. */
  readonly signal: (signal: 'SIGINT' | 'SIGTERM') => void;
  /** Ends the process if it is still running: a test that failed part way does not leave it behind. */
  readonly kill: () => void;
  readonly ended: Promise<number | null>;
}

const WAIT_MS = 60_000;

export function startStdio(line: readonly string[], model: FakeModel): StdioClient {
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: model.kind };
  if (model.kind === 'script') {
    const file = join(model.directory, 'fake-script.json');
    writeFileSync(file, JSON.stringify(model.replies));
    env['FWA_FAKE_SCRIPT'] = file;
  }
  const child = spawn(process.execPath, ['--import', FAKE, CLI, ...line], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const parsed: Message[] = [];
  const taken = new Set<number>();
  let stdout = '';
  let stderr = '';
  const waiting: (() => void)[] = [];
  const wake = (): void => {
    for (const waiter of waiting.splice(0)) waiter();
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    for (;;) {
      const end = stdout.indexOf('\n');
      if (end < 0) break;
      const text = stdout.slice(0, end);
      stdout = stdout.slice(end + 1);
      // Standard output is the protocol's alone: a line that is not JSON fails the test that reads it.
      parsed.push(JSON.parse(text) as Message);
    }
    wake();
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    wake();
  });
  const ended = new Promise<number | null>((done) =>
    child.once('close', (code) => {
      done(code);
      wake();
    }),
  );
  const pause = (): Promise<void> =>
    new Promise<void>((resume) => {
      waiting.push(resume);
      setTimeout(resume, 200);
    });
  const next = async (matches: (message: Message) => boolean, what: string): Promise<Message> => {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const index = parsed.findIndex((message, at) => !taken.has(at) && matches(message));
      if (index >= 0) {
        taken.add(index);
        return parsed[index] as Message;
      }
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`no ${what} came; standard output had ${JSON.stringify(parsed)}; standard error had: ${stderr}`);
      await pause();
    }
  };
  const untilStderr = async (text: string, count = 1): Promise<void> => {
    const deadline = Date.now() + WAIT_MS;
    while (stderr.split(text).length - 1 < count) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`standard error never held ${JSON.stringify(text)}; it had: ${stderr}`);
      await pause();
    }
  };
  return {
    send: (message) => child.stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`),
    next,
    lines: () => [...parsed],
    stderr: () => stderr,
    untilStderr,
    close: () => child.stdin.end(),
    signal: (signal) => child.kill(signal),
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    },
    ended,
  };
}
