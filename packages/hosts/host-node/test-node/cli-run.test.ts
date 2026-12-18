// `fwa run` with a goal and with a JSON Schema, and its exit codes (30.4,
// 30.5). Run by Node only: it starts the Node entry point, with the model
// scripted at the far end of the network (`fake-anthropic.ts`) and the
// acceptance checks run by the real realm.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import type { StopReason } from '@fwa/core';
import { RUN_EXIT_CODES, USAGE } from '../src/cli/usage.ts';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
const CONFIG = resolve(root, 'examples/config.claude.json');
// Made up. The egress proxy sends it to the fake model, which does not look at it.
const KEY = 'sk-ant-test-0000';

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function fwa(parent: string, line: readonly string[], script: readonly unknown[]): Ran {
  const file = join(parent, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  const env = { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: 'script', FWA_FAKE_SCRIPT: file };
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, ...line], { cwd: root, env, encoding: 'utf8', timeout: 90_000 });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

function written(parent: string, name: string, value: unknown): string {
  const file = join(parent, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

const GOAL = { acceptance: [{ kind: 'Executable', name: 'answer-written', language: 'Python', code: 'assert open("answer.txt").read().strip() == "yes"' }] };

test('30.4: `run --goal` keeps the agent working while a check fails, and exits 0 once every check passes', () => {
  const parent = tempDirectory('cli-run-goal');
  const goal = written(parent, 'goal.json', GOAL);
  const ran = fwa(parent, ['run', '--config', CONFIG, '--dir', join(parent, 'session'), '--goal', goal, 'Write answer.txt holding the word yes.'], [
    // It says it is done before it is.
    { text: 'Done.' },
    { tool: 'write_file', input: { path: 'answer.txt', content: 'yes\n' } },
    { text: 'Written.' },
  ]);
  assert.equal(ran.status, RUN_EXIT_CODES.Completed, ran.stderr);
  assert.match(ran.stderr, /^# goal: the turn ends when its acceptance check passes \(answer-written\)$/m);
  assert.match(ran.stderr, /^! goal not met yet, the agent goes on: answer-written$/m);
  assert.equal(ran.stderr.match(/goal not met yet/g)?.length, 1);
});

test('30.4: a goal file that does not parse is a usage error, and opens no session', () => {
  const parent = tempDirectory('cli-run-bad-goal');
  const directory = join(parent, 'session');
  const goal = written(parent, 'goal.json', { acceptance: [] });
  const ran = fwa(parent, ['run', '--config', CONFIG, '--dir', directory, '--goal', goal, 'Go.'], []);
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stderr, /^fwa: .*goal\.json does not parse at \$\.acceptance/);
  assert.equal(existsSync(directory), false);
});

const SCHEMA = { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'], additionalProperties: false };

test('30.5: `run --json-schema` asks for a conforming answer and prints it alone on standard output', () => {
  const parent = tempDirectory('cli-run-schema');
  const schema = written(parent, 'schema.json', SCHEMA);
  const ran = fwa(parent, ['run', '--config', CONFIG, '--dir', join(parent, 'session'), '--json-schema', schema, 'What is six times seven?'], [{ text: '{"answer": 42}' }]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, '{"answer": 42}\n');
  // What the agent said on the way went to standard error with the rest.
  assert.ok(ran.stderr.includes('{"answer": 42}'));
});

test('30.5: an answer that does not conform to the schema is a failed run, with its own exit code', () => {
  for (const [answer, why] of [
    ['Forty-two.', /it is not JSON/],
    ['{"answer": "42"}', /at \$\.answer, expected/],
  ] as const) {
    const parent = tempDirectory('cli-run-schema-fails');
    const schema = written(parent, 'schema.json', SCHEMA);
    const ran = fwa(parent, ['run', '--config', CONFIG, '--dir', join(parent, 'session'), '--json-schema', schema, 'What is six times seven?'], [{ text: answer }]);
    assert.equal(ran.status, 11, ran.stderr);
    assert.equal(ran.stdout, '');
    assert.match(ran.stderr, /! the final answer does not conform to .*schema\.json: /);
    assert.match(ran.stderr, why);
    // What it said is not lost: it went to standard error.
    assert.ok(ran.stderr.includes(answer));
  }
});

test('30.5: a schema file this agent does not take is a usage error', () => {
  const parent = tempDirectory('cli-run-bad-schema');
  const schema = join(parent, 'schema.json');
  writeFileSync(schema, '{"type": ');
  const ran = fwa(parent, ['run', '--config', CONFIG, '--dir', join(parent, 'session'), '--json-schema', schema, 'Go.'], []);
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stderr, /^fwa: .*schema\.json is not a JSON Schema this agent takes/);
});

test('30.5: each stop reason has its own exit code, and the usage says which', () => {
  const codes = Object.entries(RUN_EXIT_CODES);
  const kinds: readonly StopReason['kind'][] = ['Completed', 'Blocked', 'UserStopped', 'Cancelled', 'LimitReached', 'LoopDetected', 'HookFailed', 'Failed', 'CoreFault', 'RecoveryFailed'];
  assert.deepEqual(codes.map(([kind]) => kind).sort(), [...kinds].sort());
  const values = codes.map(([, code]) => code);
  assert.equal(new Set([...values, 1, 2, 11, 130]).size, values.length + 4, 'no code is shared, nor taken by a refusal, a usage error, a nonconforming answer or an interrupt');
  const flat = USAGE.replaceAll(/\s+/g, ' ');
  for (const [kind, code] of codes) assert.ok(new RegExp(`\\b${code} when`).test(flat), `${kind}: ${code}`);
  for (const other of [11, 130]) assert.ok(flat.includes(`${other} when`), String(other));
});

test('run fails even when a truncated or refused answer would pass the JSON schema', () => {
  for (const stopReason of ['max_tokens', 'refusal']) {
    const parent = tempDirectory('cli-run-incomplete');
    const schema = written(parent, 'schema.json', SCHEMA);
    const ran = fwa(parent, ['run', '--config', CONFIG, '--dir', join(parent, 'session'), '--json-schema', schema, 'Go.'], [{ text: '{"answer": 42}', stopReason }]);
    assert.equal(ran.status, 3, ran.stderr);
    assert.equal(ran.stdout, '');
  }
});
