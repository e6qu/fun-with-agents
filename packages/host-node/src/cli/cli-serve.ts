// `fwa serve`: the session behind the client protocol over HTTP and a
// WebSocket, with the web client (21.4). Both entry points, Node's and Deno's,
// pass this to the command line.

import process from 'node:process';
import { ClientService, NoticeFanout, clientChannelHandler, clientHttpHandler } from '@fwa/runtime';
import { openForCommandLine } from './cli-main.ts';
import type { CommandLine } from './cli-main.ts';
import type { HarnessLauncher } from '../evaluation/local.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { startServer } from '../server/server.ts';
import { webClientAssets } from '../server/ui-assets.ts';

/** How long a WebSocket client has to present the token. A fixed part of the protocol's service, not a setting. */
const HELLO_DEADLINE_MS = 10_000;
/** How many channels may wait for their token at once (W1): a person has one or two pages open. */
const MAX_WAITING_CHANNELS = 16;

export const SERVE_USAGE = `also:
  fwa serve --config <file> --dir <session directory> --listen <host>:<port>
            --token-env <variable> --follow-queue <frames>
            [--sandbox <name> --sandboxes <directory>]

\`serve\` runs the session behind the client protocol, over HTTP and over a
WebSocket at /v2/channel, and the web client: the token every client must
present is read from the environment variable named, and --follow-queue is
how many frames may wait for one slow client before it is made to reattach.`;

/**
 * Serves until the process is told to end, and returns the exit code.
 * `harness` is how this entry point starts a `Local` evaluator's harness, as for every other command.
 */
export async function serve(runtime: RuntimeHost, harness: HarnessLauncher, line: CommandLine): Promise<number> {
  const address = line.listen.kind === 'Some' ? /^(.+):([0-9]{1,5})$/.exec(line.listen.value) : null;
  if (address === null || line.tokenEnv.kind === 'None' || line.followQueue.kind === 'None' || !/^[1-9][0-9]{0,8}$/.test(line.followQueue.value)) {
    process.stderr.write(`${SERVE_USAGE}\n`);
    return 2;
  }
  const host = (address[1] ?? '').replace(/^\[(.*)\]$/, '$1');
  const port = Number(address[2]);
  const tokenEnv = line.tokenEnv.value;
  const token = process.env[tokenEnv];
  if (token === undefined || token === '') throw new Error(`the environment variable ${tokenEnv}, named by --token-env, is not set`);

  const fanout = new NoticeFanout();
  const opened = await openForCommandLine(
    runtime,
    harness,
    line.config,
    line.directory,
    line.sandbox,
    (notice) => {
      if (notice.kind === 'Fault') process.stderr.write(`! core fault in ${notice.actor}: ${notice.detail}\n`);
      fanout.publish(notice);
    },
    line.trace,
  );
  const service = new ClientService(opened.session, fanout, { followQueueLimit: Number(line.followQueue.value), sandbox: opened.sandbox });
  const server = await startServer({
    host,
    port,
    api: await clientHttpHandler(service, token),
    channel: await clientChannelHandler(service, token, { helloDeadlineMs: HELLO_DEADLINE_MS, maxWaiting: MAX_WAITING_CHANNELS, diagnostics: (text) => process.stderr.write(text) }),
    assets: webClientAssets(),
    diagnostics: (text) => process.stderr.write(text),
  });
  process.stderr.write(`serving the session in ${line.directory} at http://${host.includes(':') ? `[${host}]` : host}:${server.port}/ (the token is in ${tokenEnv})\n`);

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.close();
  await opened.workspace.terminate();
  return 0;
}
