// `fwa serve`: the session behind the client protocol over HTTP and a
// WebSocket, with the web client (21.4). Both entry points, Node's and Deno's,
// pass this to the command line.

import process from 'node:process';
import { ClientService, NoticeFanout, clientChannelHandler, clientHttpHandler } from '@fwa/runtime';
import { openForCommandLine } from './cli-main.ts';
import { policyHeader } from './cli-policy.ts';
import type { ServeLine } from './cli-main.ts';
import type { HarnessLauncher } from '../evaluation/local.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { startServer } from '../server/server.ts';
import { sampleMemoryEvery } from '../observability/process-signals.ts';
import { webClientAssets } from '../server/ui-assets.ts';

/** How long a WebSocket client has to present the token. A fixed part of the protocol's service, not a setting. */
const HELLO_DEADLINE_MS = 10_000;
/** How many channels may wait for their token at once (W1): a person has one or two pages open. */
const MAX_WAITING_CHANNELS = 16;

/**
 * Serves until the process is told to end, and returns the exit code.
 * `harness` is how this entry point starts a `Local` evaluator's harness, as for every other command.
 */
export async function serve(runtime: RuntimeHost, harness: HarnessLauncher, line: ServeLine): Promise<number> {
  // What was given was checked as the command line was parsed (`parseCommandLine`).
  const { host, port, tokenEnv, followQueue } = line.serve;
  const token = process.env[tokenEnv];
  if (token === undefined || token === '') throw new Error(`the environment variable ${tokenEnv}, named by --token-env, is not set`);

  const fanout = new NoticeFanout();
  const opened = await openForCommandLine(
    runtime,
    harness,
    line.config,
    line.directory,
    line.sandbox,
    // A fault is logged as an error, which standard error shows (31).
    (notice) => fanout.publish(notice),
    line.trace,
  );
  const service = new ClientService(opened.session, fanout, { followQueueLimit: followQueue, sandbox: opened.sandbox, signals: { kind: 'Files' } });
  const server = await startServer({
    host,
    port,
    api: await clientHttpHandler(service, token),
    channel: await clientChannelHandler(service, token, { helloDeadlineMs: HELLO_DEADLINE_MS, maxWaiting: MAX_WAITING_CHANNELS, log: opened.signals.observer('server') }),
    assets: webClientAssets(),
    log: opened.signals.observer('server'),
  });
  // Y2: whoever starts the server sees first what the agent may do without asking.
  process.stderr.write(policyHeader(line.config));
  // A server runs for long: its memory is sampled while it does (OB3).
  const stopSampling = sampleMemoryEvery(opened.signals.observer('host'));
  process.stderr.write(`serving the session in ${line.directory} at http://${host.includes(':') ? `[${host}]` : host}:${server.port}/ (the token is in ${tokenEnv})\n`);

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  stopSampling();
  await server.close();
  await opened.workspace.terminate();
  return 0;
}
