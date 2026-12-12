// One target's long run, in a worker thread of its own (see `scripts/fuzz.ts`).
// Before each input the worker writes the input's number to shared memory, so
// that when the thread hangs or runs out of memory the main thread knows which
// input did it, and makes the same input again from the seed and that number.

import { parentPort, workerData } from 'node:worker_threads';
import { minimise, runOne, signature } from './harness.ts';
import type { Finding } from './harness.ts';
import { Random } from './random.ts';
import { targetNamed } from './targets/index.ts';

export interface WorkerSettings {
  readonly target: string;
  readonly seed: number;
  readonly firstIteration: number;
  /** When to stop, as a `Date.now()` time. */
  readonly until: number;
  readonly slowMs: number;
  /** Signatures of the findings already reported, so that each is reported once. */
  readonly known: readonly string[];
  /** `[0]`: the input being run; `[1]`: the inputs finished; `[2]`: a count of runs, minimising included, that tells the watchdog the thread is alive. */
  readonly progress: SharedArrayBuffer;
}

export type WorkerMessage = { readonly kind: 'Finding'; readonly finding: Finding; readonly minimised: Finding['input'] } | { readonly kind: 'Done' };

const settings = workerData as WorkerSettings;
const port = parentPort;
if (port === null) throw new Error('scripts/fuzz/worker.ts runs as a worker thread of scripts/fuzz.ts');
const target = targetNamed(settings.target);
const progress = new Float64Array(settings.progress);
const known = new Set(settings.known);

for (let iteration = settings.firstIteration; Date.now() < settings.until; iteration++) {
  progress[0] = iteration;
  progress[2] = (progress[2] ?? 0) + 1;
  const input = target.generate(Random.of(settings.seed, iteration));
  const finding = await runOne(target, settings.seed, iteration, input, settings.slowMs);
  progress[1] = iteration - settings.firstIteration + 1;
  if (finding === undefined || known.has(signature(finding))) continue;
  known.add(signature(finding));
  const minimised = finding.kind === 'Slow' ? finding.input : await minimise(target, finding, 2000, 60, () => {
          progress[2] = (progress[2] ?? 0) + 1;
        });
  port.postMessage({ kind: 'Finding', finding, minimised } satisfies WorkerMessage);
}
port.postMessage({ kind: 'Done' } satisfies WorkerMessage);
