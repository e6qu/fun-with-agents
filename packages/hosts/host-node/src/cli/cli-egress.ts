// `fwa egress serve`: the egress proxy on its own, for another agent's model
// calls (29.4, I5). The other agent is given this address as its vendor's base
// URL and the token as its API key; the key itself stays in this process's
// environment, read by the egress proxy alone (E4).
//
// It runs no session. What it keeps is the ledger in --dir, which carries the
// budgets across a restart (`edge-ledger.ts`), and its signals (31), in the
// configuration's signal directory under --dir, redacted as a session's are.
// It listens on a loopback address only: the token is the only thing between a
// caller and the key's budget, and it is not meant to cross a network.

import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { EffectId, none, RoleName, some } from '@fwa/core';
import type { HookDefinition, ModelPricing, Option } from '@fwa/core';
import { createCredentialMint, createEgressProxy, edgeHandler, fetchTransport, signalRedactor } from '@fwa/egress';
import { checkSignIns, nodeSecretStore } from '../sign-in/sign-in-store.ts';
import type { EdgeProvider } from '@fwa/egress';
import { unknownHook } from '@fwa/ext';
import type { Hooks, Telemetry } from '@fwa/ports';
import { edgeObserver, hookDefinitions } from '@fwa/runtime';
import type { Config } from '@fwa/runtime';
import { edgeHookGate } from '../egress/edge-hooks.ts';
import { openLedger } from '../egress/edge-ledger.ts';
import { nodeHost } from '../hosts/node-host.ts';
import { buildVersion, openProcessSignals, sampleMemoryEvery, stderrTelemetry } from '../observability/process-signals.ts';
import { startHttpServer } from '../server/server.ts';
import type { RunningServer } from '../server/server.ts';
import { parseNodeSessionConfig } from '../session/node-config.ts';
import { processHookThread } from '../session/hook-thread.ts';
import { INTEROP_USAGE, parsedArguments } from './usage.ts';

/** Every option is required; nothing has a default (principle 3). */
export interface EgressServeStart {
  /** The configuration, as JSON text: the same file a session is run with. */
  readonly configText: string;
  /** Trusted host settings only. Neither callback is loaded from a workspace. */
  readonly configureEgress?: import('../session/node-config.ts').ConfigureEgress;
  readonly resolveSecret?: import('../sign-in/sign-in-store.ts').ResolveSecret;
  readonly role: string;
  /** Where the ledger is kept. */
  readonly directory: string;
  /** Where the secret values are read from, by the egress proxy alone. */
  readonly environment: { readonly [name: string]: string | undefined };
  /** The network transport under the egress proxy. */
  readonly fetch: typeof fetch;
  /** A loopback address. */
  readonly host: string;
  /** 0 asks the system for a free port. */
  readonly port: number;
  readonly token: string;
  readonly maxRequestBytes: number;
  readonly maxConcurrent: number;
  /** Where the proxy's signals also go, after redaction: standard error, or nowhere. */
  readonly also: Telemetry;
  readonly now: () => number;
  /** The build, as each signal's scope names it. */
  readonly version: string;
}

/** Whether `host` is an address of this machine alone: 127.0.0.0/8, ::1, or the name localhost. */
export function isLoopback(host: string): boolean {
  if (host === 'localhost' || host === '::1') return true;
  return isIPv4(host) && host.startsWith('127.');
}

/** The price of each model the configuration names, the served role's own first. */
function priceList(config: Config, role: RoleName): (provider: EdgeProvider, model: string) => Option<ModelPricing> {
  const ordered = [...config.roles.filter((candidate) => candidate.name === role), ...config.roles.filter((candidate) => candidate.name !== role)];
  return (provider, model) => {
    const found = ordered.find((candidate) => candidate.model.provider === provider && candidate.model.model === model);
    return found === undefined ? none : some(found.model.pricing);
  };
}

/** The hook runner for the egress hooks, or none when no hook attaches to an egress point. */
function egressHooks(config: Config): { readonly hooks: Hooks; readonly definitions: readonly HookDefinition[] } {
  const definitions = hookDefinitions(config).filter((hook) => hook.points.includes('BeforeEgress') || hook.points.includes('AfterEgress'));
  if (definitions.length === 0) return { hooks: { run: async (hook) => unknownHook(hook) }, definitions };
  // Only a program hook attaches to an egress point (a decision hook cannot, 27.4); the runner is QuickJS, as in a session.
  const programs = config.hooks.flatMap((hook) => (hook.kind === 'Program' && definitions.some((definition) => definition.name === hook.name) ? [{ name: hook.name, source: hook.source }] : []));
  // On the process's hook thread: a hook that runs to its deadline holds no other request the proxy serves.
  return { hooks: processHookThread().runner(programs, config.processKillGraceMs), definitions };
}

/** Starts the proxy. A configuration it cannot serve the role from is refused before anything listens. */
export async function startEgressServe(options: EgressServeStart): Promise<RunningServer> {
  if (!isLoopback(options.host)) throw new Error(`--listen: ${options.host} is not a loopback address; fwa egress serve listens on this machine alone (127.0.0.1, ::1 or localhost)`);
  const config = parseNodeSessionConfig(options.configText, options.configureEgress);
  const role = config.roles.find((candidate) => candidate.name === options.role)?.name;
  if (role === undefined) throw new Error(`--role: the configuration has no role "${options.role}"; it has ${config.roles.map((candidate) => `"${candidate.name}"`).join(', ')}`);
  // The configuration is refused when it reads unless every role has one (`checkOutputLimits`).
  const outputLimits = config.egressServe.missingOutputLimit.find((entry) => entry.role === role);
  if (outputLimits === undefined) throw new Error(`egressServe.missingOutputLimit has no entry for role "${role}"`);
  if (config.secrets.store !== 'Environment') throw new Error('secrets.store must be "Environment": fwa egress serve reads the keys from its own environment');

  const opened = openLedger(options.directory, role, options.now);
  if (opened.stopped.kind === 'Some') throw new Error(`the ledger in ${options.directory} says this proxy was stopped: ${opened.stopped.value}`);
  const secretStore = nodeSecretStore(config.secrets, options.environment, options.resolveSecret);
  checkSignIns(config.egress.credentials, config.secrets.signIns, [options.directory]);
  const secrets = secretStore.secrets;
  // The proxy holds the keys: its signals pass the same redaction as a session's (OB5).
  const signals = openProcessSignals({
    settings: config.observability,
    base: options.directory,
    role: 'egress-serve',
    redact: await signalRedactor(secretStore.ids, secrets),
    also: options.also,
    version: options.version,
    attributes: [['fwa.role', role]],
    now: options.now,
  });
  const log = signals.observer('egress');
  const observe = edgeObserver(log);
  let stopped: Option<string> = none;
  const { hooks, definitions } = egressHooks(config);
  const transport = fetchTransport(options.fetch);
  // An edge hands no token out: only an agent asks for one (24.3).
  const proxy = createEgressProxy({ parameters: config.egress, secrets, transport, mint: createCredentialMint({ transport, now: options.now, keep: secretStore.keep }), initialUsage: opened.usage, handedOut: [] });
  // Unique in the ledger across restarts: the start time, then the order of the call.
  const started = options.now();
  let made = 0;
  const handler = await edgeHandler({
    proxy,
    role,
    gate: edgeHookGate({
      hooks,
      definitions,
      deadlineMs: config.deadlines.runHook,
      append: opened.append,
      stop: (reason) => {
        stopped = some(reason);
        opened.append({ kind: 'Stopped', reason });
        log.error(`the proxy stopped and refuses every call from now on: ${reason}`);
      },
      observe: observe.within,
    }),
    outputLimits,
    prices: priceList(config, role),
    ledger: opened.ledger,
    nextCall: () => {
      made += 1;
      const id = EffectId.parse(`edge-${started}-${made}`);
      if (!id.ok) throw new Error('a call id is not an effect id');
      return id.value;
    },
    stopped: () => stopped,
    token: options.token,
    maxRequestBytes: options.maxRequestBytes,
    maxConcurrent: options.maxConcurrent,
    observe,
  });
  const server = await startHttpServer({ host: options.host, port: options.port, handler, log: signals.observer('server'), maxConnections: config.server.maxConnections });
  // The proxy runs for long: its memory is sampled while it does (OB3).
  const stopSampling = sampleMemoryEvery(signals.observer('host'));
  return {
    ...server,
    close: () => {
      stopSampling();
      return server.close();
    },
  };
}

/** Runs `fwa egress` with the arguments after its name, until the process is told to end. Returns the exit code. */
export async function egressCommand(args: readonly string[]): Promise<number> {
  const parsed = parsedArguments(() =>
    parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        config: { type: 'string' },
        role: { type: 'string' },
        dir: { type: 'string' },
        listen: { type: 'string' },
        'token-env': { type: 'string' },
        'max-request-bytes': { type: 'string' },
        'max-concurrent': { type: 'string' },
      },
    }),
  );
  if (parsed.ok && (parsed.value.values.help === true || parsed.value.positionals[0] === 'help')) {
    process.stdout.write(`${INTEROP_USAGE}\n`);
    return 0;
  }
  const refuse = (reason: string): number => {
    process.stderr.write(`fwa egress: ${reason}\n\n${INTEROP_USAGE}\n`);
    return 2;
  };
  if (!parsed.ok) return refuse(parsed.error);
  const { values, positionals } = parsed.value;
  if (positionals[0] !== 'serve') return refuse(positionals[0] === undefined ? 'it needs the command: serve' : `there is no command "egress ${positionals[0]}"`);
  if (positionals.length > 1) return refuse(`\`egress serve\` takes no arguments; it was given "${positionals.slice(1).join(' ')}"`);
  const address = values.listen === undefined ? null : /^(.+):([0-9]{1,5})$/.exec(values.listen);
  const count = /^[1-9][0-9]{0,8}$/;
  const tokenEnv = values['token-env'];
  const maxRequestBytes = values['max-request-bytes'];
  const maxConcurrent = values['max-concurrent'];
  if (values.config === undefined) return refuse('it needs --config <file>');
  if (values.role === undefined || values.role === '') return refuse('it needs --role <role>');
  if (values.dir === undefined) return refuse('it needs --dir <usage directory>');
  if (address === null || Number(address[2]) > 65_535) return refuse('it needs --listen <loopback host>:<port>');
  if (tokenEnv === undefined) return refuse('it needs --token-env <variable>');
  if (maxRequestBytes === undefined || !count.test(maxRequestBytes)) return refuse('it needs --max-request-bytes <bytes>, a whole number of at least 1');
  if (maxConcurrent === undefined || !count.test(maxConcurrent)) return refuse('it needs --max-concurrent <calls>, a whole number of at least 1');
  const host = (address[1] ?? '').replace(/^\[(.*)\]$/, '$1');
  const token = process.env[tokenEnv];
  if (token === undefined || token === '') throw new Error(`the environment variable ${tokenEnv}, named by --token-env, is not set`);
  const role = RoleName.parse(values.role);
  if (!role.ok) return refuse(`--role: "${values.role}" is not a role name`);

  const server = await startEgressServe({
    configText: readFileSync(values.config, 'utf8'),
    role: role.value,
    directory: values.dir,
    environment: process.env,
    fetch: globalThis.fetch,
    host,
    port: Number(address[2]),
    token,
    maxRequestBytes: Number(maxRequestBytes),
    maxConcurrent: Number(maxConcurrent),
    also: stderrTelemetry((text) => process.stderr.write(text), false),
    now: Date.now,
    version: buildVersion(nodeHost()),
  });
  const base = `http://${host.includes(':') ? `[${host}]` : host}:${server.port}`;
  process.stderr.write(`fwa egress serve: role "${role.value}" at ${base}/anthropic and ${base}/openai (the token is in ${tokenEnv})\n`);

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.close();
  return 0;
}
