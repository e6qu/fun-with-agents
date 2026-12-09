// Run by quickjs.test.ts in a process of its own, with the collector exposed:
// node --expose-gc quickjs-memory-probe.ts. Creates and disposes 100 instances,
// each with 8 MiB written in its memory, and keeps every disposed `QuickJs`
// object reachable, so only `dispose` dropping the engine lets its memory go.
// The collector runs after every ten, so what stays resident is what the
// binding holds, not what the collector has yet to reach. Prints the resident
// set before and at its peak, in bytes, as one line of JSON.

import { readFileSync } from 'node:fs';
import { QuickJs, compileQuickJs } from '../src/index.ts';
import type { HostCallReply } from '../src/index.ts';

const MIB = 1024 * 1024;
const PER_INSTANCE = 8 * MIB;

const collect: unknown = Reflect.get(globalThis, 'gc');
if (typeof collect !== 'function') throw new Error('the memory probe needs the collector exposed: node --expose-gc');
const collectNow = (): void => {
  Reflect.apply(collect, undefined, []);
};

const module = await compileQuickJs(readFileSync(new URL('../dist/quickjs.wasm', import.meta.url)));
let clock = 1_700_000_000_000;
const host = {
  shouldInterrupt: () => 'Continue' as const,
  callSync: (name: string): HostCallReply => ({ kind: 'Threw', message: `no such host function: ${name}` }),
  callAsync: () => {
    throw new Error('the memory probe makes no asynchronous host calls');
  },
  log: () => {},
  nowMs: () => clock++,
  random: () => 0.5,
};

collectNow();
const before = process.memoryUsage().rss;
let peak = before;
const disposed: QuickJs[] = [];
for (let i = 0; i < 100; i++) {
  const quickJs = QuickJs.instantiate(module, { memoryBytes: 32 * MIB, stackBytes: 128 * 1024 }, host);
  // Touch every page so the memory is really committed.
  const outcome = quickJs.evalScript(`globalThis.keep = new Uint8Array(${PER_INSTANCE}).fill(${i}); keep[5]`, 'a.js');
  if (outcome.kind !== 'Returned' || outcome.value.kind !== 'Json' || JSON.parse(outcome.value.json) !== i) {
    throw new Error(`instance ${i} did not run: ${JSON.stringify(outcome)}`);
  }
  if (quickJs.wasmMemoryBytes() <= PER_INSTANCE) throw new Error(`instance ${i} has less memory than it wrote`);
  quickJs.dispose();
  disposed.push(quickJs);
  if (i % 10 === 9) {
    peak = Math.max(peak, process.memoryUsage().rss);
    collectNow();
  }
}
collectNow();
peak = Math.max(peak, process.memoryUsage().rss);
process.stdout.write(`${JSON.stringify({ before, peak, instances: disposed.length })}\n`);
