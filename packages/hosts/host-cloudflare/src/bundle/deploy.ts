// A deployment of the Cloudflare host (Node-side, at build time): the built
// Workers laid out as Wrangler deploys them, each with its configuration. It
// deploys nothing and contacts no Cloudflare service: `wrangler deploy` on
// each Worker's configuration, with the owner's account, does (USAGE).
//
// Two Workers, deployed in this order:
// - the egress Worker, with no address of its own (no `workers.dev`, no
//   preview, no route): only the agent's Worker reaches it, by service
//   binding (24.4). Its secrets are the configuration's `secrets.names` and
//   the token it asks of its caller.
// - the agent's Worker, with the session object's class (SQLite storage),
//   the Worker loader for the workspace facet, the service binding to the
//   egress Worker, the web client's static assets, and the address clients
//   reach it at. Its secrets are the two tokens; it holds no other.
//
// The Workers are uploaded as built: Wrangler bundles nothing (`no_bundle`),
// and each module's type is named file by file, as the local configuration
// names them (`workerd-config.ts`). Each Worker's directory holds its modules
// and nothing else, since Wrangler uploads every file there that a rule
// matches.

import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Option } from '@fwa/core';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { CLOUDFLARE_NO_TYPECHECK } from '../agent/no-typecheck.ts';
import { AGENT_FLAGS, EGRESS_FLAGS, SHIPPED_PYTHON_PACKAGES, buildHost } from './build.ts';
import type { WorkerModule } from './build.ts';
import { compatibilityDate, scratchDirectory } from './workerd.ts';

/**
 * The script of the Wrangler this package pins (and the lock file fixes): a
 * deployment is uploaded by it, run with Node, not by one fetched at the time.
 */
export function wranglerScript(): string {
  return join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js');
}

/** Where clients reach the agent's Worker. */
export type AgentAddress =
  /** `<name>.<the account's subdomain>.workers.dev`. */
  | { readonly kind: 'WorkersDev' }
  /** A hostname of a zone on the account, which the platform serves as the Worker's own domain. */
  | { readonly kind: 'CustomDomain'; readonly hostname: string };

export interface DeploymentOptions {
  /** The directory the deployment is written to; it must not exist. */
  readonly out: string;
  readonly agentName: string;
  readonly egressName: string;
  readonly address: AgentAddress;
  /** The configuration, as JSON text: both Workers are given it. */
  readonly configText: string;
  /** A directory holding the lock file's wheels, by their file names. */
  readonly wheels: string;
  /** How many frames may wait for one follower before it is ended (A4). */
  readonly followQueue: number;
  /** The egress Worker's limits, as the relay's: the largest call read, in bytes, and how many may be open at once. */
  readonly maxRequestBytes: number;
  readonly maxConcurrent: number;
  readonly commit: Option<string>;
}

/**
 * One Worker of a deployment: its directory, its configuration in it, and the
 * secrets it is first deployed with. Wrangler refuses to deploy a Worker
 * without the secrets its configuration requires, so the first deploy is
 * given them in a file (`--secrets-file`).
 */
export interface DeployedWorker {
  readonly name: string;
  readonly directory: string;
  readonly config: string;
  readonly secrets: readonly string[];
}

export interface Deployment {
  /** In the order they are deployed: the egress Worker first, since the agent's Worker binds to it. */
  readonly workers: readonly [DeployedWorker, DeployedWorker];
}

/** The secrets of the agent's Worker: the token clients present (21.4), and the one the egress Worker asks of it. */
const AGENT_SECRETS: readonly string[] = ['CLIENT_TOKEN', 'EGRESS_TOKEN'];

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Wrangler's module types, by the kinds the build gives its modules. */
const RULE_TYPES: { readonly [kind in WorkerModule['kind']]: string } = { esModule: 'ESModule', text: 'Text', data: 'Data', wasm: 'CompiledWasm' };

/**
 * The rules that give each module its type, one rule per type naming its
 * files. The main module is the first ES module; a file no rule names is not
 * uploaded, and no file is matched by Wrangler's default rules, since every
 * one is named here first.
 */
function moduleRules(modules: readonly WorkerModule[]): { readonly type: string; readonly globs: readonly string[]; readonly fallthrough: false }[] {
  const byType = new Map<string, string[]>();
  for (const module of modules) {
    if (module.name !== module.file) throw new Error(`the module ${module.name} is written as ${module.file}: Wrangler names a module by its file`);
    const type = RULE_TYPES[module.kind];
    byType.set(type, [...(byType.get(type) ?? []), module.file]);
  }
  // `fallthrough: false` says that the default rules of the same type, which these leave unused, are meant to be.
  return [...byType].map(([type, globs]) => ({ type, globs, fallthrough: false }));
}

/** A Worker's main module: the first the build lists. */
function mainOf(modules: readonly WorkerModule[]): string {
  const main = modules[0];
  if (main === undefined || main.kind !== 'esModule') throw new Error('the build gave a Worker no main module');
  return main.file;
}

function copyModules(from: string, to: string, modules: readonly WorkerModule[]): void {
  mkdirSync(to, { recursive: true });
  for (const module of modules) cpSync(join(from, module.file), join(to, module.file));
}

function check(condition: boolean, problem: string): void {
  if (!condition) throw new Error(problem);
}

/**
 * Refuses options a deployment cannot be written for, before anything is
 * built, and gives the egress Worker's secrets: its own token and the
 * configuration's `secrets.names`.
 */
export function checkDeployment(options: DeploymentOptions): readonly string[] {
  check(WORKER_NAME.test(options.agentName), `the agent's Worker's name ${JSON.stringify(options.agentName)} is not a Worker name: lower-case letters, digits and hyphens, at most 63`);
  check(WORKER_NAME.test(options.egressName), `the egress Worker's name ${JSON.stringify(options.egressName)} is not a Worker name: lower-case letters, digits and hyphens, at most 63`);
  check(options.agentName !== options.egressName, 'the two Workers need names of their own');
  check(options.address.kind === 'WorkersDev' || HOSTNAME.test(options.address.hostname), `${options.address.kind === 'CustomDomain' ? JSON.stringify(options.address.hostname) : ''} is not a hostname`);
  check(Number.isInteger(options.followQueue) && options.followQueue >= 1, 'how many frames may wait for one follower is a whole number, at least 1');
  check(Number.isInteger(options.maxRequestBytes) && options.maxRequestBytes >= 1, 'the largest call the egress Worker reads is a whole number of bytes, at least 1');
  check(Number.isInteger(options.maxConcurrent) && options.maxConcurrent >= 1, 'how many calls the egress Worker has open at once is a whole number, at least 1');
  // Read as both Workers read it, so that a configuration they would refuse is refused here, before anything is uploaded.
  const config = parseSessionConfig(options.configText, { wasiTools: 'NotOnThisHost', compiledPython: { kind: 'Bundled', wheels: [] }, typecheck: { kind: 'NotOnThisHost', reason: CLOUDFLARE_NO_TYPECHECK } });
  const egressSecrets = ['EGRESS_TOKEN', ...config.secrets.names.map((binding) => binding.variable)];
  check(new Set(egressSecrets).size === egressSecrets.length, 'the configuration names a secret EGRESS_TOKEN, which is the egress Worker\'s own token');
  return egressSecrets;
}

/** A Worker's `wrangler.json`, as JSON. */
export type WranglerConfig = { readonly [field: string]: unknown };

/** The two Workers' configurations, for the modules the build gave each. */
export function wranglerConfigs(
  options: DeploymentOptions,
  built: { readonly egress: readonly WorkerModule[]; readonly agent: readonly WorkerModule[] },
  egressSecrets: readonly string[],
  date: string,
): { readonly egress: WranglerConfig; readonly agent: WranglerConfig } {
  const uploaded = (modules: readonly WorkerModule[]) => ({
    main: `worker/${mainOf(modules)}`,
    compatibility_date: date,
    no_bundle: true,
    base_dir: 'worker',
    find_additional_modules: true,
    rules: moduleRules(modules),
  });
  const egress = {
    name: options.egressName,
    ...uploaded(built.egress),
    compatibility_flags: EGRESS_FLAGS,
    // Reached by service binding alone: no address of its own (24.4).
    workers_dev: false,
    preview_urls: false,
    vars: { CONFIG: options.configText, MAX_REQUEST_BYTES: String(options.maxRequestBytes), MAX_CONCURRENT: String(options.maxConcurrent) },
    secrets: { required: egressSecrets },
    // A Worker's signals are console lines: Workers Logs keeps them.
    observability: { enabled: true },
  };
  const agent = {
    name: options.agentName,
    ...uploaded(built.agent),
    compatibility_flags: AGENT_FLAGS,
    ...(options.address.kind === 'WorkersDev'
      ? { workers_dev: true, preview_urls: false }
      : { workers_dev: false, preview_urls: false, routes: [{ pattern: options.address.hostname, custom_domain: true }] }),
    durable_objects: { bindings: [{ name: 'AGENT', class_name: 'Agent' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['Agent'] }],
    worker_loaders: [{ binding: 'LOADER' }],
    services: [{ binding: 'EGRESS', service: options.egressName }],
    // The page is the Worker's at a session's address (21.4); the rest of the client is served by the platform.
    assets: { directory: 'assets', binding: 'ASSETS', run_worker_first: ['/sessions/*'] },
    vars: { CONFIG: options.configText },
    secrets: { required: AGENT_SECRETS },
    observability: { enabled: true },
  };
  return { egress, agent };
}

/** Writes the deployment to `options.out`: a directory for each Worker, holding its `wrangler.json` and what it uploads. */
export async function writeDeployment(options: DeploymentOptions): Promise<Deployment> {
  const egressSecrets = checkDeployment(options);
  mkdirSync(options.out, { recursive: false });
  const scratch = scratchDirectory('cloudflare-deployment');
  try {
    const built = await buildHost({
      out: scratch.path,
      agentEntry: fileURLToPath(new URL('../agent/agent-entry.ts', import.meta.url)),
      agentFlags: AGENT_FLAGS,
      pythonPackages: SHIPPED_PYTHON_PACKAGES,
      wheels: options.wheels,
      followQueue: options.followQueue,
      commit: options.commit,
      minify: true,
    });
    const configs = wranglerConfigs(options, built, egressSecrets, compatibilityDate());
    const egressDirectory = join(options.out, 'egress');
    copyModules(scratch.path, join(egressDirectory, 'worker'), built.egress);
    writeFileSync(join(egressDirectory, 'wrangler.json'), `${JSON.stringify(configs.egress, null, 2)}\n`);
    const agentDirectory = join(options.out, 'agent');
    copyModules(scratch.path, join(agentDirectory, 'worker'), built.agent);
    cpSync(join(scratch.path, built.assets), join(agentDirectory, 'assets'), { recursive: true });
    writeFileSync(join(agentDirectory, 'wrangler.json'), `${JSON.stringify(configs.agent, null, 2)}\n`);
    return {
      workers: [
        { name: options.egressName, directory: egressDirectory, config: join(egressDirectory, 'wrangler.json'), secrets: egressSecrets },
        { name: options.agentName, directory: agentDirectory, config: join(agentDirectory, 'wrangler.json'), secrets: AGENT_SECRETS },
      ],
    };
  } catch (cause) {
    rmSync(options.out, { recursive: true, force: true });
    throw cause;
  } finally {
    scratch.remove();
  }
}
