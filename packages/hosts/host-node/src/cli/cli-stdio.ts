// What `fwa rpc` and `fwa acp` share: a session opened as `serve` opens it,
// behind the client protocol's service, for a client that speaks on standard
// input and output and started this process. Standard output belongs to the
// protocol; everything else goes to standard error and the signal files (31).

import { join } from 'node:path';
import process from 'node:process';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { ClientService, NoticeFanout } from '@fwa/runtime';
import type { Observer } from '@fwa/runtime';
import { openForCommandLine, sessionNameProblem } from './cli-main.ts';
import type { HarnessLauncher } from '../evaluation/local.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import type { NamedSandbox } from '../sandbox/sandbox-client.ts';
import { sandboxNameProblem } from '../sandbox/pure/sandbox-rules.ts';
import type { NodeSession } from '../session/open-session.ts';
import { lineWriter, readLines } from '../interop/json-lines.ts';

const COUNT = /^[1-9][0-9]{0,8}$/;

/** The options every stdio interface takes, checked. */
export interface StdioOptions {
  readonly environment?: string;
  readonly config: string;
  readonly directory: string;
  readonly sandbox: Option<NamedSandbox>;
  readonly followQueue: number;
  readonly trace: boolean;
}

/** The values `parseArgs` gave for the options in `stdioOptionSpecs`, checked; `session` joins `--dir` when given. */
export function stdioOptions(
  command: string,
  values: { readonly workspace?: string | undefined; readonly workspaces?: string | undefined; readonly environment?: string | undefined; readonly config?: string | undefined; readonly dir?: string | undefined; readonly session?: string | undefined; readonly sandbox?: string | undefined; readonly sandboxes?: string | undefined; readonly 'follow-queue'?: string | undefined; readonly trace?: boolean | undefined },
): { readonly ok: true; readonly value: StdioOptions } | { readonly ok: false; readonly error: string } {
  if (values.config === undefined) return { ok: false, error: `\`${command}\` needs --config <file>` };
  if (values.dir === undefined) return { ok: false, error: `\`${command}\` needs --dir <directory>` };
  const followQueue = values['follow-queue'];
  if (followQueue === undefined || !COUNT.test(followQueue)) return { ok: false, error: `\`${command}\` needs --follow-queue <frames>, a whole number of at least 1` };
  const workspace = values.workspace !== undefined || values.workspaces !== undefined;
  if (workspace && (values.sandbox !== undefined || values.sandboxes !== undefined)) return { ok: false, error: 'choose either workspace or sandbox options' };
  const name = values.workspace ?? values.sandbox;
  const sandboxes = values.workspaces ?? values.sandboxes;
  if ((name === undefined) !== (sandboxes === undefined)) return { ok: false, error: workspace ? 'give both --workspace <name> and --workspaces <directory>' : '--sandbox <name> and --sandboxes <directory> go together: give both, or neither' };
  if (name !== undefined) {
    const problem = sandboxNameProblem(name);
    if (problem.kind === 'Some') return { ok: false, error: problem.value };
  }
  if (values.session !== undefined) {
    const problem = sessionNameProblem(values.session);
    if (problem.kind === 'Some') return { ok: false, error: `--session: ${problem.value}` };
  }
  return {
    ok: true,
    value: {
      ...(values.environment === undefined ? {} : { environment: values.environment }),
      config: values.config,
      directory: values.session === undefined ? values.dir : join(values.dir, values.session),
      sandbox: name !== undefined && sandboxes !== undefined ? some({ name, sandboxes, ...(workspace ? { autoStart: true } : {}) }) : none,
      followQueue: Number(followQueue),
      trace: values.trace === true,
    },
  };
}

/** A session behind the client protocol's service, for one client on standard input and output. */
export interface StdioSession {
  readonly opened: NodeSession;
  readonly service: ClientService;
}

export async function openStdioSession(host: RuntimeHost, harness: HarnessLauncher, options: StdioOptions, directory: string): Promise<StdioSession> {
  const fanout = new NoticeFanout();
  const opened = await openForCommandLine(host, harness, options.config, directory, options.sandbox, (notice) => fanout.publish(notice), options.trace, false, options.environment);
  return { opened, service: new ClientService(opened.session, fanout, { followQueueLimit: options.followQueue, sandbox: opened.sandbox, signals: { kind: 'Files' } }) };
}

/** The observer an interface reports to: the server component, marked with the protocol it speaks (31). */
export function stdioObserver(opened: NodeSession, protocol: string): Observer {
  return opened.signals.observer('server').with([['fwa.server.protocol', protocol]]);
}

/** Why reading standard input stopped: the client closed it, or the process was told to end by a signal. */
export type LinesEnd = 'InputEnded' | 'Signalled';

/**
 * Reads standard input a line at a time until it ends or the process is told to end, giving each line to `line`.
 * Resolves with which it was: after the end of input a running turn is let finish; after a signal it is not
 * (crash-only: the session resumes where it was when it is opened again).
 */
export async function serveLines(line: (text: string) => void | Promise<void>): Promise<LinesEnd> {
  let stopListening = (): void => undefined;
  try {
    return await new Promise<LinesEnd>((resolve, reject) => {
      const signalled = (): void => resolve('Signalled');
      // Taken off again once reading stops, so that a later signal ends the process as it would without them.
      stopListening = () => {
        process.off('SIGINT', signalled);
        process.off('SIGTERM', signalled);
      };
      process.once('SIGINT', signalled);
      process.once('SIGTERM', signalled);
      // A pipe can reach EOF while a request is still opening a session or
      // computing an answer. Keep reading concurrently so cancellation works.
      const pending = new Set<Promise<void>>();
      readLines(process.stdin, (text) => {
        const response = line(text);
        if (!response) return;
        pending.add(response);
        response.then(() => pending.delete(response), reject);
      }).then(() => Promise.all(pending)).then(() => resolve('InputEnded'), reject);
    });
  } finally {
    stopListening();
  }
}

/** Writes one line of the protocol to standard output, waiting while the reader is behind. */
export const writeLine: (text: string) => Promise<void> = lineWriter(process.stdout);
