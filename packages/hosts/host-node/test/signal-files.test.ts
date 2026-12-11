// A process's signal files (design 31): where they are, who may read them,
// how a reader picks from them, and that writing and reading them reaches no
// network (OB4): shipping them is a Collector's job.

import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { appendFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { CORRELATION, none, some } from '@fwa/core';
import type { Signal, SignalQuery } from '@fwa/core';
import { otlp } from '@fwa/codec';
import { consoleTelemetry, discardTelemetry, observed, observer } from '@fwa/runtime';
import type { ObservabilityConfig } from '@fwa/runtime';
import { SIGNAL_FILE_SUFFIX, openProcessSignals, readSignalDirectory, signalFiles, stderrTelemetry } from '../src/index.ts';
import { TEST_OBSERVABILITY } from '../src/testing/testing.ts';
import { repoRoot, tempDirectory } from './support.ts';

const ALL: SignalQuery = { kinds: ['Log', 'Span', 'Metric'], session: none, agent: none, component: none, level: none, since: none, until: none, limit: 10_000 };
const SECRET = 'sk-signal-files-0123456789';
const redact = (text: string): string => text.split(SECRET).join('[REDACTED:key]');

/** Two sessions' worth of signals from one process, at known times. */
function writeSome(directory: string, settings: ObservabilityConfig, startMs: number): void {
  let clock = startMs;
  const now = (): number => clock++;
  const signals = openProcessSignals({ settings, base: directory, role: 'session', redact, also: discardTelemetry, version: 'test', attributes: [], now });
  for (const [session, agent] of [
    ['one', 'main'],
    ['two', 'main.1'],
  ] as const) {
    const log = signals.observer('session').with([
      [CORRELATION.session, session],
      [CORRELATION.actor, agent],
    ]);
    log.debug(`a detail of ${session}`);
    log.info(`${session} started`);
    log.warn(`${session} is slow`);
    const provider = log.as('provider');
    const span = provider.start('chat model', 'Client');
    provider.within(some(span.context)).count('fwa.tool.calls', '{call}', 1, [['fwa.outcome', 'Ok']]);
    span.end({ kind: 'Ok' });
  }
}

test('each process writes its own three files in the configured directory, which only its user may read (OB4, 31)', () => {
  const base = tempDirectory('signal-files');
  try {
    writeSome(base, TEST_OBSERVABILITY, 1_000);
    const directory = join(base, 'signals');
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    const names = readdirSync(directory).sort();
    assert.deepEqual(
      names.map((name) => name.replace(/^session-\d+-1000\./, 'session-<pid>-1000.')),
      ['session-<pid>-1000.logs.jsonl', 'session-<pid>-1000.metrics.jsonl', 'session-<pid>-1000.traces.jsonl'],
    );
    assert.ok(names.every((name) => name.startsWith(`session-${process.pid}-`)));
    for (const name of names) {
      assert.equal(statSync(join(directory, name)).mode & 0o777, 0o600, name);
      // Every line is one OTLP/JSON export request, as a Collector reads them.
      for (const line of readFileSync(join(directory, name), 'utf8').trimEnd().split('\n')) assert.ok(otlp.readOtlpLine(line).ok, line);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a reader picks signals by session, agent, component, level and time, the last of them first cut (OB6)', () => {
  const base = tempDirectory('signal-query');
  try {
    writeSome(base, TEST_OBSERVABILITY, 1_000);
    const directory = join(base, 'signals');
    const all = readSignalDirectory(directory, ALL);
    // 3 logs, a span and a counter for each session; oldest first.
    assert.equal(all.length, 10);
    const times = all.map((signal) => (signal.kind === 'Span' ? signal.endMs : signal.timeMs));
    assert.deepEqual(times, [...times].sort((a, b) => a - b));

    const messages = (query: Partial<SignalQuery>): readonly string[] =>
      readSignalDirectory(directory, { ...ALL, ...query }).map((signal: Signal) => (signal.kind === 'Log' ? signal.message : signal.name));
    assert.deepEqual(messages({ session: some('two'), kinds: ['Log'] }), ['a detail of two', 'two started', 'two is slow']);
    assert.deepEqual(messages({ agent: some('main.1'), kinds: ['Span'] }), ['chat model']);
    assert.deepEqual(messages({ component: some('provider') }), ['fwa.tool.calls', 'chat model', 'fwa.tool.calls', 'chat model']);
    // A level is a log's: asking for one asks for logs.
    assert.deepEqual(messages({ level: some('warn') }), ['one is slow', 'two is slow']);
    assert.deepEqual(messages({ level: some('info'), session: some('one') }), ['one started', 'one is slow']);
    const [, second] = all;
    assert.ok(second !== undefined && second.kind === 'Log');
    assert.deepEqual(messages({ kinds: ['Log'], since: some(second.timeMs), until: some(second.timeMs + 1) }), ['one started', 'one is slow']);
    assert.deepEqual(messages({ kinds: ['Log'], limit: 2 }), ['two started', 'two is slow']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the configuration keeps a component at its level and a kind of signal off; what is kept is redacted (OB5, 31)', () => {
  const base = tempDirectory('signal-settings');
  try {
    const settings: ObservabilityConfig = {
      directory: 'signals',
      levels: { ...TEST_OBSERVABILITY.levels, session: 'warn' },
      signals: { logs: 'on', traces: 'on', metrics: 'off' },
      maxFileBytes: TEST_OBSERVABILITY.maxFileBytes,
      maxFiles: TEST_OBSERVABILITY.maxFiles,
    };
    const signals = openProcessSignals({ settings, base, role: 'cli', redact, also: discardTelemetry, version: 'test', attributes: [], now: () => 5 });
    const log = signals.observer('session');
    log.info('not kept');
    log.warn(`kept, with ${SECRET} taken out`, [['fwa.argument', SECRET]]);
    log.count('fwa.tool.calls', '{call}', 1);
    log.span(`span ${SECRET}`, 'Internal', 4, { kind: 'Error', message: SECRET });
    const read = readSignalDirectory(signals.directory, ALL);
    assert.deepEqual(
      read.map((signal) => signal.kind),
      ['Log', 'Span'],
    );
    const files = readdirSync(signals.directory);
    assert.equal(files.some((name) => name.endsWith(SIGNAL_FILE_SUFFIX.Metric)), false, 'metrics that are off write no file');
    for (const name of files) assert.equal(readFileSync(join(signals.directory, name), 'utf8').includes(SECRET), false, name);
    assert.ok(read[0]?.kind === 'Log' && read[0].message === 'kept, with [REDACTED:key] taken out');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a last line still being written is not read; any other line that is not a signal is an error naming its file and line (OB4)', () => {
  const directory = tempDirectory('signal-torn');
  try {
    const files = signalFiles({ directory, role: 'relay', startedMs: 7, version: 'test', maxFileBytes: 1_000_000, maxFiles: 2 });
    const log = observer(files, 'relay', () => 9);
    log.info('whole');
    const path = `${files.prefix}${SIGNAL_FILE_SUFFIX.Log}`;
    appendFileSync(path, '{"resourceLogs":[{"reso');
    assert.deepEqual(
      readSignalDirectory(directory, ALL).map((signal) => signal.kind === 'Log' && signal.message),
      ['whole'],
    );
    appendFileSync(path, '\n');
    assert.throws(() => readSignalDirectory(directory, ALL), new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:2: not an OTLP/JSON export request`));
    // A directory nothing has written to yet holds no signals.
    assert.deepEqual(readSignalDirectory(join(directory, 'absent'), ALL), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** The size in bytes of one line of a log written at `timeMs` saying `message`, as `signalFiles` writes it. */
function lineBytes(message: string, timeMs: number): number {
  const directory = tempDirectory('signal-line');
  try {
    const files = signalFiles({ directory, role: 'relay', startedMs: 7, version: 'test', maxFileBytes: 1_000_000, maxFiles: 1 });
    observer(files, 'relay', () => timeMs).info(message);
    return statSync(`${files.prefix}${SIGNAL_FILE_SUFFIX.Log}`).size;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The messages of the logs in one file, as written. */
function messagesIn(path: string): readonly string[] {
  const text = readFileSync(path, 'utf8');
  assert.ok(text.endsWith('\n'), `${path} ends with a whole line`);
  return text
    .trimEnd()
    .split('\n')
    .flatMap((line) => {
      const parsed = otlp.readOtlpLine(line);
      assert.ok(parsed.ok, line);
      return parsed.value.signals.map((signal) => (signal.kind === 'Log' ? signal.message : signal.kind));
    });
}

test('a file is rotated when an append takes it past maxFileBytes, and not before: whole lines move to the next numbered file, and an empty one takes its name at once (31, OB4)', () => {
  const directory = tempDirectory('signal-rotate');
  try {
    // Every line the same size, so the boundary is known: two lines fill a file exactly.
    const line = lineBytes('line 1', 9);
    const files = signalFiles({ directory, role: 'relay', startedMs: 7, version: 'test', maxFileBytes: 2 * line, maxFiles: 10 });
    const log = observer(files, 'relay', () => 9);
    const active = `${files.prefix}${SIGNAL_FILE_SUFFIX.Log}`;
    const listed = (): readonly string[] => readdirSync(directory).sort();
    const name = (suffix: string): string => `relay-${process.pid}-7${suffix}`;

    log.info('line 1');
    log.info('line 2');
    // At the limit exactly, the file has not passed it.
    assert.equal(statSync(active).size, 2 * line);
    assert.deepEqual(listed(), [name('.logs.jsonl')]);
    log.info('line 3');
    // Past it: the file, with the line that took it past, is the first rotated file.
    assert.deepEqual(messagesIn(join(directory, name('.logs.1.jsonl'))), ['line 1', 'line 2', 'line 3']);
    // An empty file takes the name at once, with the same mode: a Collector that listed the name just before the rename
    // opens it rather than failing to (OB4).
    assert.deepEqual(listed(), [name('.logs.1.jsonl'), name('.logs.jsonl')]);
    assert.equal(statSync(active).size, 0);
    assert.equal(statSync(active).mode & 0o777, 0o600);
    for (const message of ['line 4', 'line 5', 'line 6', 'line 7']) log.info(message);
    assert.deepEqual(listed(), [name('.logs.1.jsonl'), name('.logs.2.jsonl'), name('.logs.jsonl')]);
    assert.deepEqual(messagesIn(join(directory, name('.logs.2.jsonl'))), ['line 4', 'line 5', 'line 6']);
    assert.deepEqual(messagesIn(active), ['line 7']);
    // Each kind rotates on its own: a span file of the same process is not touched.
    log.span('a span', 'Internal', 1, { kind: 'Ok' });
    assert.ok(listed().includes(name('.traces.jsonl')));
    // Rotated files still match a Collector's `*.jsonl`.
    assert.ok(listed().every((entry) => entry.endsWith('.jsonl')));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('past maxFiles rotated files of a kind, the oldest are deleted, and a reader reads what is kept (31)', () => {
  const directory = tempDirectory('signal-delete');
  try {
    // Every line takes its file past one byte: each is rotated as it is written.
    const files = signalFiles({ directory, role: 'relay', startedMs: 7, version: 'test', maxFileBytes: 1, maxFiles: 2 });
    let clock = 100;
    const log = observer(files, 'relay', () => clock++);
    for (const message of ['one', 'two', 'three', 'four', 'five']) log.info(message);
    assert.deepEqual(readdirSync(directory).sort(), [`relay-${process.pid}-7.logs.4.jsonl`, `relay-${process.pid}-7.logs.5.jsonl`, `relay-${process.pid}-7.logs.jsonl`]);
    assert.deepEqual(
      readSignalDirectory(directory, ALL).map((signal) => signal.kind === 'Log' && signal.message),
      ['four', 'five'],
    );
    // A process that starts again under the same name goes on from the numbers it finds, and keeps deleting the oldest.
    const again = signalFiles({ directory, role: 'relay', startedMs: 7, version: 'test', maxFileBytes: 1, maxFiles: 2 });
    observer(again, 'relay', () => clock++).info('six');
    assert.deepEqual(readdirSync(directory).sort(), [`relay-${process.pid}-7.logs.5.jsonl`, `relay-${process.pid}-7.logs.6.jsonl`, `relay-${process.pid}-7.logs.jsonl`]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a reader reads a process\'s rotated files in their order and then the one being written, across processes and kinds (31, OB6)', () => {
  const directory = tempDirectory('signal-read-rotated');
  try {
    const line = lineBytes('first 1', 5);
    // Two processes, at one time: only the order of the files says which line came first.
    const first = signalFiles({ directory, role: 'session', startedMs: 1, version: 'test', maxFileBytes: line, maxFiles: 100 });
    const second = signalFiles({ directory, role: 'sandbox', startedMs: 2, version: 'test', maxFileBytes: 2 * line, maxFiles: 100 });
    const one = observer(first, 'session', () => 5);
    const two = observer(second, 'sandbox', () => 5);
    for (let index = 1; index <= 9; index++) {
      one.info(`first ${index}`);
      two.info(`other ${index}`);
    }
    // Rotated past ten, so a name order would put 10 before 2.
    for (let index = 10; index <= 12; index++) one.info(`first ${index}`);
    const read = readSignalDirectory(directory, { ...ALL, kinds: ['Log'] }).map((signal) => (signal.kind === 'Log' ? signal.message : ''));
    assert.deepEqual(
      read.filter((message) => message.startsWith('first')),
      Array.from({ length: 12 }, (_, index) => `first ${index + 1}`),
    );
    assert.deepEqual(
      read.filter((message) => message.startsWith('other')),
      Array.from({ length: 9 }, (_, index) => `other ${index + 1}`),
    );
    assert.ok(readdirSync(directory).includes(`session-${process.pid}-1.logs.11.jsonl`));
    // The limit takes the last ones, across the files.
    assert.deepEqual(
      readSignalDirectory(directory, { ...ALL, kinds: ['Log'], session: none, limit: 2 }).map((signal) => signal.kind === 'Log' && signal.message),
      read.slice(-2),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('standard error shows warnings and errors as lines, or with --trace every signal as JSON (31)', () => {
  const plain: string[] = [];
  const quiet = observer(stderrTelemetry((text) => plain.push(text), false), 'cli', () => 3);
  quiet.info('not shown');
  quiet.warn('shown');
  quiet.error('also shown');
  quiet.count('fwa.tool.calls', '{call}', 1);
  assert.deepEqual(plain, ['! cli: shown\n', '! cli: also shown\n']);

  const traced: string[] = [];
  const loud = observer(stderrTelemetry((text) => traced.push(text), true), 'cli', () => 3);
  loud.info('shown');
  loud.count('fwa.tool.calls', '{call}', 1);
  assert.equal(traced.length, 2);
  for (const line of traced) {
    assert.ok(line.endsWith('\n'));
    assert.ok(otlp.signal.read(JSON.parse(line), '$').ok, line);
  }
});

/** Every way a Node or Deno process opens a connection, made to fail the test while it is replaced. */
function withNoNetwork(run: () => Promise<void>): Promise<readonly string[]> {
  const tried: string[] = [];
  const fetch = globalThis.fetch;
  const connect = net.Socket.prototype.connect;
  const send = dgram.Socket.prototype.send;
  const WebSocket = globalThis.WebSocket;
  globalThis.fetch = (input: string | URL | Request) => {
    tried.push(`fetch ${String(input)}`);
    return Promise.reject(new Error('no network in this test'));
  };
  net.Socket.prototype.connect = function (this: net.Socket) {
    tried.push('net.Socket.connect');
    throw new Error('no network in this test');
  };
  dgram.Socket.prototype.send = function () {
    tried.push('dgram.Socket.send');
    throw new Error('no network in this test');
  };
  globalThis.WebSocket = class {
    constructor(url: string | URL) {
      tried.push(`WebSocket ${String(url)}`);
      throw new Error('no network in this test');
    }
  } as unknown as typeof WebSocket;
  return run().then(
    () => tried,
    (cause: unknown) => {
      throw cause;
    },
  ).finally(() => {
    globalThis.fetch = fetch;
    net.Socket.prototype.connect = connect;
    dgram.Socket.prototype.send = send;
    globalThis.WebSocket = WebSocket;
  });
}

test('writing and reading signals opens no connection: the process makes no network request for them (OB4)', async () => {
  const base = tempDirectory('signal-network');
  try {
    const tried = await withNoNetwork(async () => {
      writeSome(base, TEST_OBSERVABILITY, 2_000);
      const signals = openProcessSignals({ settings: TEST_OBSERVABILITY, base, role: 'sandbox', redact, also: stderrTelemetry(() => undefined, true), version: 'test', attributes: [], now: Date.now });
      const log = signals.observer('sandbox');
      const span = log.start('execute_code JavaScript', 'Server');
      log.within(some(span.context)).histogram('fwa.realm.duration', 's', 0.5, [0.1, 1]);
      span.end({ kind: 'Ok' });
      assert.ok((await signals.telemetry.read(ALL)).length > 0);
      // A Worker's console is the other place signals go.
      const lines: string[] = [];
      const onConsole = observed(consoleTelemetry({ log: (line: string) => lines.push(line), warn: (line: string) => lines.push(line), error: (line: string) => lines.push(line) }, 10), TEST_OBSERVABILITY, redact);
      observer(onConsole, 'relay', Date.now).warn('to the console');
      assert.equal((await onConsole.read(ALL)).length, 1);
      assert.equal(lines.length, 1);
    });
    assert.deepEqual(tried, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the modules that write and read signals import no module that reaches the network (OB4)', () => {
  const sources = [
    'packages/agent/core/src/domain/signals.ts',
    'packages/agent/codec/src/otlp/otlp.ts',
    'packages/agent/runtime/src/observability',
    'packages/hosts/host-node/src/observability',
    'packages/egress/egress/src/proxy/signal-redaction.ts',
  ].flatMap((path) => {
    const full = join(repoRoot, path);
    return statSync(full).isDirectory() ? readdirSync(full).map((name) => join(full, name)) : [full];
  });
  assert.ok(sources.length >= 8);
  const network = /from '(node:)?(net|http|https|http2|dgram|tls|dns)'|\bfetch\(|new WebSocket\(|XMLHttpRequest|sendBeacon/;
  for (const source of sources) assert.equal(network.test(readFileSync(source, 'utf8')), false, source);
});
