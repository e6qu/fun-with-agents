// A deployment of the Cloudflare host, as the owner would make one: the
// deploy command writes it and says what to run, and each command it says is
// run as said, with `--dry-run`, by the Wrangler this package pins. A dry run
// reads the configuration, checks the bindings and collects the modules and
// the static assets as an upload would, and stops before contacting
// Cloudflare: no account, no token and no network are used. What only the
// platform checks (the startup and memory limits, facets and the Worker
// loader, a custom domain) is not tried here (STATUS, "The Cloudflare host").

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { scratchDirectory } from '../src/bundle/workerd.ts';
import { WHEEL_CACHE, cloudflareConfig } from './support/host.ts';

/** The platform's limit on a Worker's size: 64 MiB before compression, on every plan, and no limit after it (as Wrangler 4.170.0 checks it). */
const MAX_WORKER_KIB = 64 * 1024;

const scratch = scratchDirectory('deploy-test');
after(() => scratch.remove());

/** Wrangler's environment: none of the caller's Cloudflare credentials, no metrics, and its files in the scratch directory. */
function wranglerEnvironment(): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !name.startsWith('CLOUDFLARE_') && !name.startsWith('CF_'));
  return {
    ...Object.fromEntries(kept),
    WRANGLER_SEND_METRICS: 'false',
    XDG_CONFIG_HOME: join(scratch.path, 'config'),
    WRANGLER_LOG_PATH: join(scratch.path, 'logs'),
    CI: 'true',
    NO_COLOR: '1',
  };
}

const plain = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, '');

interface Step {
  readonly command: readonly string[];
  /** The secrets the step's file is to hold. */
  readonly secrets: readonly string[];
}

let printed = '';
let steps: readonly Step[] = [];

before(() => {
  const config = join(scratch.path, 'config.json');
  writeFileSync(config, cloudflareConfig());
  const cli = fileURLToPath(new URL('../src/bundle/deploy-cli.ts', import.meta.url));
  const written = spawnSync(
    process.execPath,
    [cli, '--out', join(scratch.path, 'deployment'), '--config', config, '--agent-name', 'fwa-agent', '--egress-name', 'fwa-egress', '--address', 'workers.dev', '--wheels', WHEEL_CACHE, '--follow-queue', '1000', '--max-request-bytes', '4000000', '--max-concurrent', '8'],
    { encoding: 'utf8' },
  );
  assert.equal(written.status, 0, written.stderr);
  printed = written.stdout;
  steps = [...printed.matchAll(/^ {2}node (\S+) deploy --config (\S+) --secrets-file <a JSON file of ([A-Z_, ]+)>$/gm)].map((match) => ({
    command: [match[1] ?? '', 'deploy', '--config', match[2] ?? ''],
    secrets: (match[3] ?? '').split(', '),
  }));
});

test('the deploy command writes both Workers and says to deploy the egress Worker first, each with the secrets it needs, by the pinned Wrangler', () => {
  assert.equal(steps.length, 2, printed);
  const [egress, agent] = steps;
  assert.ok(egress !== undefined && agent !== undefined);
  assert.match(egress.command[3] ?? '', /\/deployment\/egress\/wrangler\.json$/);
  assert.match(agent.command[3] ?? '', /\/deployment\/agent\/wrangler\.json$/);
  assert.match(egress.command[0] ?? '', /\/wrangler\/bin\/wrangler\.js$/);
  assert.deepEqual(egress.secrets, ['EGRESS_TOKEN', 'ANTHROPIC_API_KEY']);
  assert.deepEqual(agent.secrets, ['CLIENT_TOKEN', 'EGRESS_TOKEN']);
  assert.match(printed, /at least 32 characters, and EGRESS_TOKEN is the same value in both files/);
});

/**
 * Runs a step as printed, with `--dry-run`, from a directory other than the
 * Worker's own. At the debug level Wrangler also lists the static assets it
 * read.
 */
function dryRun(step: Step, name: string, level: 'log' | 'debug'): { readonly output: string; readonly uploaded: readonly string[]; readonly totalKib: number } {
  const secrets = join(scratch.path, `${name}-secrets.json`);
  writeFileSync(secrets, JSON.stringify(Object.fromEntries(step.secrets.map((secret) => [secret, `a-stand-in-for-${secret}-of-this-test-only`]))));
  const outdir = join(scratch.path, `${name}-upload`);
  const [script, ...args] = step.command;
  const ran = spawnSync(process.execPath, [script ?? '', ...args, '--secrets-file', secrets, '--dry-run', '--outdir', outdir], {
    cwd: scratch.path,
    env: { ...wranglerEnvironment(), WRANGLER_LOG: level },
    encoding: 'utf8',
    timeout: 240_000,
  });
  const output = plain(`${ran.stdout}${ran.stderr}`);
  assert.equal(ran.status, 0, output);
  assert.match(output, /--dry-run: exiting now\./);
  // Wrangler says nothing about the configuration: the only warning is the one about this machine's proxy, where there is one.
  const warnings = output.split('\n').filter((line) => line.includes('WARNING') && !line.includes('Proxy environment variables detected'));
  assert.deepEqual(warnings, [], output);
  const total = /Total Upload: ([0-9.]+) KiB/.exec(output);
  assert.ok(total?.[1] !== undefined, output);
  return { output, uploaded: readdirSync(outdir).filter((file) => file !== 'README.md').sort(), totalKib: Number(total[1]) };
}

/** What is under `directory`, files and directories, as Wrangler names static assets: from the directory, with a leading slash. */
function entriesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true }).map((entry) => `/${String(entry)}`).sort();
}

/** The static assets Wrangler says it read: the lines after its count that name one. */
function assetsRead(output: string): string[] {
  const lines = output.split('\n');
  const start = lines.findIndex((line) => /Read \d+ files from the assets directory/.test(line));
  assert.ok(start >= 0, output);
  const read: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('/')) break;
    read.push(line.trim());
  }
  return read.sort();
}

test('Wrangler takes the egress Worker as written: its one module, its limits and the configuration as variables, its secrets, and no other binding', { timeout: 300_000 }, (t) => {
  const step = steps[0];
  assert.ok(step !== undefined);
  const run = dryRun(step, 'egress', 'log');
  t.diagnostic(`egress Worker: ${run.totalKib} KiB before compression`);
  const directory = join(scratch.path, 'deployment', 'egress', 'worker');
  assert.deepEqual(run.uploaded, readdirSync(directory).sort(), 'every module the build wrote is uploaded, and nothing else');
  assert.match(run.output, /env\.MAX_REQUEST_BYTES \("4000000"\)\s+Environment Variable/);
  assert.match(run.output, /env\.MAX_CONCURRENT \("8"\)\s+Environment Variable/);
  assert.match(run.output, /env\.CONFIG \("\{/);
  assert.match(run.output, /env\.EGRESS_TOKEN \("\(hidden\)"\)/);
  assert.match(run.output, /env\.ANTHROPIC_API_KEY \("\(hidden\)"\)/);
  assert.doesNotMatch(run.output, /Durable Object|Worker Loader|Assets/);
  assert.ok(run.totalKib < MAX_WORKER_KIB);
});

test('Wrangler takes the agent\'s Worker as written: every module of the build, the static assets, the session object, the loader, the egress Worker, two secrets, and within the platform\'s size', { timeout: 300_000 }, (t) => {
  const step = steps[1];
  assert.ok(step !== undefined);
  const run = dryRun(step, 'agent', 'debug');
  t.diagnostic(`agent's Worker: ${run.totalKib} KiB before compression, of ${MAX_WORKER_KIB} KiB`);
  const directory = join(scratch.path, 'deployment', 'agent');
  assert.deepEqual(run.uploaded, readdirSync(join(directory, 'worker')).sort(), 'every module the build wrote is uploaded, and nothing else');
  // Every file the build wrote for the web client is read, and `_headers` is taken as the assets' headers, not served as one of them.
  assert.deepEqual(assetsRead(run.output), entriesUnder(join(directory, 'assets')));
  assert.match(run.output, /^Ignoring asset: _headers$/m);
  assert.match(run.output, /env\.AGENT \(Agent\)\s+Durable Object/);
  assert.match(run.output, /env\.EGRESS \(fwa-egress\)\s+Worker/);
  assert.match(run.output, /env\.ASSETS\s+Assets/);
  assert.match(run.output, /env\.LOADER\s+Worker Loader/);
  assert.match(run.output, /env\.CLIENT_TOKEN \("\(hidden\)"\)/);
  assert.match(run.output, /env\.EGRESS_TOKEN \("\(hidden\)"\)/);
  assert.doesNotMatch(run.output, /ANTHROPIC_API_KEY/, 'the agent\'s Worker holds no upstream secret');
  assert.ok(run.totalKib < MAX_WORKER_KIB, `${run.totalKib} KiB`);
});
