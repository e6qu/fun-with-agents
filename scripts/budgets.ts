// The budgets of design 3.8, measured and enforced (section 13, "Budgets").
// Run with: pnpm run budgets
//
// Every budget of 3.8 is named in the output: measured and within its limit,
// measured and over it, or not measured with the reason. The command fails
// when one is over. A limit is the design's; it is never raised here to make
// a measurement pass.
//
// Two measurements depend on things outside the code, and each has a
// committed baseline in `budgets-baseline.json`:
//
// - Startup heap has no fixed limit in 3.8: "measured per commit; regression
//   fails the build". The baseline holds the last accepted figure and a
//   tolerance. Recording a new one is `--record-heap-baseline`, a reviewed
//   edit of that file.
// - Recovery time depends on the machine. A budget in seconds means seconds
//   on some machine, so the baseline names one, the reference machine, by how
//   long a fixed piece of work (the calibration below) takes on it. Every run
//   times the same work on the machine it runs on and scales what it measured
//   by the ratio. Both times are the best of several runs: other load on the
//   machine can only add time, so the smallest is the nearest to the cost of
//   the code. A slow or busy CI runner therefore neither fails the check nor
//   hides a real regression. Naming a new reference machine is
//   `--record-reference-machine`, also a reviewed edit.
//
// Startup heap and recovery are measured on each host this repository has:
// Node, Deno (which must be on PATH) and the browser host in Chromium (the one
// the pinned Playwright runs, which must be installed), each by the same
// method and against the same limits. Each host's heap has a baseline of its
// own: three runtimes' heaps are not comparable with each other.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { fields, integer, list, number, parseJson, string } from '../packages/agent/codec/src/index.ts';
import type { Codec } from '../packages/agent/codec/src/index.ts';
import { ENTRIES, buildBrowserHost } from '../packages/hosts/host-browser/src/node/build.ts';
import { NO_REMOTE_CODE, nodeToolRegistry } from '../packages/hosts/host-node/src/index.ts';
import { sandboxPaths } from '../packages/hosts/host-node/src/sandbox/sandbox-protocol.ts';
import { PYODIDE_PINS } from '../packages/sandbox/python/src/install/install.ts';
import { describeConfigError, parseConfig, parseRealmSettings, parseRelaySettings } from '../packages/agent/runtime/src/index.ts';
import { AGENT_BUNDLE, CORE_BUNDLE, measureBundle } from './measure-bundles.ts';
import { measureCloudflareHost } from '../packages/hosts/host-cloudflare/src/bundle/measure.ts';

const repository = fileURLToPath(new URL('..', import.meta.url));
const probe = join(repository, 'scripts/budget-probe.ts');
const browserProbe = join(repository, 'packages/hosts/host-browser/test-browser/budget.ts');
const baselineFile = join(repository, 'scripts/budgets-baseline.json');

// --- the limits of 3.8 ----------------------------------------------------------------
// Sizes sent over a network are read as decimal (150 KB is 150,000 bytes), the
// stricter reading. Memory is read as binary (8 MB is 8 MiB), as assumption V5
// measured it.

const PAGE_CACHE_LIMIT_BYTES = 8 * 1024 * 1024;
/** The browser host's realm Worker script, gzipped (3.8, added 2026-12-11). */
const REALM_SCRIPT_LIMIT_BYTES = 2_500_000;
/** A named sandbox's process with four sessions joined, on Node or Deno (3.8, added 2026-12-11). */
const SANDBOX_HEAP_LIMIT_BYTES = 32 * 1024 * 1024;
const RECOVERY_LIMIT_MS = 1000;
const RECOVERY_EVENTS = 10_000;
/** How many times recovery and the calibration are timed, in turn. The smallest of each is used. */
const TIMED_RUNS = 9;

/** Every configuration in `examples/`, read from the directory so that one added there is never left out. */
function shippedConfigurations(): readonly string[] {
  const files = readdirSync(join(repository, 'examples'))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => `examples/${name}`);
  if (files.length === 0) throw new Error('examples/ holds no configuration: the page cache budget has nothing to read');
  return files;
}

// --- the baseline ------------------------------------------------------------------

interface Baseline {
  readonly startupHeap: {
    /** The Node version the figures were recorded on. Another major version needs a new baseline. */
    readonly node: string;
    /** Heap in use once the agent's code is loaded. */
    readonly loadedBytes: number;
    /** Heap in use with a new session open, before its first request. */
    readonly readyBytes: number;
    /** How far above the baseline a measurement may be before it is a regression. */
    readonly tolerancePercent: number;
  };
  /** The same on the Deno host. */
  readonly startupHeapDeno: {
    readonly deno: string;
    readonly loadedBytes: number;
    readonly readyBytes: number;
    readonly tolerancePercent: number;
  };
  /**
   * The same for the agent's Worker of the browser host, with the browser as it
   * names itself; one for each major version it is measured on, since a heap on
   * one is not comparable with another (CI runs the pinned Playwright's browser,
   * which may not be the one a development machine has). Its heap before the
   * session is opened is not read.
   */
  readonly startupHeapBrowser: readonly {
    readonly browser: string;
    readonly readyBytes: number;
    readonly tolerancePercent: number;
  }[];
  readonly referenceMachine: {
    readonly description: string;
    /** The best time of the calibration on it. */
    readonly calibrationMs: number;
  };
}

const baselineCodec: Codec<Baseline> = fields<Baseline>({
  startupHeap: fields({ node: string, loadedBytes: integer, readyBytes: integer, tolerancePercent: number }),
  startupHeapDeno: fields({ deno: string, loadedBytes: integer, readyBytes: integer, tolerancePercent: number }),
  startupHeapBrowser: list(fields({ browser: string, readyBytes: integer, tolerancePercent: number })),
  referenceMachine: fields({ description: string, calibrationMs: number }),
});

function readBaseline(): Baseline {
  const parsed = parseJson(baselineCodec, readFileSync(baselineFile, 'utf8'));
  if (!parsed.ok) throw new Error(`scripts/budgets-baseline.json does not parse at ${parsed.error.path}: expected ${parsed.error.expected}`);
  return parsed.value;
}

function writeBaseline(baseline: Baseline): void {
  writeFileSync(baselineFile, `${JSON.stringify(JSON.parse(baselineCodec.encode(baseline)), null, 2)}\n`);
}

// --- measurements in a process of their own -------------------------------------------

type Runtime = 'node' | 'deno';

interface Command {
  readonly command: string;
  readonly args: readonly string[];
}

/** Deno, from PATH. The Deno host is measured as the others are: without it the command cannot do what it says. */
function denoExecutable(): string {
  for (const directory of (process.env['PATH'] ?? '').split(delimiter)) {
    if (directory !== '' && existsSync(join(directory, 'deno'))) return join(directory, 'deno');
  }
  throw new Error('pnpm run budgets measures the Deno host as well, and there is no `deno` on PATH. Install Deno 2.9.6 (CI uses denoland/setup-deno).');
}

/**
 * The probe on `runtime`, for a session in `directory`. On Deno it has the
 * permissions the launcher gives the agent (`denoAgentPermissions`): read the
 * repository and the session, write the session, start Deno for the realm and
 * the version-control tool for the identity, and nothing else.
 */
function probeCommand(runtime: Runtime, directory: string, args: readonly string[], heap: boolean, net: readonly string[] = []): Command {
  if (runtime === 'node') return { command: process.execPath, args: ['--no-warnings', ...(heap ? ['--expose-gc'] : []), probe, 'node', ...args] };
  const deno = denoExecutable();
  const permissions = [
    '--no-prompt',
    ...NO_REMOTE_CODE,
    `--allow-read=${repository},${directory}`,
    `--allow-write=${directory}`,
    `--allow-run=${deno},git`,
    '--allow-env=NODE_V8_COVERAGE',
    ...(net.length > 0 ? [`--allow-net=${net.join(',')}`, '--allow-sys=uid'] : []),
  ];
  return { command: deno, args: ['run', ...(heap ? ['--v8-flags=--expose-gc'] : []), ...permissions, probe, 'deno', ...args] };
}

/** The browser host's probe: Chromium through Playwright, the session in the profile `profile`, its two origins at these ports. */
function browserCommand(mode: 'build' | 'recover' | 'heap', profile: string, ports: readonly [number, number], events: number): Command {
  return { command: process.execPath, args: ['--no-warnings', browserProbe, mode, profile, String(ports[0]), String(ports[1]), ...(mode === 'heap' ? [] : [String(events)])] };
}

function parsed<T>(codec: Codec<T>, what: Command, output: string): T {
  const result = parseJson(codec, output.trim());
  if (!result.ok) throw new Error(`the measurement "${what.args.join(' ')}" printed something that does not parse at ${result.error.path}`);
  return result.value;
}

function runProbe<T>(codec: Codec<T>, what: Command): T {
  const ran = spawnSync(what.command, what.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024 });
  if (ran.error !== undefined) throw ran.error;
  if (ran.status !== 0) throw new Error(`the measurement "${what.args.join(' ')}" ended with status ${String(ran.status)}`);
  return parsed(codec, what, ran.stdout);
}

/** As `runProbe`, without waiting: for the work that is not timed, so that it can run side by side. */
function runProbeLater<T>(codec: Codec<T>, what: Command): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(what.command, what.args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (piece: string) => {
      output += piece;
    });
    child.once('error', reject);
    child.once('close', (status) => {
      if (status !== 0) {
        reject(new Error(`the measurement "${what.args.join(' ')}" ended with status ${String(status)}`));
        return;
      }
      try {
        resolve(parsed(codec, what, output));
      } catch (cause) {
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  });
}

/** The value of a settled promise, or its failure thrown. */
function fulfilled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

/** A listener on a port the system chose. It is closed by the caller once every port it needs is known. */
function listening(): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (typeof address !== 'object' || address === null) {
        server.close();
        reject(new Error('a listener on the loopback interface has no port'));
        return;
      }
      resolve({ port: address.port, close: () => new Promise((closed) => server.close(() => closed())) });
    });
  });
}

/**
 * Two free ports, and not the same one: both are held until both are known. A browser's storage belongs to an
 * origin, so a session is opened again at the same ports.
 */
async function freePorts(): Promise<[number, number]> {
  const first = await listening();
  const second = await listening();
  await Promise.all([first.close(), second.close()]);
  return [first.port, second.port];
}

const built = fields<{ events: number; buildMs: number }>({ events: integer, buildMs: number });
const recovered = fields<{ readyMs: number; sinceProcessStartMs: number; events: number; seq: number; phase: string }>({
  readyMs: number,
  sinceProcessStartMs: number,
  events: integer,
  seq: integer,
  phase: string,
});
const browserRecovered = fields<{ readyMs: number; sinceWorkerStartMs: number; events: number; seq: number; phase: string }>({
  readyMs: number,
  sinceWorkerStartMs: number,
  events: integer,
  seq: integer,
  phase: string,
});
const sandboxHeapMeasured = fields<{ aloneHeapBytes: number; joinedHeapBytes: number; sessions: number; runtime: string }>({
  aloneHeapBytes: integer,
  joinedHeapBytes: integer,
  sessions: integer,
  runtime: string,
});
const heapMeasured = fields<{ loadedHeapBytes: number; readyHeapBytes: number; runtime: string }>({ loadedHeapBytes: integer, readyHeapBytes: integer, runtime: string });
const browserHeapMeasured = fields<{ usedBytes: number; embedderBytes: number; backingStoreBytes: number; browser: string }>({
  usedBytes: integer,
  embedderBytes: integer,
  backingStoreBytes: integer,
  browser: string,
});

// --- the calibration ---------------------------------------------------------------

const calibrationDocument: readonly object[] = Array.from({ length: 20_000 }, (_, index) => ({ seq: index, kind: 'tool_result', at: 1_700_000_000_000 + index, text: `event number ${index}`, ok: index % 3 === 0 }));
const calibrationBytes = new Uint8Array(8 * 1024 * 1024).fill(0x5a);

/**
 * A fixed piece of work of the kinds recovery is made of: writing and parsing
 * JSON, hashing, and starting a Node process. It runs none of this
 * repository's code, so a change to the code cannot move it and with it the
 * scale. It takes about as long as the recovery it scales, so that other load
 * on the machine falls on both alike. It returns how long the work took.
 */
function calibrationRound(): number {
  const rounds = 6;
  const started = performance.now();
  let parsedEntries = 0;
  for (let round = 0; round < rounds; round++) {
    for (let pass = 0; pass < 4; pass++) {
      const parsed: unknown = JSON.parse(JSON.stringify(calibrationDocument));
      if (!Array.isArray(parsed)) throw new Error('calibration: the document did not come back as a list');
      parsedEntries += parsed.length;
    }
    createHash('sha256').update(calibrationBytes).digest();
    const ran = spawnSync(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    if (ran.status !== 0) throw new Error('calibration: a Node process could not be started');
  }
  if (parsedEntries !== rounds * 4 * calibrationDocument.length) throw new Error('calibration: entries were lost');
  return performance.now() - started;
}

function machineDescription(): string {
  const processors = cpus();
  return `${processors.length} x ${processors[0]?.model ?? 'unknown processor'}, ${process.platform} ${process.arch}`;
}

// --- reporting -----------------------------------------------------------------------

type Verdict = 'Within' | 'Exceeded' | 'NotMeasured';

interface Line {
  readonly budget: string;
  readonly verdict: Verdict;
  readonly measured: string;
  readonly limit: string;
  readonly notes: readonly string[];
}

const kb = (bytes: number): string => `${(bytes / 1000).toFixed(1)} KB`;
const mib = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
const ms = (value: number): string => `${value.toFixed(0)} ms`;
const share = (value: number, limit: number): string => `${Math.round((value / limit) * 100)}% of the limit`;

function measuredLine(budget: string, value: number, limit: number, show: (value: number) => string, notes: readonly string[]): Line {
  return { budget, verdict: value <= limit ? 'Within' : 'Exceeded', measured: `${show(value)} (${share(value, limit)})`, limit: show(limit), notes };
}

function notMeasured(budget: string, limit: string, reason: string): Line {
  return { budget, verdict: 'NotMeasured', measured: 'not measured', limit, notes: [reason] };
}

// --- each budget ---------------------------------------------------------------------

async function bundleLines(): Promise<Line[]> {
  const core = await measureBundle(CORE_BUNDLE);
  const cloudflare = await measureCloudflareHost(process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? `/opt/toolchains/pyodide-cache/v${PYODIDE_PINS.version}`);
  // The browser host's scripts are measured as its server builds and serves them: not minified.
  const browser = await buildBrowserHost(ENTRIES);
  const browserAgent = gzipSync(browser.agent, { level: 9 }).length;
  const browserRealm = gzipSync(browser.realm, { level: 9 }).length;
  const browserHooks = gzipSync(browser.hooks, { level: 9 }).length;
  const browserInstallers = gzipSync(browser.installers, { level: 9 }).length;
  return [
    measuredLine('Core bundle, browser (gzipped)', core.gzippedBytes, CORE_BUNDLE.budgetBytes, kb, [
      `${CORE_BUNDLE.name}; ${kb(core.minifiedBytes)} minified. The browser host carries the core inside its agent Worker's script and serves no file of the core alone: this is the core bundled by itself.`,
    ]),
    measuredLine('Agent Worker script, browser host (gzipped)', browserAgent, AGENT_BUNDLE.budgetBytes, kb, [
      `The script the browser host's server builds for the agent's Worker; ${kb(browser.agent.length)} as served, which is not minified and not compressed by that server.`,
      `The hook Worker's script, which the agent's Worker starts to run program hooks (H3), is ${kb(browserHooks)} gzipped, ${kb(browser.hooks.length)} as served; 3.8 has no budget for it.`,
      `The installers' script, which the agent's Worker loads on a session's first install, is ${kb(browserInstallers)} gzipped, ${kb(browser.installers.length)} as served; with it the Worker has loaded ${kb(browserAgent + browserInstallers)}.`,
    ]),
    measuredLine('Realm Worker script, browser host (gzipped)', browserRealm, REALM_SCRIPT_LIMIT_BYTES, kb, [
      `The script the browser host's server builds for the realm's Worker on the sandbox origin; ${kb(browser.realm.length)} as served, not minified. Pyodide and the packages it installs are fetched apart from it and are not in the figure.`,
    ]),
    measuredLine('Agent Worker script, Cloudflare host (gzipped)', cloudflare.agentScript.gzipped, AGENT_BUNDLE.budgetBytes, kb, [
      `The agent's Worker's script as the Cloudflare host builds it, with the vendors' SDKs, minified: ${kb(cloudflare.agentScript.bytes)}.`,
      `The same Worker also carries what the build is made of for /self (${kb(cloudflare.self.gzipped)} gzipped) and the workspace Worker it loads as its facet: ${kb(cloudflare.agentWorkerGzipped)} gzipped in all, each module compressed on its own. The platform's limit on a Worker's size, 64 MiB before compression, is not a budget of 3.8: the deployment's dry run checks it (host-cloudflare/test-workerd/deploy.test.ts).`,
    ]),
    measuredLine('Workspace code on Cloudflare (gzipped)', cloudflare.workspaceGzipped, 10_000_000, kb, [
      `The workspace Worker's script and its binaries, each compressed on its own: ${cloudflare.workspace.map((module) => `${module.name} ${kb(module.gzipped)}`).join(', ')}. Declared packages: ${cloudflare.pythonPackages.join(', ')}.`,
      'Measured on the built files. Local workerd does not check a size limit, so how the platform counts it is not seen here.',
    ]),
  ];
}

/**
 * The page cache setting of a shipped file (29.2): a session's configuration and a sandbox's realm settings
 * each have one; the relay's file has no realm settings. A file that is none of the three is an error.
 */
function pageCacheSetting(file: string, descriptors: ReturnType<typeof nodeToolRegistry>['descriptors']): number | undefined {
  const text = readFileSync(join(repository, file), 'utf8');
  const realm = parseRealmSettings(text);
  if (realm.ok) return realm.value.filesystem.pageCacheBytes;
  if (parseRelaySettings(text).ok) return undefined;
  const parsed = parseConfig(text, descriptors);
  if (!parsed.ok) throw new Error(`${file}: ${describeConfigError(parsed.error)}`);
  return parsed.value.filesystem.pageCacheBytes;
}

function pageCacheLine(): Line {
  const descriptors = nodeToolRegistry().descriptors;
  let largest = 0;
  const seen: string[] = [];
  for (const file of shippedConfigurations()) {
    const setting = pageCacheSetting(file, descriptors);
    if (setting === undefined) continue;
    seen.push(`${file}: ${setting} bytes`);
    largest = Math.max(largest, setting);
  }
  return measuredLine('Filesystem page cache', largest, PAGE_CACHE_LIMIT_BYTES, mib, [
    `The setting filesystem.pageCacheBytes of each shipped configuration (${seen.join('; ')}). That the cache holds no more than its setting is a test of the workspace conformance suite.`,
  ]);
}

/** One host's recovery: what its start is, and one timed reopening of the session it built. */
interface RecoveryTarget {
  readonly host: string;
  readonly built: { readonly events: number; readonly buildMs: number };
  /** The moment every run is counted from on this host. */
  readonly start: string;
  /** What the rest of the time is, besides the call that opens the session. */
  readonly rest: string;
  readonly recover: () => { readonly sinceStartMs: number; readonly readyMs: number; readonly events: number; readonly seq: number };
}

async function recoveryLines(recorded: Baseline['referenceMachine'], record: boolean): Promise<{ lines: Line[]; reference: Baseline['referenceMachine'] }> {
  const scratch = mkdtempSync(join(tmpdir(), 'fwa-budget-recovery-'));
  try {
    const [nodeDirectory, denoDirectory, profile] = ['node', 'deno', 'browser'].map((name) => join(scratch, name)) as [string, string, string];
    for (const directory of [nodeDirectory, denoDirectory]) mkdirSync(directory);
    const ports = await freePorts();
    // Writing the sessions is not timed, so the three hosts write theirs side by side. All three are
    // waited for before a failure is reported: the scratch directory is removed below, and must not
    // be removed under a probe that is still writing to it.
    const [nodeWrite, denoWrite, browserWrite] = await Promise.allSettled([
      runProbeLater(built, probeCommand('node', nodeDirectory, ['build', nodeDirectory, String(RECOVERY_EVENTS)], false)),
      runProbeLater(built, probeCommand('deno', denoDirectory, ['build', denoDirectory, String(RECOVERY_EVENTS)], false)),
      runProbeLater(built, browserCommand('build', profile, ports, RECOVERY_EVENTS)),
    ]);
    const [nodeBuilt, denoBuilt, browserBuilt] = [fulfilled(nodeWrite), fulfilled(denoWrite), fulfilled(browserWrite)];
    const onRuntime = (runtime: Runtime, directory: string) => () => {
      const opened = runProbe(recovered, probeCommand(runtime, directory, ['recover', directory, String(RECOVERY_EVENTS)], false));
      return { sinceStartMs: opened.sinceProcessStartMs, readyMs: opened.readyMs, events: opened.events, seq: opened.seq };
    };
    const targets: readonly RecoveryTarget[] = [
      { host: 'Node host', built: nodeBuilt, start: "the start of the agent's process", rest: "Node loading the agent's source, which is not bundled", recover: onRuntime('node', nodeDirectory) },
      { host: 'Deno host', built: denoBuilt, start: "the start of the agent's process, with the permissions the launcher gives it", rest: "Deno loading the agent's source, which is not bundled", recover: onRuntime('deno', denoDirectory) },
      {
        host: 'browser host',
        built: browserBuilt,
        start: "the start of the agent's Worker, in a new Chromium on the same profile",
        rest: "the Worker fetching and compiling its script; the call that opens the session is counted from when the script runs, and includes fetching the host's files and the realm's Worker starting on the sandbox origin",
        recover: () => {
          const opened = runProbe(browserRecovered, browserCommand('recover', profile, ports, RECOVERY_EVENTS));
          return { sinceStartMs: opened.sinceWorkerStartMs, readyMs: opened.readyMs, events: opened.events, seq: opened.seq };
        },
      },
    ];
    const best = targets.map(() => ({ sinceStart: Number.POSITIVE_INFINITY, ready: Number.POSITIVE_INFINITY, all: [] as number[] }));
    let calibration = Number.POSITIVE_INFINITY;
    for (let run = 0; run < TIMED_RUNS; run++) {
      calibration = Math.min(calibration, calibrationRound());
      targets.forEach((target, index) => {
        const opened = target.recover();
        if (opened.events !== target.built.events || opened.seq !== target.built.events) {
          throw new Error(`recovery on the ${target.host} gave a session of ${opened.events} events at sequence ${opened.seq}; the one written has ${target.built.events}`);
        }
        const kept = best[index];
        if (kept === undefined) throw new Error('no record for a host');
        kept.sinceStart = Math.min(kept.sinceStart, opened.sinceStartMs);
        kept.ready = Math.min(kept.ready, opened.readyMs);
        kept.all.push(opened.sinceStartMs);
      });
    }
    // Recording makes this machine the reference: its scale is then one by definition.
    const reference = record ? { description: machineDescription(), calibrationMs: Math.round(calibration * 10) / 10 } : recorded;
    const scale = reference.calibrationMs / calibration;
    const lines = targets.map((target, index): Line => {
      const kept = best[index];
      if (kept === undefined) throw new Error('no record for a host');
      const spread = [...kept.all].sort((a, b) => a - b);
      const notes = [
        `A session of ${target.built.events} events in its main log, written by the scripted model through the real agent on this host, then opened again; from ${target.start} to the session being ready; best of ${TIMED_RUNS}.`,
        `On this machine: ${ms(kept.sinceStart)} (all runs ${ms(spread[0] ?? 0)} to ${ms(spread[spread.length - 1] ?? 0)}). Calibration here ${ms(calibration)}, on the reference machine ${ms(reference.calibrationMs)} (${reference.description}): scaled by ${scale.toFixed(2)}.`,
        `Of it, the call that opens the session takes ${ms(kept.ready)} here, ${ms(kept.ready * scale)} scaled; the rest is ${target.rest}.`,
      ];
      return measuredLine(`Recovery, from start to ready, ${RECOVERY_EVENTS.toLocaleString('en')} events, ${target.host}`, kept.sinceStart * scale, RECOVERY_LIMIT_MS, ms, notes);
    });
    return { lines, reference };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted[Math.floor(sorted.length / 2)];
  if (middle === undefined) throw new Error('no measurement to take the median of');
  return middle;
}

/** One host's startup heap: the median of three new sessions, each in a process (or a browser) of its own. */
interface Heap {
  readonly version: string;
  /** Once the agent's code is loaded; not read in a browser. */
  readonly loadedBytes: number | undefined;
  readonly readyBytes: number;
  readonly runs: readonly number[];
  readonly notes: readonly string[];
}

function measureRuntimeHeap(runtime: Runtime): Heap {
  const runs = [0, 1, 2].map(() => {
    const directory = mkdtempSync(join(tmpdir(), 'fwa-budget-heap-'));
    try {
      return runProbe(heapMeasured, probeCommand(runtime, directory, ['heap', directory], true));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const first = runs[0];
  if (first === undefined) throw new Error('no heap was measured');
  return { version: first.runtime, loadedBytes: median(runs.map((run) => run.loadedHeapBytes)), readyBytes: median(runs.map((run) => run.readyHeapBytes)), runs: runs.map((run) => run.readyHeapBytes), notes: [] };
}

async function measureBrowserHeap(): Promise<Heap> {
  const runs = [];
  for (let run = 0; run < 3; run++) {
    const profile = mkdtempSync(join(tmpdir(), 'fwa-budget-browser-heap-'));
    try {
      runs.push(runProbe(browserHeapMeasured, browserCommand('heap', profile, await freePorts(), 0)));
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  }
  const first = runs[0];
  if (first === undefined) throw new Error('no heap was measured');
  return {
    version: first.browser,
    loadedBytes: undefined,
    readyBytes: median(runs.map((run) => run.usedBytes)),
    runs: runs.map((run) => run.usedBytes),
    notes: [
      `Outside the V8 heap, and not in the figure: ${mib(median(runs.map((run) => run.backingStoreBytes)))} of ArrayBuffer memory (the binaries the Worker fetched and the database pages) and ${mib(median(runs.map((run) => run.embedderBytes)))} of the browser's own objects.`,
    ],
  };
}

/** A named sandbox's process: the median of three, each sandbox new and in a directory of its own. */
async function sandboxHeapLine(runtime: Runtime): Promise<Line> {
  const runs = [];
  for (let run = 0; run < 3; run++) {
    const directory = mkdtempSync(join(tmpdir(), 'fwa-budget-sandbox-'));
    try {
      const [port] = await freePorts();
      const socket = sandboxPaths(join(directory, 'sandboxes'), 'budget').socket;
      runs.push(runProbe(sandboxHeapMeasured, probeCommand(runtime, directory, ['sandbox-heap', directory, String(port)], false, [`unix:${socket}`, `127.0.0.1:${port}`])));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  const first = runs[0];
  if (first === undefined) throw new Error('no sandbox heap was measured');
  const joined = median(runs.map((run) => run.joinedHeapBytes));
  return measuredLine(`Named sandbox process heap, ${runtime === 'node' ? 'Node' : 'Deno'}`, joined, SANDBOX_HEAP_LIMIT_BYTES, mib, [
    `${first.runtime}; the V8 heap in use of the sandbox's process, started as \`fwa sandbox start\` starts it with its inspector open, with ${first.sessions} sessions joined and nothing asked of them yet, read with the inspector protocol after forced collections; the median of 3 (${runs.map((run) => mib(run.joinedHeapBytes)).join(', ')}). Before any session joins: ${mib(median(runs.map((run) => run.aloneHeapBytes)))}.`,
    'The realm is a process of its own and is not in this figure.',
  ]);
}

const major = (version: string): string => version.split('.')[0] ?? version;

interface HeapBaseline {
  readonly version: string;
  readonly loadedBytes: number | undefined;
  readonly readyBytes: number;
  readonly tolerancePercent: number;
}

function heapLine(host: string, method: string, baseline: HeapBaseline, heap: Heap): Line {
  const budget = `Startup heap before first request, ${host}`;
  const limit = Math.floor(baseline.readyBytes * (1 + baseline.tolerancePercent / 100));
  const limitText = `${mib(limit)} (baseline ${mib(baseline.readyBytes)} + ${baseline.tolerancePercent}%)`;
  if (major(heap.version) !== major(baseline.version)) {
    return {
      budget,
      verdict: 'Exceeded',
      measured: `${mib(heap.readyBytes)} on ${heap.version}`,
      limit: limitText,
      notes: [`The baseline was recorded on ${baseline.version}. A heap on another major version is not comparable: record a new baseline with --record-heap-baseline and have it reviewed.`],
    };
  }
  const loaded = heap.loadedBytes === undefined || baseline.loadedBytes === undefined ? '' : ` ${mib(heap.loadedBytes)} of it is in use once the agent's code is loaded (baseline ${mib(baseline.loadedBytes)}).`;
  const notes = [`${heap.version}, ${method}, after a forced collection; the median of 3 (${heap.runs.map(mib).join(', ')}).${loaded}`, ...heap.notes, 'The realm is not in this figure.'];
  if (heap.readyBytes < baseline.readyBytes * (1 - baseline.tolerancePercent / 100)) notes.push('The heap is below the baseline by more than the tolerance: the baseline can be lowered with --record-heap-baseline.');
  return { budget, verdict: heap.readyBytes <= limit ? 'Within' : 'Exceeded', measured: `${mib(heap.readyBytes)} (${share(heap.readyBytes, limit)})`, limit: limitText, notes };
}

/** The browser baseline for the major version measured, or, with none for it, the first: the comparison then fails saying the versions differ. */
function browserBaselineFor(baseline: Baseline, version: string): Baseline['startupHeapBrowser'][number] {
  const first = baseline.startupHeapBrowser[0];
  if (first === undefined) throw new Error('scripts/budgets-baseline.json has no browser heap baseline: record one with --record-heap-baseline');
  return baseline.startupHeapBrowser.find((entry) => major(entry.browser) === major(version)) ?? first;
}

function unmeasuredLines(): Line[] {
  const noCloudflare = 'Local workerd, where the Cloudflare host runs in its tests, neither reports nor enforces an isolate heap. It is measured once the host is deployed to an account (owner\'s decision of 2026-12-01).';
  return [
    notMeasured('Agent Durable Object steady heap', '64 MB', noCloudflare),
    notMeasured('Workspace isolate heap, including the running process', '112 MB', noCloudflare),
  ];
}

// --- the command ---------------------------------------------------------------------

function print(lines: readonly Line[]): void {
  const mark: { readonly [K in Verdict]: string } = { Within: 'ok      ', Exceeded: 'EXCEEDED', NotMeasured: 'not measured' };
  for (const line of lines) {
    if (line.verdict === 'NotMeasured') console.log(`${mark[line.verdict]}  ${line.budget} (limit ${line.limit})`);
    else console.log(`${mark[line.verdict]}  ${line.budget}: ${line.measured}; limit ${line.limit}`);
    for (const note of line.notes) console.log(`            ${note}`);
  }
}

async function main(): Promise<number> {
  const flags = new Set(process.argv.slice(2));
  for (const flag of flags) {
    if (flag !== '--record-heap-baseline' && flag !== '--record-reference-machine') throw new Error(`unknown option ${flag}. Options: --record-heap-baseline, --record-reference-machine`);
  }
  let baseline = readBaseline();

  const lines: Line[] = [...(await bundleLines()), pageCacheLine()];
  const recovery = await recoveryLines(baseline.referenceMachine, flags.has('--record-reference-machine'));
  lines.push(...recovery.lines);
  baseline = { ...baseline, referenceMachine: recovery.reference };
  const heaps = { node: measureRuntimeHeap('node'), deno: measureRuntimeHeap('deno'), browser: await measureBrowserHeap() };
  if (flags.has('--record-heap-baseline')) {
    const measured = { browser: heaps.browser.version, readyBytes: heaps.browser.readyBytes, tolerancePercent: browserBaselineFor(baseline, heaps.browser.version).tolerancePercent };
    baseline = {
      ...baseline,
      startupHeap: { ...baseline.startupHeap, node: heaps.node.version, loadedBytes: heaps.node.loadedBytes ?? 0, readyBytes: heaps.node.readyBytes },
      startupHeapDeno: { ...baseline.startupHeapDeno, deno: heaps.deno.version, loadedBytes: heaps.deno.loadedBytes ?? 0, readyBytes: heaps.deno.readyBytes },
      startupHeapBrowser: [...baseline.startupHeapBrowser.filter((entry) => major(entry.browser) !== major(heaps.browser.version)), measured],
    };
  }
  const agentProcess = "the agent's process with a new session open and nothing asked of it yet";
  lines.push(
    heapLine('Node host', agentProcess, { ...baseline.startupHeap, version: baseline.startupHeap.node }, heaps.node),
    heapLine('Deno host', agentProcess, { ...baseline.startupHeapDeno, version: baseline.startupHeapDeno.deno }, heaps.deno),
    heapLine(
      'browser host',
      "the V8 heap of the agent's Worker, with the scripted model as on Node and Deno, a new session open and nothing asked of it yet, read with the DevTools protocol (Runtime.getHeapUsage after HeapProfiler.collectGarbage)",
      (({ browser, readyBytes, tolerancePercent }) => ({ version: browser, readyBytes, tolerancePercent, loadedBytes: undefined }))(browserBaselineFor(baseline, heaps.browser.version)),
      heaps.browser,
    ),
    await sandboxHeapLine('node'),
    await sandboxHeapLine('deno'),
    ...unmeasuredLines(),
  );
  print(lines);

  if (flags.size > 0) {
    writeBaseline(baseline);
    console.log('\nscripts/budgets-baseline.json was rewritten. It is part of what is reviewed: commit it with the reason.');
  }
  const exceeded = lines.filter((line) => line.verdict === 'Exceeded');
  if (exceeded.length > 0) {
    console.log(`\n${exceeded.length} budget${exceeded.length === 1 ? ' is' : 's are'} exceeded: ${exceeded.map((line) => line.budget).join('; ')}.`);
    return 1;
  }
  console.log(`\nEvery measured budget is within its limit. ${lines.filter((line) => line.verdict === 'NotMeasured').length} are not measured.`);
  return 0;
}

process.exitCode = await main();
