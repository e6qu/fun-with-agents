// A real OpenTelemetry Collector reads the signal files (design 31, OB4): the
// contrib distribution's `otlp_json_file` receiver watches the directory while
// `fwa run` writes it, as a user would ship the files on, and the `file`
// exporter writes what the Collector accepted. Every record of each signal
// arrives once, with every field as the agent wrote it, also when the files
// are rotated under the receiver. The model is the far end of the network,
// scripted (`fake-anthropic.ts`).
//
// The Collector is the build pinned in `scripts/otelcol.json`, which
// `scripts/fetch-otelcol.sh` fetches into `FWA_OTELCOL_CACHE`. This test
// downloads nothing: a missing or different binary fails it.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { otlp } from '@fwa/codec';
import { repoRoot, tempDirectory } from '../test/support.ts';

const CLI = resolve(repoRoot, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(repoRoot, 'packages/hosts/host-node/test-node/fake-anthropic.ts');
const CONFIG = resolve(repoRoot, 'examples/config.claude.json');
const KEY = 'sk-ant-test-collector-0000';

interface CollectorPin {
  readonly version: string;
  readonly binary: string;
  readonly binarySha256: string;
}

const PIN: CollectorPin = JSON.parse(readFileSync(resolve(repoRoot, 'scripts/otelcol.json'), 'utf8'));
const CACHE = process.env['FWA_OTELCOL_CACHE'] ?? `/opt/toolchains/otelcol/v${PIN.version}`;

/** The pinned Collector, or an error that says how to fetch it. */
function collectorBinary(): string {
  const binary = join(CACHE, PIN.binary);
  if (!existsSync(binary)) {
    throw new Error(`The OpenTelemetry Collector is not at ${binary}. This test does not download it. Fetch it with:\n  FWA_OTELCOL_CACHE=${CACHE} bash scripts/fetch-otelcol.sh`);
  }
  const found = createHash('sha256').update(readFileSync(binary)).digest('hex');
  if (found !== PIN.binarySha256) throw new Error(`${binary} has sha256 ${found}; scripts/otelcol.json pins ${PIN.binarySha256}. Delete it and fetch it again.`);
  return binary;
}

const KINDS = ['logs', 'traces', 'metrics'] as const;
type Kind = (typeof KINDS)[number];

/** Where each kind's records are in an export request: resource, scope, record. */
const LAYOUT: { readonly [K in Kind]: { readonly resources: string; readonly scopes: string; readonly records: string } } = {
  logs: { resources: 'resourceLogs', scopes: 'scopeLogs', records: 'logRecords' },
  traces: { resources: 'resourceSpans', scopes: 'scopeSpans', records: 'spans' },
  metrics: { resources: 'resourceMetrics', scopes: 'scopeMetrics', records: 'metrics' },
};

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

function isObject(value: Json | undefined): value is { readonly [key: string]: Json } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function listAt(value: Json | undefined, key: string, where: string): readonly Json[] {
  const found = isObject(value) ? value[key] : undefined;
  if (!Array.isArray(found)) throw new Error(`${where}: no list at ${key}`);
  return found;
}

/**
 * A value as OTLP/JSON means it: an object's fields that hold their default
 * (empty text, zero, false, an empty list or object) dropped, since the
 * encoding may leave those out, and its keys in order. A list keeps every
 * element, so a histogram's zero bucket counts stay.
 */
function canonical(value: Json): Json {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  const kept: [string, Json][] = [];
  for (const key of Object.keys(value).sort()) {
    const field = value[key];
    if (field === undefined) continue;
    const each = canonical(field);
    const empty = each === '' || each === 0 || each === false || each === null || (Array.isArray(each) && each.length === 0) || (isObject(each) && Object.keys(each).length === 0);
    if (!empty) kept.push([key, each]);
  }
  return Object.fromEntries(kept);
}

/** Every record in these export requests, one per signal, with its resource and scope, as text to compare. */
function records(kind: Kind, lines: readonly string[], where: string): readonly string[] {
  const layout = LAYOUT[kind];
  return lines.flatMap((line, index) => {
    const at = `${where}:${index + 1}`;
    const request: Json = JSON.parse(line);
    return listAt(request, layout.resources, at).flatMap((resource) =>
      listAt(resource, layout.scopes, at).flatMap((scope) =>
        listAt(scope, layout.records, at).map((record) =>
          JSON.stringify(canonical({ resource: isObject(resource) ? (resource['resource'] ?? null) : null, scope: isObject(scope) ? (scope['scope'] ?? null) : null, record })),
        ),
      ),
    );
  });
}

/** The whole lines of a file: what follows the last newline is still being written. */
function wholeLines(path: string): readonly string[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n');
  lines.pop();
  return lines;
}

/** What the agent wrote of a kind: every line of every file of it, rotated or being written. Each line must be one of ours. */
function written(signals: string, kind: Kind): readonly string[] {
  const files = readdirSync(signals).filter((name) => new RegExp(`\\.${kind}(\\.[1-9][0-9]*)?\\.jsonl$`).test(name));
  return files.flatMap((name) => {
    const lines = wholeLines(join(signals, name));
    for (const [index, line] of lines.entries()) assert.ok(otlp.readOtlpLine(line).ok, `${name}:${index + 1} is not a line the agent writes`);
    return records(kind, lines, name);
  });
}

/** The records in one list and not the other, counting repeats. */
function missingFrom(from: readonly string[], other: readonly string[]): readonly string[] {
  const left = new Map<string, number>();
  for (const each of other) left.set(each, (left.get(each) ?? 0) + 1);
  return from.filter((each) => {
    const count = left.get(each) ?? 0;
    left.set(each, count - 1);
    return count <= 0;
  });
}

interface Collector {
  readonly output: (kind: Kind) => string;
  readonly log: () => string;
  readonly stop: () => Promise<number | null>;
}

/** The pinned Collector, watching `signals` from before anything is written there, each kind exported to a file of its own. */
async function startCollector(base: string, signals: string): Promise<Collector> {
  const binary = collectorBinary();
  const out = join(base, 'collector');
  mkdirSync(out);
  const output = (kind: Kind): string => join(out, `${kind}.jsonl`);
  // JSON is YAML, which the Collector reads its configuration as.
  const config = {
    receivers: {
      otlp_json_file: {
        // `*.jsonl` takes the rotated files too: the receiver knows a renamed file by its first bytes, and reads on where it was.
        include: [join(signals, '*.jsonl')],
        start_at: 'beginning',
        poll_interval: '50ms',
        // Otherwise the receiver adds the name of the file it read a record from, which a rotation changes.
        include_file_name: false,
      },
    },
    exporters: Object.fromEntries(KINDS.map((kind) => [`file/${kind}`, { path: output(kind), flush_interval: '50ms' }])),
    // The Collector's own metrics would be served on a port; none are wanted here.
    service: {
      telemetry: { metrics: { level: 'none' }, logs: { level: 'info' } },
      pipelines: Object.fromEntries(KINDS.map((kind) => [kind, { receivers: ['otlp_json_file'], exporters: [`file/${kind}`] }])),
    },
  };
  const configFile = join(base, 'collector.yaml');
  writeFileSync(configFile, JSON.stringify(config, undefined, 2));
  const logFile = join(base, 'collector.log');
  const logFd = openSync(logFile, 'w');
  const child: ChildProcess = spawn(binary, ['--config', configFile], { stdio: ['ignore', logFd, logFd] });
  closeSync(logFd);
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  const log = (): string => readFileSync(logFile, 'utf8');
  const stop = async (): Promise<number | null> => {
    if (child.exitCode === null) child.kill('SIGTERM');
    return exited;
  };
  for (let waited = 0; !log().includes('Everything is ready'); waited += 50) {
    if (child.exitCode !== null || waited > 30_000) {
      await stop();
      throw new Error(`the Collector did not start:\n${log()}`);
    }
    await sleep(50);
  }
  return { output, log, stop };
}

function fwaRun(base: string, config: string): string {
  const directory = join(base, 'session');
  const script = join(base, 'script.json');
  // A file written, a program run, requests the egress proxy refuses (each a warning), and an answer: logs, spans of each kind
  // and outcome, and every kind of metric.
  writeFileSync(
    script,
    JSON.stringify([
      { tool: 'write_file', input: { path: 'notes.txt', content: 'collected\n' } },
      { tool: 'run_code', input: { code: 'console.log(6 * 7);' } },
      { tool: 'web_fetch', input: { url: 'https://example.org/one' } },
      { tool: 'web_fetch', input: { url: 'https://example.org/two' } },
      { tool: 'web_fetch', input: { url: 'https://example.org/three' } },
      { text: 'Done.' },
    ]),
  );
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, 'run', '--config', config, '--dir', directory, 'Write a note, run a program and fetch a page.'], {
    cwd: repoRoot,
    env: { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: 'script', FWA_FAKE_SCRIPT: script },
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(ran.status, 0, ran.stderr);
  return join(directory, 'signals');
}

/**
 * Runs a session while the Collector watches its signal directory, waits until
 * the Collector has exported as many records of each kind as were written, and
 * a while longer for any it would send twice, then compares them.
 */
async function collectSession(
  base: string,
  config: string,
): Promise<{ readonly signals: string; readonly exported: { readonly [K in Kind]: readonly string[] }; readonly rotatedAway: number }> {
  // The directory the configuration names, under the session's, made before the session starts so the Collector watches it throughout.
  const signals = join(base, 'session', 'signals');
  mkdirSync(signals, { recursive: true, mode: 0o700 });
  const collector = await startCollector(base, signals);
  try {
    assert.equal(fwaRun(base, config), signals);
    const expected = Object.fromEntries(KINDS.map((kind) => [kind, written(signals, kind)])) as { readonly [K in Kind]: readonly string[] };
    const exported = (kind: Kind): readonly string[] => records(kind, wholeLines(collector.output(kind)), collector.output(kind));
    for (let waited = 0; KINDS.some((kind) => exported(kind).length < expected[kind].length); waited += 100) {
      if (waited > 60_000) break;
      await sleep(100);
    }
    // Twenty polls of the receiver: long enough for a record read twice to show.
    await sleep(1_000);
    assert.equal(await collector.stop(), 0, collector.log());
    const result = Object.fromEntries(KINDS.map((kind) => [kind, exported(kind)])) as { readonly [K in Kind]: readonly string[] };
    for (const kind of KINDS) {
      assert.ok(expected[kind].length > 0, `${kind}: the session wrote some`);
      const lost = missingFrom(expected[kind], result[kind]);
      const extra = missingFrom(result[kind], expected[kind]);
      assert.deepEqual(lost, [], `${kind}: ${lost.length} of ${expected[kind].length} records written did not reach the Collector, or changed on the way`);
      assert.deepEqual(extra, [], `${kind}: the Collector exported ${extra.length} records not written as such, or more than once`);
    }
    // The Collector read every line: nothing it could not parse, no file it could not follow. One error is the Collector's
    // own race, not a fault: it lists the files and then opens each, and a file being written that was rotated in the
    // moment between the rename and the empty file taking its name is not there to open. It reads the renamed file on its
    // next poll, as the comparison above shows.
    const rotatedAway = new RegExp(`\\tFailed to open file\\t.*"error": "open ${signals.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^"/]+\\.(logs|traces|metrics)\\.jsonl: no such file or directory"`);
    const complaints = collector
      .log()
      .split('\n')
      .filter((line) => /\t(warn|error)\t/.test(line));
    assert.deepEqual(
      complaints.filter((line) => !rotatedAway.test(line)),
      [],
      collector.log(),
    );
    return { signals, exported: result, rotatedAway: complaints.length };
  } finally {
    await collector.stop();
  }
}

/** The signals the Collector exported of a kind, parsed. */
function parsed(records: readonly string[]): readonly { readonly resource: Json; readonly scope: Json; readonly record: { readonly [key: string]: Json } }[] {
  return records.map((text) => {
    const value: Json = JSON.parse(text);
    if (!isObject(value) || !isObject(value['record'])) throw new Error(`not a record: ${text}`);
    return { resource: value['resource'] ?? null, scope: value['scope'] ?? null, record: value['record'] };
  });
}

test('an OpenTelemetry Collector reading the files of `fwa run` with its otlp_json_file receiver takes every log, span and metric once, with every field as written (OB2, OB4, 31)', async () => {
  const base = tempDirectory('otel-collector');
  const { signals, exported, rotatedAway } = await collectSession(base, CONFIG);
  assert.equal(rotatedAway, 0, 'nothing was rotated, so nothing was rotated away');
  // The shipped configuration's files are large: nothing was rotated.
  assert.deepEqual(
    readdirSync(signals).filter((name) => /\.[1-9][0-9]*\.jsonl$/.test(name)),
    [],
  );

  // What a backend behind the Collector sees, in its terms: the process as the resource, the component as the scope.
  const spans = parsed(exported.traces);
  for (const { resource, scope } of [...spans, ...parsed(exported.logs), ...parsed(exported.metrics)]) {
    const attributes = JSON.stringify(resource);
    assert.match(attributes, /"key":"service\.name","value":\{"stringValue":"fwa"\}/);
    assert.match(attributes, /"key":"service\.instance\.id"/);
    assert.ok(isObject(scope) && typeof scope['name'] === 'string' && scope['name'].startsWith('fwa.') && typeof scope['version'] === 'string', JSON.stringify(scope));
  }
  // The GenAI spans (O5), with W3C ids and kinds as the enumeration's numbers.
  const names = spans.map(({ record }) => record['name']);
  assert.ok(names.includes('invoke_agent'), names.join(', '));
  assert.ok(names.some((name) => typeof name === 'string' && name.startsWith('chat ')), names.join(', '));
  assert.ok(names.some((name) => typeof name === 'string' && name.startsWith('execute_tool ')), names.join(', '));
  assert.ok(names.includes('execute_code JavaScript'), names.join(', '));
  for (const { record } of spans) {
    assert.match(String(record['traceId']), /^[0-9a-f]{32}$/);
    assert.match(String(record['spanId']), /^[0-9a-f]{16}$/);
    assert.match(String(record['startTimeUnixNano']), /^[0-9]{19}$/);
    assert.ok(record['kind'] === 1 || record['kind'] === 2 || record['kind'] === 3, JSON.stringify(record));
  }
  // A request the egress proxy refused is an error span.
  assert.ok(
    spans.some(({ record }) => isObject(record['status']) && record['status']['code'] === 2),
    'a span ended as an error',
  );
  // Logs carry their severity and the trace they were written in.
  const logs = parsed(exported.logs);
  assert.ok(logs.every(({ record }) => typeof record['severityNumber'] === 'number' && typeof record['severityText'] === 'string' && isObject(record['body'])));
  assert.ok(logs.some(({ record }) => typeof record['traceId'] === 'string'));
  // Each kind of metric: a counter as a monotonic sum of deltas, a gauge, and a histogram of deltas.
  const metrics = parsed(exported.metrics).map(({ record }) => record);
  const sum = metrics.find((metric) => isObject(metric['sum']))?.['sum'];
  assert.ok(isObject(sum) && sum['aggregationTemporality'] === 1 && sum['isMonotonic'] === true, JSON.stringify(sum));
  assert.ok(metrics.some((metric) => metric['name'] === 'process.memory.usage' && isObject(metric['gauge'])));
  const tokens = metrics.find((metric) => metric['name'] === 'gen_ai.client.token.usage')?.['histogram'];
  assert.ok(isObject(tokens) && tokens['aggregationTemporality'] === 1, JSON.stringify(tokens));
});

test('an OpenTelemetry Collector watching the files while `fwa run` rotates them takes every record once, from the rotated files and the ones being written (31)', async (t) => {
  const base = tempDirectory('otel-collector-rotated');
  const config = join(base, 'config.json');
  const shipped: { observability: { maxFileBytes: number; maxFiles: number } } = JSON.parse(readFileSync(CONFIG, 'utf8'));
  // Two lines or so a file, and none deleted: what the agent wrote is all on disk to compare with.
  writeFileSync(config, JSON.stringify({ ...shipped, observability: { ...shipped.observability, maxFileBytes: 1_500, maxFiles: 10_000 } }));
  const { signals, rotatedAway } = await collectSession(base, config);
  t.diagnostic(`the Collector found ${rotatedAway} files rotated between its listing and opening them`);
  const files = readdirSync(signals);
  for (const kind of KINDS) {
    // Records were written before and after a rotation: they are in more than one file, which the Collector was following.
    const holding = files.filter((name) => new RegExp(`\\.${kind}(\\.[1-9][0-9]*)?\\.jsonl$`).test(name) && wholeLines(join(signals, name)).length > 0);
    const rotated = holding.filter((name) => new RegExp(`\\.${kind}\\.[1-9][0-9]*\\.jsonl$`).test(name));
    assert.ok(rotated.length > 0 && holding.length > 1, `${kind}: written across rotations, in ${holding.join(', ')}`);
  }
});
