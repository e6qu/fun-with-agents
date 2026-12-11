// `fwa logs`, `fwa traces` and `fwa metrics` as a user runs them (design 31,
// OB6): after `fwa run`, they read its signal files, picked by session, agent,
// component, level and time, as text or as JSON; and the model key the run
// used is in none of the files (OB5). Run by Node only: it starts the Node
// entry point. The model is the far end of the network, scripted
// (`fake-anthropic.ts`).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { CORRELATION, attributeOf } from '@fwa/core';
import type { Signal } from '@fwa/core';
import { otlp } from '@fwa/codec';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
const CONFIG = resolve(root, 'examples/config.claude.json');
// Made up. The egress proxy sends it to the fake model, which does not look at it.
const KEY = 'sk-ant-test-signals-0000';

function fwa(line: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, ...line], {
    cwd: root,
    env: { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: 'say' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

function read(stdout: string): readonly Signal[] {
  return stdout
    .trimEnd()
    .split('\n')
    .map((line) => {
      const parsed = otlp.signal.read(JSON.parse(line), '$');
      if (!parsed.ok) throw new Error(`not a signal: ${line}`);
      return parsed.value;
    });
}

test('after `fwa run`, `fwa logs`, `traces` and `metrics` read its signals, filtered, and no file holds the key (OB5, OB6, 31)', () => {
  const directory = join(tempDirectory('cli-signals'), 'session');
  const ran = fwa(['run', '--config', CONFIG, '--dir', directory, 'Say done.']);
  assert.equal(ran.status, 0, ran.stderr);
  const signals = join(directory, 'signals');

  // Every file a process wrote is in the directory the configuration names, under the session's.
  const files = readdirSync(signals);
  assert.ok(files.some((name) => name.endsWith('.logs.jsonl')));
  assert.ok(files.some((name) => name.endsWith('.traces.jsonl')));
  assert.ok(files.some((name) => name.endsWith('.metrics.jsonl')));
  for (const name of files) assert.equal(readFileSync(join(signals, name), 'utf8').includes(KEY), false, `${name} holds the key`);

  const logs = fwa(['logs', '--signals', signals, '--limit', '1000', '--json']);
  assert.equal(logs.status, 0, logs.stderr);
  const logged = read(logs.stdout);
  assert.ok(logged.length > 0 && logged.every((signal) => signal.kind === 'Log'));
  const sessionId = attributeOf(logged[0]?.attributes ?? [], CORRELATION.session);
  assert.equal(sessionId.kind, 'Some', 'a session process names its session on every log');
  const session = String(sessionId.kind === 'Some' ? sessionId.value : '');

  // Traces: the turn and its model call, as text and as JSON, by session and agent.
  const traces = fwa(['traces', '--signals', signals, '--limit', '1000', '--session', session, '--agent', 'main', '--json']);
  assert.equal(traces.status, 0, traces.stderr);
  const spans = read(traces.stdout);
  const names = spans.map((span) => (span.kind === 'Span' ? span.name : ''));
  assert.ok(names.includes('invoke_agent'), names.join(', '));
  assert.ok(names.some((name) => name.startsWith('chat ')), names.join(', '));
  const text = fwa(['traces', '--signals', signals, '--limit', '1000', '--component', 'session']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^\S+Z \d+ms session \S+\/main invoke_agent \[ok\] trace=[0-9a-f]{32} span=[0-9a-f]{16} parent=-/m);
  assert.equal(fwa(['traces', '--signals', signals, '--limit', '1000', '--agent', 'nobody']).stdout, '', 'no agent of that name: nothing');
  const last = fwa(['traces', '--signals', signals, '--limit', '1', '--json']);
  assert.equal(read(last.stdout).length, 1);

  // Logs by level and by time: a level keeps that level and those above it; a time bounds both ends.
  const warnings = fwa(['logs', '--signals', signals, '--limit', '1000', '--level', 'warn', '--json']);
  assert.equal(warnings.status, 0, warnings.stderr);
  assert.ok(warnings.stdout === '' || read(warnings.stdout).every((signal) => signal.kind === 'Log' && (signal.level === 'warn' || signal.level === 'error')));
  assert.equal(fwa(['logs', '--signals', signals, '--limit', '1000', '--until', '1970-01-01T00:00:00Z']).stdout, '');
  const since = fwa(['logs', '--signals', signals, '--limit', '1000', '--since', '1970-01-01T00:00:00Z', '--json']);
  assert.equal(read(since.stdout).length, logged.length);

  // Metrics, summed by name and attributes: the model's tokens and the session's memory are there.
  const metrics = fwa(['metrics', '--signals', signals, '--limit', '100000']);
  assert.equal(metrics.status, 0, metrics.stderr);
  assert.match(metrics.stdout, /^gen_ai\.client\.token\.usage histogram count=1 sum=10 \{token\} .*gen_ai\.token\.type="input"/m);
  assert.match(metrics.stdout, /^process\.memory\.usage gauge last=\d+ By /m);
  assert.equal(metrics.stdout.includes(KEY), false);
});

test('with small signal files, `fwa run` rotates them and `fwa logs`, `traces` and `metrics` read every line across the rotated files, in order (31)', () => {
  const base = tempDirectory('cli-signals-rotated');
  const config = join(base, 'config.json');
  const shipped: { observability: { maxFileBytes: number; maxFiles: number } } = JSON.parse(readFileSync(CONFIG, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...shipped, observability: { ...shipped.observability, maxFileBytes: 600, maxFiles: 10_000 } }));
  const directory = join(base, 'session');
  const ran = fwa(['run', '--config', config, '--dir', directory, 'Say done.']);
  assert.equal(ran.status, 0, ran.stderr);
  const signals = join(directory, 'signals');
  const files = readdirSync(signals);
  for (const [command, part] of [
    ['logs', 'logs'],
    ['traces', 'traces'],
    ['metrics', 'metrics'],
  ] as const) {
    const rotated = files.filter((name) => new RegExp(`\\.${part}\\.\\d+\\.jsonl$`).test(name));
    assert.ok(rotated.length > 0, `${part}: some files were rotated`);
    // Every line, of the rotated files and the ones being written, as the files hold them.
    const written = files
      .filter((name) => name.endsWith(`.${part}.jsonl`) || rotated.includes(name))
      .flatMap((name) => readFileSync(join(signals, name), 'utf8').split('\n').slice(0, -1))
      .flatMap((line) => {
        const parsed = otlp.readOtlpLine(line);
        if (!parsed.ok) throw new Error(`not a whole line: ${line}`);
        return parsed.value.signals;
      });
    const shown = fwa([command, '--signals', signals, '--limit', '100000', '--json']);
    assert.equal(shown.status, 0, shown.stderr);
    const read = shown.stdout.trimEnd().split('\n');
    assert.equal(read.length, written.length, `${command}: every line is read once`);
    const times = read.map((line) => {
      const parsed = otlp.signal.read(JSON.parse(line), '$');
      if (!parsed.ok) throw new Error(`not a signal: ${line}`);
      return parsed.value.kind === 'Span' ? parsed.value.endMs : parsed.value.timeMs;
    });
    assert.deepEqual(times, [...times].sort((a, b) => a - b), `${command}: in order`);
  }
});

test('a command line `logs`, `traces` or `metrics` does not take is refused with exit 2 and the usage, and reads nothing (OB6)', () => {
  const directory = tempDirectory('cli-signals-usage');
  for (const line of [
    ['logs', '--limit', '10'],
    ['logs', '--signals', directory],
    ['logs', '--signals', directory, '--limit', '0'],
    ['traces', '--signals', directory, '--limit', '10', '--level', 'warn'],
    ['metrics', '--signals', directory, '--limit', '10', '--component', 'nothing'],
    ['logs', '--signals', directory, '--limit', '10', '--level', 'loud'],
    ['logs', '--signals', directory, '--limit', '10', '--since', 'yesterday'],
    ['logs', '--signals', directory, '--limit', '10', 'extra'],
  ]) {
    const refused = fwa(line);
    assert.equal(refused.status, 2, `${line.join(' ')}: ${refused.stderr}`);
    assert.match(refused.stderr, /^fwa (logs|traces|metrics): /);
    assert.match(refused.stderr, /fwa logs {4}--signals <directory> --limit <count>/);
    assert.equal(refused.stdout, '');
  }
  // A directory nothing has written to holds no signals: nothing is printed, and that is not an error.
  const empty = fwa(['logs', '--signals', join(directory, 'none'), '--limit', '10']);
  assert.deepEqual([empty.status, empty.stdout], [0, '']);
});
