// Long fuzzing runs of the parsers that read untrusted input (see
// `scripts/fuzz/harness.ts` for the property each target checks).
//
// Each target runs for a fixed time in a worker thread of its own, one target
// after another, so that a run uses one core. The worker has a bounded heap; a
// watchdog in this thread ends a worker whose input has run for too long. A
// finding of any kind (an exception, a failed property, a slow input, a hang,
// a run out of memory) is saved to the output directory as JSON, with the
// input and, for an exception or a failed property, a minimised input. The
// seed is printed: the same seed gives the same inputs.
//
// usage: node scripts/fuzz.ts [--target <name>]... [--seconds <per target>] [--seed <n>]
//                             [--slow-ms <ms>] [--hang-seconds <s>] [--memory-mb <mb>] [--out <dir>]
//        node scripts/fuzz.ts --list
//        node scripts/fuzz.ts --replay <finding.json>

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { describeFinding, runOne, signature } from './fuzz/harness.ts';
import type { Finding, FindingKind, FuzzInput } from './fuzz/harness.ts';
import { Random } from './fuzz/random.ts';
import { TARGETS, targetNamed } from './fuzz/targets/index.ts';
import type { WorkerMessage, WorkerSettings } from './fuzz/worker.ts';

const { values } = parseArgs({
  options: {
    target: { type: 'string', multiple: true },
    seconds: { type: 'string' },
    seed: { type: 'string' },
    'slow-ms': { type: 'string' },
    'hang-seconds': { type: 'string' },
    'memory-mb': { type: 'string' },
    out: { type: 'string' },
    list: { type: 'boolean' },
    replay: { type: 'string' },
  },
  strict: true,
});

function whole(name: string, text: string | undefined, otherwise: number): number {
  if (text === undefined) return otherwise;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`--${name} is a whole number, not ${text}`);
  return value;
}

type SavedInput = { readonly text: string } | { readonly base64: string };

interface SavedFinding {
  readonly target: string;
  readonly kind: FindingKind;
  readonly seed: number;
  readonly iteration: number;
  readonly detail: string;
  readonly stack: string;
  readonly ms: number;
  readonly input: SavedInput;
  readonly minimised: SavedInput;
}

function saved(input: FuzzInput): SavedInput {
  return typeof input === 'string' ? { text: input } : { base64: Buffer.from(input).toString('base64') };
}

function restored(input: SavedInput): FuzzInput {
  return 'text' in input ? input.text : new Uint8Array(Buffer.from(input.base64, 'base64'));
}

function list(): void {
  const width = Math.max(...TARGETS.map((target) => target.name.length));
  for (const target of TARGETS) process.stdout.write(`${target.name.padEnd(width)}  ${target.about}\n`);
}

async function replay(file: string): Promise<number> {
  const finding = JSON.parse(readFileSync(file, 'utf8')) as SavedFinding;
  const target = targetNamed(finding.target);
  let failed = 0;
  for (const [which, input] of [['minimised', restored(finding.minimised)], ['original', restored(finding.input)]] as const) {
    const again = await runOne(target, finding.seed, finding.iteration, input, Number.POSITIVE_INFINITY);
    if (again === undefined) process.stdout.write(`${which} input (${input.length}): passes\n`);
    else {
      failed += 1;
      process.stdout.write(`${which} input: ${describeFinding(again)}\n`);
    }
  }
  return failed === 0 ? 0 : 1;
}

interface TargetRun {
  readonly target: string;
  readonly inputs: number;
  readonly seconds: number;
  readonly findings: readonly Finding[];
}

interface Options {
  readonly seed: number;
  readonly seconds: number;
  readonly slowMs: number;
  readonly hangMs: number;
  readonly memoryMb: number;
  readonly out: string;
}

function save(options: Options, finding: Finding, minimised: FuzzInput): string {
  const directory = join(options.out, finding.target);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${finding.kind.toLowerCase()}-${finding.seed}-${finding.iteration}.json`);
  const record: SavedFinding = { target: finding.target, kind: finding.kind, seed: finding.seed, iteration: finding.iteration, detail: finding.detail, stack: finding.stack, ms: finding.ms, input: saved(finding.input), minimised: saved(minimised) };
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

type Ending = { readonly kind: 'Done' } | { readonly kind: 'Lost'; readonly finding: Finding };

/** One worker, from `firstIteration` until the time is up or the worker is lost to a hang or the heap limit. */
function runWorker(name: string, options: Options, firstIteration: number, until: number, known: Set<string>, onFinding: (finding: Finding, minimised: FuzzInput) => void, counted: (inputs: number) => void): Promise<Ending> {
  const progress = new SharedArrayBuffer(24);
  const shared = new Float64Array(progress);
  shared[0] = firstIteration;
  const settings: WorkerSettings = { target: name, seed: options.seed, firstIteration, until, slowMs: options.slowMs, known: [...known], progress };
  const worker = new Worker(new URL('./fuzz/worker.ts', import.meta.url), { workerData: settings, resourceLimits: { maxOldGenerationSizeMb: options.memoryMb, stackSizeMb: 1 } });
  const lost = (kind: FindingKind, detail: string, stack: string): Ending => {
    const iteration = shared[0] ?? firstIteration;
    const input = targetNamed(name).generate(Random.of(options.seed, iteration));
    return { kind: 'Lost', finding: { kind, target: name, seed: options.seed, iteration, input, detail, stack, ms: 0 } };
  };
  return new Promise((resolve) => {
    let ended = false;
    let seen = shared[2];
    let since = Date.now();
    const end = (ending: Ending): void => {
      if (ended) return;
      ended = true;
      clearInterval(watchdog);
      counted(shared[1] ?? 0);
      resolve(ending);
    };
    const watchdog = setInterval(() => {
      if (shared[2] !== seen) {
        seen = shared[2];
        since = Date.now();
      } else if (Date.now() - since > options.hangMs) {
        const ending = lost('Hang', `an input ran for more than ${options.hangMs / 1000} s`, '');
        void worker.terminate();
        end(ending);
      }
    }, 250);
    worker.on('message', (message: WorkerMessage) => {
      if (message.kind === 'Finding') onFinding(message.finding, message.minimised);
      else end({ kind: 'Done' });
    });
    worker.on('error', (error: Error & { readonly code?: string }) => {
      if (error.code === 'ERR_WORKER_OUT_OF_MEMORY') end(lost('OutOfMemory', `an input used more than ${options.memoryMb} MB of heap`, ''));
      else end(lost('Exception', `${error.name}: ${error.message}`, error.stack ?? ''));
    });
    worker.on('exit', (code) => end(lost('Exception', `the worker ended with code ${code}`, '')));
  });
}

async function runTarget(name: string, options: Options): Promise<TargetRun> {
  const started = Date.now();
  const until = started + options.seconds * 1000;
  const known = new Set<string>();
  const findings: Finding[] = [];
  let inputs = 0;
  const report = (finding: Finding, minimised: FuzzInput): void => {
    known.add(signature(finding));
    findings.push(finding);
    const file = save(options, finding, minimised);
    process.stdout.write(`  ${finding.kind}: ${finding.detail.split('\n')[0] ?? ''}\n    input ${finding.iteration}, ${minimised.length} long when minimised: ${file}\n`);
  };
  let first = 0;
  while (Date.now() < until) {
    const ending = await runWorker(name, options, first, until, known, report, (count) => {
      inputs += count;
    });
    if (ending.kind === 'Done') break;
    if (!known.has(signature(ending.finding))) report(ending.finding, ending.finding.input);
    first = ending.finding.iteration + 1;
  }
  return { target: name, inputs, seconds: Math.round((Date.now() - started) / 1000), findings };
}

async function main(): Promise<number> {
  if (values.list === true) {
    list();
    return 0;
  }
  if (values.replay !== undefined) return await replay(values.replay);
  const names = (values.target ?? TARGETS.map((target) => target.name)).flatMap((name) => name.split(','));
  for (const name of names) targetNamed(name);
  const options: Options = {
    seed: whole('seed', values.seed, Date.now() % 2 ** 31),
    seconds: whole('seconds', values.seconds, 60),
    slowMs: whole('slow-ms', values['slow-ms'], 2000),
    hangMs: whole('hang-seconds', values['hang-seconds'], 30) * 1000,
    memoryMb: whole('memory-mb', values['memory-mb'], 1024),
    out: values.out ?? 'fuzz-findings',
  };
  process.stdout.write(`seed ${options.seed} (--seed ${options.seed} makes the same inputs again); ${options.seconds} s per target; findings go to ${options.out}/\n`);
  const runs: TargetRun[] = [];
  for (const name of names) {
    process.stdout.write(`${name}\n`);
    const run = await runTarget(name, options);
    runs.push(run);
    process.stdout.write(`  ${run.inputs} inputs in ${run.seconds} s, ${run.findings.length === 0 ? 'nothing found' : `${run.findings.length} finding(s)`}\n`);
  }
  const found = runs.reduce((total, run) => total + run.findings.length, 0);
  process.stdout.write(`${found === 0 ? 'nothing found' : `${found} finding(s)`} in ${runs.reduce((total, run) => total + run.inputs, 0)} inputs, seed ${options.seed}\n`);
  return found === 0 ? 0 : 1;
}

process.exitCode = await main();
