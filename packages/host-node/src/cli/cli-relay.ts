// `fwa relay`: the egress proxy for an agent that runs in a browser (24.4,
// `relay` mode). The browser sends every outbound request here; the rules, the
// bindings and the budgets are this process's own configuration file, and the
// secrets are in its environment. Nothing a caller sends changes them.
//
// It runs no session and has no session directory. Only an entry point whose
// runtime may listen starts it, as with `serve`.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { environmentSecrets, fetchTransport, relayHandler } from '@fwa/egress';
import { parseSessionConfig } from '../session/assemble-session.ts';
import { startHttpServer } from '../server/server.ts';
import type { RunningServer } from '../server/server.ts';

export const RELAY_USAGE = `also:
  fwa relay --config <file> --listen <host>:<port> --token-env <variable>
            --max-request-bytes <bytes> --max-concurrent <calls>

\`relay\` is the egress proxy for an agent in a browser whose configuration
says model access is "relay". It serves the app origin the configuration names
and no other, and every call must present the token read from the environment
variable named. The egress rules and the secrets are this process's own; a
caller cannot send any.`;

/** Every option is required; nothing has a default (principle 3). */
export interface RelayStart {
  /** The configuration, as JSON text: the same file the browser host is served with. */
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
  readonly diagnostics: (line: string) => void;
}

/** Starts the relay. A configuration that does not ask for one is refused. */
export async function startRelay(options: RelayStart): Promise<RunningServer> {
  const config = parseSessionConfig(options.configText);
  if (config.browser.kind !== 'Browser' || config.browser.modelAccess.kind !== 'relay') {
    throw new Error('this configuration does not use a relay: browser.modelAccess.kind must be "relay"');
  }
  const handler = await relayHandler({
    parameters: config.egress,
    secrets: environmentSecrets(config.secrets.names, options.environment),
    transport: fetchTransport(options.fetch),
    appOrigin: config.browser.appOrigin,
    token: options.token,
    maxRequestBytes: options.maxRequestBytes,
    maxConcurrent: options.maxConcurrent,
  });
  return startHttpServer({ host: options.host, port: options.port, handler, diagnostics: options.diagnostics });
}

/** Runs `fwa relay` with the arguments after the command's name, until the process is told to end. Returns the exit code. */
export async function relay(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      listen: { type: 'string' },
      'token-env': { type: 'string' },
      'max-request-bytes': { type: 'string' },
      'max-concurrent': { type: 'string' },
    },
  });
  const address = values.listen === undefined ? null : /^(.+):([0-9]{1,5})$/.exec(values.listen);
  const count = /^[1-9][0-9]{0,8}$/;
  const tokenEnv = values['token-env'];
  const maxRequestBytes = values['max-request-bytes'];
  const maxConcurrent = values['max-concurrent'];
  if (positionals.length > 0 || values.config === undefined || address === null || tokenEnv === undefined || maxRequestBytes === undefined || !count.test(maxRequestBytes) || maxConcurrent === undefined || !count.test(maxConcurrent)) {
    process.stderr.write(`${RELAY_USAGE}\n`);
    return 2;
  }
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
    diagnostics: (text) => process.stderr.write(text),
  });
  process.stderr.write(`relaying at http://${host.includes(':') ? `[${host}]` : host}:${server.port}/ (the token is in ${tokenEnv})\n`);

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.close();
  return 0;
}
