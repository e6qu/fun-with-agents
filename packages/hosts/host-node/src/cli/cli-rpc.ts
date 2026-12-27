// `fwa rpc`: one session over standard input and output, one JSON message per
// line (29.5). `--dialect fwa` is the client protocol (version 3) as the
// WebSocket channel carries it, `--dialect pi` is pi's RPC mode, translated
// into the same protocol's calls. The client started this process and has the
// session's directory already, so no token is asked for.
//
// When standard input ends, a turn that is running is let finish first: a
// script that pipes in a prompt and closes its end gets the whole turn. A
// signal ends the process at once, and the session resumes where it was when
// it is opened again (crash-only).

import { basename } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { formatTraceparent, some } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { MAIN_AGENT, channelCalls } from '@fwa/runtime';
import type { Observer, OpenSpan } from '@fwa/runtime';
import { openStdioSession, serveLines, stdioObserver, stdioOptions, writeLine } from './cli-stdio.ts';
import type { StdioSession } from './cli-stdio.ts';
import { INTEROP_USAGE, parsedArguments } from './usage.ts';
import type { HarnessLauncher } from '../evaluation/local.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { LocalChannel } from '../interop/local-channel.ts';
import { PiRpc } from '../interop/pi/pi-rpc.ts';
import type { NodeSession } from '../session/open-session.ts';

type Dialect = 'fwa' | 'pi';

/** Resolves once the main agent has no turn running and no hook still answering for the last one. */
export async function untilAtRest(opened: NodeSession): Promise<void> {
  for (;;) {
    const state = opened.session.stateOf(MAIN_AGENT);
    if ((state.phase.kind === 'Idle' || state.phase.kind === 'Stopped') && state.asides.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The client protocol, a call a line and a reply a line: what the WebSocket channel does after `Hello`. */
async function fwaDialect(stdio: StdioSession, observe: Observer): Promise<void> {
  const failed = (cause: unknown): void => {
    observe.error(`fwa rpc failed while answering: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);
    process.exit(1);
  };
  /** Each call's span, ended when its answer or refusal is written. */
  const spans = new Map<number, OpenSpan>();
  const send = async (reply: client.ChannelReply): Promise<void> => {
    // An unfollow is answered by the follow's `Ended`.
    if (reply.kind === 'Answer' || reply.kind === 'Refused' || reply.kind === 'Ended') {
      const span = spans.get(reply.id);
      spans.delete(reply.id);
      span?.end(reply.kind === 'Refused' ? { kind: 'Error', message: `${reply.error.kind}: ${reply.error.detail}` } : { kind: 'Ok' });
    }
    await writeLine(client.channelReply.encode(reply));
  };
  const calls = channelCalls(stdio.service, send, failed);
  await send({ kind: 'Welcome', info: stdio.service.info() });
  const end = await serveLines((text) => {
    const parsed = parseJson(client.channelCall, text);
    if (!parsed.ok) {
      // Unlike a WebSocket, standard input is not ended for one bad line: the reply says why, and the next line is read.
      observe.warn(`a line from the client does not parse at ${parsed.error.path}`);
      return send({ kind: 'Refused', id: 0, error: { kind: 'BadRequest', detail: `the line does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` } });
    }
    const call = parsed.value;
    if (call.kind === 'Hello') {
      return send({ kind: 'Refused', id: 0, error: { kind: 'BadRequest', detail: 'there is no Hello on standard input: the client that started this process has the session already' } });
    }
    observe.count('fwa.server.requests', '{request}', 1, [['rpc.method', call.kind]]);
    const span = observe.start(`rpc ${call.kind}`, 'Server', [['rpc.method', call.kind], ['rpc.request.id', String(call.id)]]);
    // A follow's span ends with its answer (`Following`): it is one request, and the frames it sends after are the
    // conversation's. A call that reuses the id of one not yet answered cannot be told apart from it by its reply.
    if (spans.has(call.id)) span.end({ kind: 'Error', message: `id ${call.id} is in use by a call not yet answered` });
    else spans.set(call.id, span);
    // A message or command sent without a trace continues this request's, so its turn is under this span (OB2).
    const trace = some(formatTraceparent(span.context));
    if (call.kind === 'Send' && call.request.trace.kind === 'None') return calls.call({ ...call, request: { ...call.request, trace } });
    if (call.kind === 'Command' && call.request.trace.kind === 'None') return calls.call({ ...call, request: { ...call.request, trace } });
    return calls.call(call);
  });
  if (end === 'InputEnded') await untilAtRest(stdio.opened);
  calls.closeAll();
}

/** pi's RPC mode, on the same service. */
async function piDialect(stdio: StdioSession, observe: Observer, directory: string, sessionName: string | undefined): Promise<void> {
  const channel = new LocalChannel(stdio.service, (cause) => {
    observe.error(`fwa rpc --dialect pi failed while answering: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);
    process.exit(1);
  });
  const pi = new PiRpc({ channel, write: (record) => writeLine(JSON.stringify(record)), observe, sessionId: basename(directory), sessionName });
  await pi.start();
  if ((await serveLines((text) => pi.receive(text))) === 'InputEnded') await untilAtRest(stdio.opened);
  pi.close();
}

/** Runs `fwa rpc` with the arguments after its name, until the client closes standard input. Returns the exit code. */
export async function rpcCommand(host: RuntimeHost, harness: HarnessLauncher, args: readonly string[]): Promise<number> {
  const parsed = parsedArguments(() =>
    parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        dialect: { type: 'string' },
        config: { type: 'string' },
        environment: { type: 'string' },
        workspace: { type: 'string' },
        workspaces: { type: 'string' },
        dir: { type: 'string' },
        session: { type: 'string' },
        sandbox: { type: 'string' },
        sandboxes: { type: 'string' },
        'follow-queue': { type: 'string' },
        trace: { type: 'boolean' },
      },
    }),
  );
  const wrong = (reason: string): number => {
    // Standard output belongs to the protocol, even for a mistake.
    process.stderr.write(`fwa rpc: ${reason}\n\n${INTEROP_USAGE}\n`);
    return 2;
  };
  if (!parsed.ok) return wrong(parsed.error);
  const { values, positionals } = parsed.value;
  if (values.help === true || positionals[0] === 'help') {
    process.stderr.write(`${INTEROP_USAGE}\n`);
    return 0;
  }
  if (positionals.length > 0) return wrong(`\`rpc\` takes no arguments; it was given "${positionals.join(' ')}"`);
  const dialect: Dialect | undefined = values.dialect === 'fwa' || values.dialect === 'pi' ? values.dialect : undefined;
  if (dialect === undefined) return wrong(values.dialect === undefined ? '`rpc` needs --dialect fwa or --dialect pi' : `there is no dialect "${values.dialect}": it is fwa or pi`);
  const options = stdioOptions('rpc', values);
  if (!options.ok) return wrong(options.error);

  const stdio = await openStdioSession(host, harness, options.value, options.value.directory);
  const observe = stdioObserver(stdio.opened, dialect === 'fwa' ? 'rpc' : 'pi');
  process.stderr.write(`fwa rpc: the ${dialect} dialect, session in ${options.value.directory}\n`);
  try {
    if (dialect === 'fwa') await fwaDialect(stdio, observe);
    else await piDialect(stdio, observe, options.value.directory, values.session);
  } finally {
    await stdio.opened.workspace.terminate();
  }
  return 0;
}
