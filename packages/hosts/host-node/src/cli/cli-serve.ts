// `fwa serve`: the session behind the client protocol over HTTP and a
// WebSocket, with the web client (21.4). Both entry points, Node's and Deno's,
// pass this to the command line.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { signalRedactor } from '@fwa/egress';
import { nodeSecretStore } from '../sign-in/sign-in-store.ts';
import { ClientService, NoticeFanout, clientChannelHandler, clientHttpHandler, validateClientToken } from '@fwa/runtime';
import { openForCommandLine } from './cli-main.ts';
import { policyHeader } from './cli-policy.ts';
import type { ServeLine } from './cli-main.ts';
import type { Option } from '@fwa/core';
import type { HarnessLauncher } from '../evaluation/local.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { startServer } from '../server/server.ts';
import type { RunningServer } from '../server/server.ts';
import { buildVersion, openProcessSignals, sampleMemoryEvery, stderrTelemetry } from '../observability/process-signals.ts';
import { webClientAssets } from '../server/ui-assets.ts';
import { SessionsHome } from '../server/home.ts';
import { makeSandbox, startSandbox } from '../sandbox/sandbox-launch.ts';
import { sandboxSettingsOf } from '../sandbox/sandbox-client.ts';
import { parseNodeSessionConfig } from '../session/node-config.ts';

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
  // Opening a session can resume work. Validate the token before that happens.
  validateClientToken(token);
  if (line.serve.home.kind === 'Some') return serveHome(runtime, harness, line, token, line.serve.home.value.sandboxes);

  const fanout = new NoticeFanout();
  const opened = await openForCommandLine(
    runtime,
    harness,
    line.config,
    line.directory,
    line.sandbox,
    // A fault is logged as an error, which standard error shows (31).
    (notice) => fanout.publish(notice),
    line.trace, false, line.environment,
  );
  let server: RunningServer;
  try {
    const service = new ClientService(opened.session, fanout, { followQueueLimit: followQueue, sandbox: opened.sandbox, signals: { kind: 'Files' } });
    server = await startServer({
      host,
      port,
      api: await clientHttpHandler(service, token),
      channel: await clientChannelHandler(service, token, { helloDeadlineMs: HELLO_DEADLINE_MS, maxWaiting: MAX_WAITING_CHANNELS, log: opened.signals.observer('server') }),
      assets: webClientAssets(),
      log: opened.signals.observer('server'),
      maxConnections: opened.config.server.maxConnections,
    });
  } catch (cause) {
    // The port is taken, say: the session opened for the server ends with its realm before the error is reported.
    await opened.workspace.terminate();
    throw cause;
  }
  // Y2: whoever starts the server sees first what the agent may do without asking.
  process.stderr.write(policyHeader(opened.config));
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

/** `serve --sessions`: every session of the directory, each opened when a page first asks for it (design 32.6). */
async function serveHome(runtime: RuntimeHost, harness: HarnessLauncher, line: ServeLine, token: string, sandboxes: Option<string>): Promise<number> {
  const { host, port, followQueue } = line.serve;
  if (runtime.name !== 'node') throw new Error('`serve --sessions` runs on Node: the Deno launcher grants one session directory, and a server of many opens and makes them by name');
  if (sandboxes.kind === 'Some' && process.env['FWA_SANDBOX_URL'] !== undefined) {
    throw new Error('use private sessions without --sandboxes when FWA_SANDBOX_URL is set');
  }
  const configText = readFileSync(line.config, 'utf8');
  const config = parseNodeSessionConfig(configText);
  // The server's own signals, beside each session's: what failed while no session was being answered is logged here.
  const secretStore = nodeSecretStore(config.secrets, process.env);
  const signals = openProcessSignals({
    settings: config.observability,
    base: line.directory,
    role: 'serve',
    redact: await signalRedactor(secretStore.ids, secretStore.secrets),
    also: stderrTelemetry((text) => process.stderr.write(text), line.trace),
    version: buildVersion(runtime),
    attributes: [['fwa.server.protocol', 'client']],
    now: () => Date.now(),
  });
  const log = signals.observer('server');
  const home = new SessionsHome({
    sessions: line.directory,
    sandboxes,
    token,
    followQueue,
    log,
    openSession: (directory, sandbox, notify) => openForCommandLine(runtime, harness, line.config, directory, sandbox, notify, line.trace, false, line.environment),
    makeWorkspace: async (sandbox) => {
      // A workspace is made with the realm settings of the configuration its sessions are opened with, so they can join it.
      makeSandbox(sandbox, sandboxSettingsOf(config), config.sandboxIdleStopMs, config.observability);
      await startSandbox(runtime, sandbox, 'Detached');
    },
    startWorkspace: async (sandbox) => {
      await startSandbox(runtime, sandbox, 'Detached');
    },
  });
  let server: RunningServer;
  try {
    server = await startServer({
      host,
      port,
      api: (request) => home.handle(request),
      // The home has no WebSocket of its own: each session's is under its name.
      channel: (carrier) => {
        carrier.close({ kind: 'PolicyViolation', reason: 'this server keeps many sessions: each one is at /sessions/<name>/v3/channel' });
        return { receive: () => undefined, closed: () => undefined };
      },
      sessions: { api: (name, request) => home.api(name, request), channel: (name, carrier) => home.channel(name, carrier) },
      assets: webClientAssets({ home: true }),
      log,
      maxConnections: config.server.maxConnections,
    });
  } catch (cause) {
    // As for one session: whatever the home has opened is ended before the error is reported.
    await home.close();
    throw cause;
  }
  process.stderr.write(policyHeader(config));
  const stopSampling = sampleMemoryEvery(signals.observer('host'));
  const where = sandboxes.kind === 'Some' ? `, with the workspaces in ${sandboxes.value},` : '';
  process.stderr.write(`serving the sessions in ${line.directory}${where} at http://${host.includes(':') ? `[${host}]` : host}:${server.port}/ (the token is in ${line.serve.tokenEnv})\n`);

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  stopSampling();
  await server.close();
  await home.close();
  return 0;
}
