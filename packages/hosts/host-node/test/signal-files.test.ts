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
    const files = signalFiles({ directory, role: 'relay', startedMs: 7, version: 'test' });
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
