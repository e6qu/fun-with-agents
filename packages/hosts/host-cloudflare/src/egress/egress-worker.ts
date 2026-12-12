// The egress Worker (24.4: "Cloudflare: secret bindings of a dedicated egress
// Worker; the agent reaches it by service binding"). It is the egress proxy:
// it applies the rules, attaches the secrets, holds the budgets against the
// usage each call states, and returns the record of every hop, as the relay
// does for a browser. It is the relay's own code (`relayHandler`), served
// here to one caller, the agent object, which it knows by an origin and a
// token. It has no route, so nothing outside the deployment can call it; the
// token is kept as well so that a route added by mistake opens nothing.
//
// The secrets are this Worker's bindings, by the names the configuration
// gives (`secrets.names`). The agent's Worker has none of them.

import { parseSessionConfig } from '@fwa/host-node/assemble';
import { createCredentialMint, keepNowhere, environmentSecrets, fetchTransport, relayHandler, signalRedactor } from '@fwa/egress';
import { consoleTelemetry, observed, observer, relayObserver } from '@fwa/runtime';
import { EGRESS_CALLER_ORIGIN } from './egress-names.ts';
import { CLOUDFLARE_NO_TYPECHECK } from '../agent/no-typecheck.ts';

/** The bindings of the egress Worker. The secrets are bindings too, by the names in the configuration. */
interface EgressEnv {
  readonly CONFIG: string;
  readonly EGRESS_TOKEN: string;
  /** The largest call read, in bytes, and how many may be open at once: settings of this Worker, as of the relay. */
  readonly MAX_REQUEST_BYTES: string;
  readonly MAX_CONCURRENT: string;
  readonly [secret: string]: unknown;
}

let handler: Promise<(request: Request) => Promise<Response>> | undefined;

function count(text: string, name: string): number {
  if (!/^[1-9][0-9]{0,8}$/.test(text)) throw new Error(`${name} must be a whole number of at least 1, not ${JSON.stringify(text)}`);
  return Number(text);
}

/**
 * How many signals the Worker keeps in memory. Nothing reads them here: the
 * console, where the platform's logs have them, is where they are read.
 */
const SIGNALS_KEPT = 1;

async function makeHandler(env: EgressEnv): Promise<(request: Request) => Promise<Response>> {
  // Parsed as the agent object parses it, against the tools of this host; this Worker reads the egress settings of it.
  const config = parseSessionConfig(env.CONFIG, { wasiTools: 'NotOnThisHost', compiledPython: { kind: 'Bundled', wheels: [] }, typecheck: { kind: 'NotOnThisHost', reason: CLOUDFLARE_NO_TYPECHECK } });
  const environment: { [name: string]: string | undefined } = {};
  for (const binding of config.secrets.names) {
    const value: unknown = env[binding.variable];
    environment[binding.variable] = typeof value === 'string' ? value : undefined;
  }
  const secrets = environmentSecrets(config.secrets.names, environment);
  // This Worker holds the secrets: its signals pass the redaction of their values before the console has them (OB5).
  const redact = await signalRedactor(
    config.secrets.names.map((name) => name.id),
    secrets,
  );
  const telemetry = observed(consoleTelemetry(console, SIGNALS_KEPT), config.observability, redact);
  // The platform's own network: only this Worker has it.
  const transport = fetchTransport((input, init) => fetch(input, init));
  return relayHandler({
    parameters: config.egress,
    secrets,
    transport,
    // One mint for the isolate: the calls it serves share the tokens it holds (24.3).
    mint: createCredentialMint({ transport, now: Date.now, keep: keepNowhere }),
    appOrigin: EGRESS_CALLER_ORIGIN,
    token: env.EGRESS_TOKEN,
    maxRequestBytes: count(env.MAX_REQUEST_BYTES, 'MAX_REQUEST_BYTES'),
    maxConcurrent: count(env.MAX_CONCURRENT, 'MAX_CONCURRENT'),
    observe: relayObserver(observer(telemetry, 'relay', Date.now)),
  });
}

export default {
  async fetch(request: Request, env: EgressEnv): Promise<Response> {
    handler ??= makeHandler(env);
    return (await handler)(request);
  },
};
