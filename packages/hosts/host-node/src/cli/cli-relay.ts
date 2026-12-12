// `fwa relay`: the egress proxy for an agent that runs in a browser (24.4,
// `relay` mode). The browser sends every outbound request here; the rules, the
// bindings and the budgets are this process's own configuration file, and the
// secrets are in its environment. Nothing a caller sends changes them.
//
// It runs no session and has no session directory. Only an entry point whose
// runtime may listen starts it, as with `serve`.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { createCredentialMint, fetchTransport, relayHandler, signalRedactor } from '@fwa/egress';
import { checkSignIns, nodeSecretStore } from '../sign-in/sign-in-store.ts';
import type { Telemetry } from '@fwa/ports';
import { describeConfigError, parseRelaySettings, relayObserver } from '@fwa/runtime';
import { buildVersion, openProcessSignals, sampleMemoryEvery, stderrTelemetry } from '../observability/process-signals.ts';
import { nodeHost } from '../hosts/node-host.ts';
import { startHttpServer } from '../server/server.ts';
import { RELAY_USAGE, parsedArguments } from './usage.ts';
import type { RunningServer } from '../server/server.ts';

/** Every option is required; nothing has a default (principle 3). */
export interface RelayStart {
  /**
   * The relay's configuration, as JSON text: the egress, browser and server settings
   * of the configuration the browser host is served with, and nothing else (29.2).
   */
  readonly configText: string;
  /** Where the secret values are read from, by the egress proxy alone (24.4). */
  readonly environment: { readonly [name: string]: string | undefined };
  /** The network transport under the egress proxy. */
  readonly fetch: typeof fetch;
  readonly host: string;
  /** 0 asks the system for a free port. */
  readonly port: number;
  /** What every caller must present. It is this relay's own secret and opens no upstream. */
  readonly token: string;
  readonly maxRequestBytes: number;
  readonly maxConcurrent: number;
  /** What a relative `observability.directory` is under: the directory of the relay's configuration file (31). */
  readonly base: string;
  /** Where the relay's signals also go, after redaction: standard error, or nowhere. */
  readonly also: Telemetry;
  readonly now: () => number;
  /** The build, as each signal's scope names it. */
  readonly version: string;
}

/** Starts the relay. A configuration that does not ask for one is refused. */
export async function startRelay(options: RelayStart): Promise<RunningServer> {
  const parsed = parseRelaySettings(options.configText);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  const config = parsed.value;
  if (config.browser.kind !== 'Browser' || config.browser.modelAccess.kind !== 'relay') {
    throw new Error('this configuration does not use a relay: browser.modelAccess.kind must be "relay"');
  }
  const secretStore = nodeSecretStore(config.secrets, options.environment);
  checkSignIns(config.egress.credentials, config.secrets.signIns, []);
  const secrets = secretStore.secrets;
  // The relay holds the secrets: its signals pass the same redaction as a session's (OB5).
  const signals = openProcessSignals({
    settings: config.observability,
    base: options.base,
    role: 'relay',
    redact: await signalRedactor(secretStore.ids, secrets),
    also: options.also,
    version: options.version,
    attributes: [],
    now: options.now,
  });
  const transport = fetchTransport(options.fetch);
  const handler = await relayHandler({
    parameters: config.egress,
    secrets,
    transport,
    // One mint for the relay: the calls it serves share the tokens it holds (24.3).
    mint: createCredentialMint({ transport, now: options.now, keep: secretStore.keep }),
    appOrigin: config.browser.appOrigin,
    token: options.token,
    maxRequestBytes: options.maxRequestBytes,
    maxConcurrent: options.maxConcurrent,
    observe: relayObserver(signals.observer('relay')),
  });
  const server = await startHttpServer({ host: options.host, port: options.port, handler, log: signals.observer('server'), maxConnections: config.server.maxConnections });
  // A relay runs for long: its memory is sampled while it does (OB3).
  const stopSampling = sampleMemoryEvery(signals.observer('host'));
  return {
    ...server,
    close: () => {
      stopSampling();
      return server.close();
    },
  };
}

/** Runs `fwa relay` with the arguments after the command's name, until the process is told to end. Returns the exit code. */
export async function relay(args: readonly string[]): Promise<number> {
  const parsed = parsedArguments(() =>
    parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        config: { type: 'string' },
        listen: { type: 'string' },
        'token-env': { type: 'string' },
        'max-request-bytes': { type: 'string' },
        'max-concurrent': { type: 'string' },
      },
    }),
  );
  if (parsed.ok && (parsed.value.values.help === true || parsed.value.positionals[0] === 'help')) {
    process.stdout.write(`${RELAY_USAGE}\n`);
    return 0;
  }
  const refuse = (reason: string): number => {
    process.stderr.write(`fwa relay: ${reason}\n\n${RELAY_USAGE}\n`);
    return 2;
  };
  if (!parsed.ok) return refuse(parsed.error);
  const { values, positionals } = parsed.value;
  const address = values.listen === undefined ? null : /^(.+):([0-9]{1,5})$/.exec(values.listen);
  const count = /^[1-9][0-9]{0,8}$/;
  const tokenEnv = values['token-env'];
  const maxRequestBytes = values['max-request-bytes'];
  const maxConcurrent = values['max-concurrent'];
  if (positionals.length > 0) return refuse(`it takes no arguments; it was given "${positionals.join(' ')}"`);
  if (values.config === undefined) return refuse('it needs --config <file>');
  if (address === null || Number(address[2]) > 65_535) return refuse('it needs --listen <host>:<port>');
  if (tokenEnv === undefined) return refuse('it needs --token-env <variable>');
  if (maxRequestBytes === undefined || !count.test(maxRequestBytes)) return refuse('it needs --max-request-bytes <bytes>, a whole number of at least 1');
  if (maxConcurrent === undefined || !count.test(maxConcurrent)) return refuse('it needs --max-concurrent <calls>, a whole number of at least 1');
  const host = (address[1] ?? '').replace(/^\[(.*)\]$/, '$1');
  const token = process.env[tokenEnv];
  if (token === undefined || token === '') throw new Error(`the environment variable ${tokenEnv}, named by --token-env, is not set`);

  const server = await startRelay({
    configText: readFileSync(values.config, 'utf8'),
    environment: process.env,
    fetch: globalThis.fetch,
    host,
    port: Number(address[2]),
    token,
    maxRequestBytes: Number(maxRequestBytes),
    maxConcurrent: Number(maxConcurrent),
    base: dirname(resolve(values.config)),
    also: stderrTelemetry((text) => process.stderr.write(text), false),
    now: Date.now,
    version: buildVersion(nodeHost()),
  });
  process.stderr.write(`relaying at http://${host.includes(':') ? `[${host}]` : host}:${server.port}/ (the token is in ${tokenEnv})\n`);

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.close();
  return 0;
}
