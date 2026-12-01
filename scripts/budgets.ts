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

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { fields, integer, number, parseJson, string } from '../packages/codec/src/index.ts';
import type { Codec } from '../packages/codec/src/index.ts';
import { ENTRIES, buildBrowserHost } from '../packages/host-browser/src/node/build.ts';
import { nodeToolRegistry } from '../packages/host-node/src/index.ts';
import { describeConfigError, parseConfig } from '../packages/runtime/src/index.ts';
import { AGENT_BUNDLE, CORE_BUNDLE, measureBundle } from './measure-bundles.ts';
import { measureCloudflareHost } from '../packages/host-cloudflare/src/bundle/measure.ts';

const repository = fileURLToPath(new URL('..', import.meta.url));
const probe = join(repository, 'scripts/budget-probe.ts');
const baselineFile = join(repository, 'scripts/budgets-baseline.json');

// --- the limits of 3.8 ----------------------------------------------------------------
// Sizes sent over a network are read as decimal (150 KB is 150,000 bytes), the
// stricter reading. Memory is read as binary (8 MB is 8 MiB), as assumption V5
// measured it.

const PAGE_CACHE_LIMIT_BYTES = 8 * 1024 * 1024;
const RECOVERY_LIMIT_MS = 1000;
const RECOVERY_EVENTS = 10_000;
/** How many times recovery and the calibration are timed, in turn. The smallest of each is used. */
const TIMED_RUNS = 9;
const SHIPPED_CONFIGURATIONS: readonly string[] = [
  'examples/config.claude.json',
  'examples/config.openai.json',
  'examples/config.self-improvement.json',
  'examples/config.browser-relay.json',
  'examples/config.browser-local-key.json',
];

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
  readonly referenceMachine: {
    readonly description: string;
    /** The best time of the calibration on it. */
    readonly calibrationMs: number;
  };
}

const baselineCodec: Codec<Baseline> = fields<Baseline>({
  startupHeap: fields({ node: string, loadedBytes: integer, readyBytes: integer, tolerancePercent: number }),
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

function runProbe<T>(codec: Codec<T>, nodeOptions: readonly string[], args: readonly string[]): T {
  const ran = spawnSync(process.execPath, ['--no-warnings', ...nodeOptions, probe, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024 });
  if (ran.error !== undefined) throw ran.error;
  if (ran.status !== 0) throw new Error(`the measurement "${args.join(' ')}" ended with status ${String(ran.status)}`);
  const parsed = parseJson(codec, ran.stdout.trim());
  if (!parsed.ok) throw new Error(`the measurement "${args.join(' ')}" printed something that does not parse at ${parsed.error.path}`);
  return parsed.value;
}

const built = fields<{ events: number; buildMs: number }>({ events: integer, buildMs: number });
const recovered = fields<{ readyMs: number; sinceProcessStartMs: number; events: number; seq: number; phase: string }>({
  readyMs: number,
  sinceProcessStartMs: number,
  events: integer,
  seq: integer,
  phase: string,
});
const heapMeasured = fields<{ loadedHeapBytes: number; readyHeapBytes: number; node: string }>({ loadedHeapBytes: integer, readyHeapBytes: integer, node: string });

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
  const cloudflare = await measureCloudflareHost(process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? '/opt/toolchains/pyodide-cache/v314.0.8');
  // The browser host's scripts are measured as its server builds and serves them: not minified.
  const browser = await buildBrowserHost(ENTRIES);
  const browserAgent = gzipSync(browser.agent, { level: 9 }).length;
  const browserRealm = gzipSync(browser.realm, { level: 9 }).length;
  return [
    measuredLine('Core bundle, browser (gzipped)', core.gzippedBytes, CORE_BUNDLE.budgetBytes, kb, [
      `${CORE_BUNDLE.name}; ${kb(core.minifiedBytes)} minified. The browser host carries the core inside its agent Worker's script and serves no file of the core alone: this is the core bundled by itself.`,
    ]),
    measuredLine('Agent Worker script, browser host (gzipped)', browserAgent, AGENT_BUNDLE.budgetBytes, kb, [
      `The script the browser host's server builds for the agent's Worker; ${kb(browser.agent.length)} as served, which is not minified and not compressed by that server.`,
      `The realm Worker's script is ${kb(browserRealm)} gzipped, ${kb(browser.realm.length)} as served; 3.8 has no budget for it outside Cloudflare.`,
    ]),
    measuredLine('Agent Worker script, Cloudflare host (gzipped)', cloudflare.agentScript.gzipped, AGENT_BUNDLE.budgetBytes, kb, [
      `The agent's Worker's script as the Cloudflare host builds it, with the vendors' SDKs, minified: ${kb(cloudflare.agentScript.bytes)}.`,
      `The same Worker also carries what the build is made of for /self (${kb(cloudflare.self.gzipped)} gzipped) and the workspace Worker it loads as its facet: ${kb(cloudflare.agentWorkerGzipped)} gzipped in all, each module compressed on its own. The platform's limit on a Worker's size is not a budget of 3.8 and is not checked here.`,
    ]),
    measuredLine('Workspace code on Cloudflare (gzipped)', cloudflare.workspaceGzipped, 10_000_000, kb, [
      `The workspace Worker's script and its binaries, each compressed on its own: ${cloudflare.workspace.map((module) => `${module.name} ${kb(module.gzipped)}`).join(', ')}. Declared packages: ${cloudflare.pythonPackages.join(', ')}.`,
      'Measured on the built files. Local workerd does not check a size limit, so how the platform counts it is not seen here.',
    ]),
  ];
}

function pageCacheLine(): Line {
  const descriptors = nodeToolRegistry().descriptors;
  let largest = 0;
  const seen: string[] = [];
  for (const file of SHIPPED_CONFIGURATIONS) {
    const parsed = parseConfig(readFileSync(join(repository, file), 'utf8'), descriptors);
    if (!parsed.ok) throw new Error(`${file}: ${describeConfigError(parsed.error)}`);
    const setting = parsed.value.filesystem.pageCacheBytes;
    seen.push(`${file}: ${setting} bytes`);
    largest = Math.max(largest, setting);
  }
  return measuredLine('Filesystem page cache', largest, PAGE_CACHE_LIMIT_BYTES, mib, [
    `The setting filesystem.pageCacheBytes of each shipped configuration (${seen.join('; ')}). That the cache holds no more than its setting is a test of the workspace conformance suite.`,
  ]);
}

function recoveryLines(recorded: Baseline['referenceMachine'], record: boolean): { lines: Line[]; reference: Baseline['referenceMachine'] } {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-budget-recovery-'));
  try {
    const session = runProbe(built, [], ['build', directory, String(RECOVERY_EVENTS)]);
    let ready = Number.POSITIVE_INFINITY;
    let sinceStart = Number.POSITIVE_INFINITY;
    let calibration = Number.POSITIVE_INFINITY;
    for (let run = 0; run < TIMED_RUNS; run++) {
      calibration = Math.min(calibration, calibrationRound());
      const opened = runProbe(recovered, [], ['recover', directory, String(RECOVERY_EVENTS)]);
      if (opened.events !== session.events || opened.seq !== session.events) {
        throw new Error(`recovery gave a session of ${opened.events} events at sequence ${opened.seq}; the one written has ${session.events}`);
      }
      ready = Math.min(ready, opened.readyMs);
      sinceStart = Math.min(sinceStart, opened.sinceProcessStartMs);
    }
    // Recording makes this machine the reference: its scale is then one by definition.
    const reference = record ? { description: machineDescription(), calibrationMs: Math.round(calibration * 10) / 10 } : recorded;
    const scale = reference.calibrationMs / calibration;
    // "Start" is the start of the agent's process, the one moment every host has: what is counted is
    // loading the agent's code, then opening the session until every actor's state is folded from its log.
    const notes = [
      `A session of ${session.events} events in its main log, written by the scripted model through the real agent, then opened by a new process; from the start of that process to the session being ready; best of ${TIMED_RUNS}.`,
      `On this machine: ${ms(sinceStart)}. Calibration here ${ms(calibration)}, on the reference machine ${ms(reference.calibrationMs)} (${reference.description}): scaled by ${scale.toFixed(2)}.`,
      `Of it, the call that opens the session takes ${ms(ready)} here, ${ms(ready * scale)} scaled; the rest is Node loading the agent's source, which is not bundled.`,
    ];
    return { lines: [measuredLine(`Recovery, from start to ready, ${RECOVERY_EVENTS.toLocaleString('en')} events`, sinceStart * scale, RECOVERY_LIMIT_MS, ms, notes)], reference };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted[Math.floor(sorted.length / 2)];
  if (middle === undefined) throw new Error('no measurement to take the median of');
  return middle;
}

function measureHeap(): { loadedBytes: number; readyBytes: number; node: string } {
  const runs = [0, 1, 2].map(() => runProbe(heapMeasured, ['--expose-gc'], ['heap']));
  return { loadedBytes: median(runs.map((run) => run.loadedHeapBytes)), readyBytes: median(runs.map((run) => run.readyHeapBytes)), node: process.version };
}

const major = (version: string): string => version.split('.')[0] ?? version;

function heapLine(baseline: Baseline['startupHeap'], heap: { loadedBytes: number; readyBytes: number; node: string }): Line {
  const budget = 'Startup heap before first request';
  const limit = Math.floor(baseline.readyBytes * (1 + baseline.tolerancePercent / 100));
  const limitText = `${mib(limit)} (baseline ${mib(baseline.readyBytes)} + ${baseline.tolerancePercent}%)`;
  if (major(heap.node) !== major(baseline.node)) {
    return {
      budget,
      verdict: 'Exceeded',
      measured: `${mib(heap.readyBytes)} on Node ${heap.node}`,
      limit: limitText,
      notes: [`The baseline was recorded on Node ${baseline.node}. A heap on another major version is not comparable: record a new baseline with --record-heap-baseline and have it reviewed.`],
    };
  }
  const notes = [
    `Node ${heap.node}, the agent process with a new session open and nothing asked of it yet, after a forced collection; the median of 3. ${mib(heap.loadedBytes)} of it is in use once the agent's code is loaded (baseline ${mib(baseline.loadedBytes)}).`,
    'The realm is another process and is not in this figure.',
  ];
  if (heap.readyBytes < baseline.readyBytes * (1 - baseline.tolerancePercent / 100)) notes.push('The heap is below the baseline by more than the tolerance: the baseline can be lowered with --record-heap-baseline.');
  return { budget, verdict: heap.readyBytes <= limit ? 'Within' : 'Exceeded', measured: `${mib(heap.readyBytes)} (${share(heap.readyBytes, limit)})`, limit: limitText, notes };
}

function unmeasuredLines(): Line[] {
  const noCloudflare = 'Local workerd, where the Cloudflare host runs in its tests, neither reports nor enforces an isolate heap. It is measured once the host is deployed to an account (owner\'s decision of 2026-12-01).';
  return [
    notMeasured('Agent Durable Object steady heap', '64 MB', noCloudflare),
    notMeasured('Workspace isolate heap, including the running process', '112 MB', noCloudflare),
    notMeasured('Startup heap and recovery on the Deno host', 'as on Node', 'The measurements above are made on Node. The Deno host runs the same code; its heap and its recovery time are not measured.'),
    notMeasured('Startup heap and recovery on the browser host', 'as on Node', 'The measurements above are made on Node. The browser host runs the same agent code in a Worker; its heap and its recovery time are not measured.'),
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
  const recovery = recoveryLines(baseline.referenceMachine, flags.has('--record-reference-machine'));
  lines.push(...recovery.lines);
  baseline = { ...baseline, referenceMachine: recovery.reference };
  const heap = measureHeap();
  if (flags.has('--record-heap-baseline')) {
    baseline = { ...baseline, startupHeap: { ...baseline.startupHeap, node: heap.node, loadedBytes: heap.loadedBytes, readyBytes: heap.readyBytes } };
  }
  lines.push(heapLine(baseline.startupHeap, heap), ...unmeasuredLines());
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
