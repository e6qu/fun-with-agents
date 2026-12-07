// Prints the measurements the design's budgets are judged against: start-up
// time, memory, and what `import numpy` asks of the `SyncFs`. Not a test.
//
//   node packages/sandbox/python/test/support/measure.ts hello
//   node packages/sandbox/python/test/support/measure.ts numpy
//
// Each mode runs in its own process so that the memory figures are its own.

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { installWheel, loadPythonAssets, PYODIDE_PINS, resolveWheels, runPython } from '../../src/index.ts';
import type { PythonRun } from '../../src/index.ts';
import { countingSyncFs, createDiskSyncFs } from './disk-syncfs.ts';
import { cachedWheel, count, MIB, pyodideFile, readPinnedBytes, text, workspacePath } from './harness.ts';

const REPEATS = 5;

function megabytes(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

function milliseconds(value: number): string {
  return `${Math.round(value)} ms`;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1] ?? 0;
}

function summary(values: readonly number[]): string {
  return `median ${milliseconds(median(values))}, min ${milliseconds(Math.min(...values))}, max ${milliseconds(Math.max(...values))}`;
}

function compressed(label: string, bytes: Uint8Array): number {
  const gzip = gzipSync(bytes, { level: 9 }).length;
  const brotli = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }).length;
  console.log(`  ${label}: ${megabytes(bytes.length)} raw, ${megabytes(gzip)} gzip -9, ${megabytes(brotli)} brotli -9`);
  return gzip;
}

const mode = process.argv[2];
if (mode !== 'hello' && mode !== 'numpy') throw new Error('usage: measure.ts hello|numpy');

const directory = mkdtempSync(join(tmpdir(), 'fwa-python-measure-'));
process.on('exit', () => rmSync(directory, { recursive: true, force: true }));
const workspace = createDiskSyncFs(mkdtempSync(join(directory, 'workspace-'))).fs;
const siteDisk = createDiskSyncFs(mkdtempSync(join(directory, 'site-packages-'))).fs;

const loadStarted = performance.now();
const loaded = await loadPythonAssets(readPinnedBytes());
if (!loaded.ok) throw new Error(JSON.stringify(loaded.error));
const assets = loaded.value;
console.log(`Pyodide ${PYODIDE_PINS.version} (Python ${PYODIDE_PINS.python}) on Node ${process.version}`);
console.log(`check hashes, parse lock, compile wasm: ${milliseconds(performance.now() - loadStarted)}`);

let wheelBytes = 0;
if (mode === 'numpy') {
  const wheels = resolveWheels(assets.lock, ['numpy']);
  if (!wheels.ok) throw new Error(JSON.stringify(wheels.error));
  for (const pin of wheels.value) {
    const wheel = cachedWheel(pin);
    wheelBytes += wheel.length;
    const installStarted = performance.now();
    const installed = await installWheel({ wheel, sha256: pin.sha256, target: siteDisk });
    if (!installed.ok) throw new Error(JSON.stringify(installed.error));
    console.log(
      `install ${pin.fileName}: ${installed.value.files} files, ${megabytes(installed.value.bytes)} unpacked, ${milliseconds(performance.now() - installStarted)}`,
    );
  }
}

const code = mode === 'hello' ? 'print("hello")' : 'import numpy\nprint(numpy.arange(10).sum())';
const starts: number[] = [];
const programs: number[] = [];
let last: PythonRun | undefined;
for (let i = 0; i < REPEATS; i++) {
  const site = countingSyncFs(siteDisk);
  const result = await runPython({
    assets,
    workspace,
    sitePackages: site.fs,
    sharedLibraries: { kind: 'None' },
    code,
    cwd: workspacePath('/'),
    limits: { wallMs: count(120_000), memoryBytes: count(512 * MIB), outputBytes: count(MIB) },
    nowMs: () => performance.now(),
    hostCall: { kind: 'None' },
    stopRequested: () => false,
  });
  if (result.end.kind !== 'Exited' || result.end.code !== 0) throw new Error(`${JSON.stringify(result.end)}\n${text(result.stderr)}`);
  starts.push(result.usage.startMs);
  programs.push(result.usage.totalMs - result.usage.startMs);
  last = result;
  const tally = site.tally();
  console.log(
    `run ${i + 1}: start ${milliseconds(result.usage.startMs)}, program ${milliseconds(result.usage.totalMs - result.usage.startMs)}, ` +
      `wasm memory ${megabytes(result.usage.memoryBytes)}, process RSS ${megabytes(process.memoryUsage().rss)}; ` +
      `site-packages: ${tally.calls.stat} stat, ${tally.calls.list} list, ${tally.calls.read} read ` +
      `(${megabytes(tally.readBytes)}, largest ${tally.largestRead} bytes), ${tally.calls.write} write`,
  );
  // Let the event loop turn, so that the loader's own unused file reads finish and are freed.
  await new Promise((resolve) => setTimeout(resolve, 200));
}
if (last === undefined) throw new Error('no runs');

console.log(`interpreter start (fresh interpreter, ${REPEATS} runs): ${summary(starts)}`);
console.log(`program (${JSON.stringify(code)}): ${summary(programs)}`);
console.log(`start + program: ${summary(starts.map((start, i) => start + (programs[i] ?? 0)))}`);
console.log(`wasm memory at the end of a run: ${megabytes(last.usage.memoryBytes)}`);
console.log(`process RSS now: ${megabytes(process.memoryUsage().rss)}, peak ${megabytes(process.resourceUsage().maxRSS * 1024)}`);

console.log('sizes:');
let total = compressed('pyodide.asm.wasm', readFileSync(pyodideFile('pyodide.asm.wasm')));
total += compressed('pyodide.asm.mjs', readFileSync(pyodideFile('pyodide.asm.mjs')));
total += compressed('pyodide.mjs', readFileSync(pyodideFile('pyodide.mjs')));
console.log(`  python_stdlib.zip: ${megabytes(statSync(pyodideFile('python_stdlib.zip')).size)} (already compressed)`);
total += statSync(pyodideFile('python_stdlib.zip')).size;
if (mode === 'numpy') {
  console.log(`  numpy wheel: ${megabytes(wheelBytes)} (already compressed)`);
  total += wheelBytes;
}
console.log(`  total compressed (gzip for the uncompressed files): ${megabytes(total)}`);
