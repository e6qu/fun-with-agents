// M4: a workflow survives a kill at every node boundary. The session's process
// is killed, with SIGKILL, the moment a node's event is committed and before any
// of that event's effects is performed; a new process opens the same directory
// and must finish the workflow as if nothing had happened: every node started
// once, every conversation completed, the same result.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { ActorId } from '@fwa/core';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { open, settled, tempDirectory, text } from './support.ts';

const driver = fileURLToPath(new URL('../src/drivers/crash-driver.ts', import.meta.url));
const config = exampleConfig(DEFAULT_EXAMPLE);

const common = {
  context: [{ kind: 'Note', text: 'Part of a three-stage job.' }],
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
};
const present = (file: string) => ({ kind: 'Executable', name: `${file}-present`, language: 'Python', code: `open("${file}").read()` });

const workflow = {
  nodes: [
    { ...common, id: 'plan', role: 'reader', objective: 'Decide which two files to write.', boundaries: { kind: 'ReadOnly' }, output: { kind: 'Text' }, acceptance: [{ kind: 'ModelJudged', name: 'planned', criterion: 'Two files are named.' }] },
    { ...common, id: 'build-a', role: 'implementer', objective: 'Write the first file.', inputs: ['plan'], boundaries: { kind: 'WriteScope', paths: ['/workspace/out/a'] }, output: { kind: 'Text' }, acceptance: [present('out/a/a.txt')] },
    { ...common, id: 'build-b', role: 'implementer', objective: 'Write the second file.', inputs: ['plan'], boundaries: { kind: 'WriteScope', paths: ['/workspace/out/b'] }, output: { kind: 'Text' }, acceptance: [present('out/b/b.txt')] },
    { ...common, id: 'check', role: 'reader', objective: 'Check what was built.', inputs: ['a', 'b'], base: 'build-a', boundaries: { kind: 'ReadOnly' }, output: { kind: 'Text' }, acceptance: [{ kind: 'ModelJudged', name: 'checked', criterion: 'Both files are accounted for.' }] },
  ],
  edges: [
    { from: 'plan', to: 'build-a', input: 'plan' },
    { from: 'plan', to: 'build-b', input: 'plan' },
    { from: 'build-a', to: 'check', input: 'a' },
    { from: 'build-b', to: 'check', input: 'b' },
  ],
  inputs: [],
  results: ['check'],
  on_failure: 'cancel_running',
  concurrency: 2,
  budget: { tokens: 100000, spend_micro_usd: 2500000, wall_ms: 300000 },
};

const scripts = {
  main: [
    reply(call('m1', 'make_dir', { path: 'out' }), call('m2', 'make_dir', { path: 'out/a' }), call('m3', 'make_dir', { path: 'out/b' })),
    reply(call('m4', 'spawn_workflow', workflow)),
    reply(call('m5', 'wait', { children: ['main.w1'] })),
    reply(say('The workflow finished.')),
  ],
  'main.w1.plan': [reply(say('a.txt and b.txt'))],
  'main.w1.build-a': [reply(call('a1', 'write_file', { path: 'out/a/a.txt', content: 'from a' })), reply(say('a.txt written'))],
  'main.w1.build-b': [reply(call('b1', 'write_file', { path: 'out/b/b.txt', content: 'from b' })), reply(say('b.txt written'))],
  'main.w1.check': [reply(call('k1', 'read_file', { path: 'out/a/a.txt' })), reply(say('a.txt is present; b.txt arrives only as a payload'))],
};

/** Runs the session in another process until it kills itself at `dieAt`. Resolves with the labels it reached. */
function runUntilKilled(directory: string, dieAt: string): Promise<string[]> {
  const configFile = join(directory, 'config.json');
  const scriptFile = join(directory, 'script.json');
  writeFileSync(configFile, config);
  writeFileSync(scriptFile, JSON.stringify(scripts));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', driver, directory, configFile, scriptFile, 'Run the build as a workflow.', dieAt], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let errors = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString('utf8')));
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('error', reject);
    child.on('close', (_code, signal) => {
      clearTimeout(timer);
      const labels = out.split('\n').filter((line) => line !== '');
      if (signal !== 'SIGKILL' || labels.at(-1) !== dieAt) reject(new Error(`the driver should die by SIGKILL at ${dieAt}; it ended with ${String(signal)} after ${labels.at(-1)}; stderr: ${errors}`));
      else resolve(labels);
    });
  });
}

async function killedAt(dieAt: string): Promise<void> {
  const directory = tempDirectory('workflow-kill');
  const before = await runUntilKilled(directory, dieAt);
  assert.equal(before.filter((label) => label === dieAt).length, 1);

  const scripted = scriptedProviderByAgent('anthropic', scripts);
  const opened = await open(directory, config, scripted.provider);
  try {
    const state = await settled(opened, 120_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } }, dieAt);

    const id = ActorId.parse('main.w1');
    assert.ok(id.ok);
    const flow = opened.session.workflowState(id.value);
    assert.equal(flow.status, 'Finished', dieAt);
    assert.deepEqual(flow.nodes.map((node) => `${node.id}:${node.state.kind}:${node.attempts}`), ['plan:Succeeded:1', 'build-a:Succeeded:1', 'build-b:Succeeded:1', 'check:Succeeded:1'], `${dieAt}: every node ran once`);

    // No conversation was started twice, and none was left behind.
    assert.deepEqual(opened.session.directoryState().conversations.map((entry) => `${entry.id}:${entry.state}`).sort(), [
      'main.w1.build-a:Completed',
      'main.w1.build-b:Completed',
      'main.w1.check:Completed',
      'main.w1.plan:Completed',
      'main.w1:Completed',
      'main:Completed',
    ], dieAt);

    // The spawning agent got the one result, once.
    const main = scripted.requestsOf('main');
    const last = main.at(-1)!.items;
    const results = last.filter((item) => item.kind === 'Data' && item.label.startsWith('Result of node check'));
    assert.equal(results.length, 1, dieAt);
    assert.ok(results[0]!.kind === 'Data');
    assert.equal(text(results[0]!.content.bytes), 'a.txt is present; b.txt arrives only as a payload');
    assert.equal(last.filter((item) => item.kind === 'Note' && item.text.startsWith('Workflow main.w1 finished')).length, 1, dieAt);
    assert.deepEqual(opened.session.bugs(), [], `${dieAt}: nothing faulted on the way`);
  } finally {
    await opened.workspace.terminate();
  }
}

const NODES = ['plan', 'build-a', 'build-b', 'check'];
const BOUNDARIES = ['node_preparing', 'node_started', 'node_succeeded'];

for (const boundary of BOUNDARIES) {
  test(`M4, K1: a workflow killed at ${boundary} of each node finishes after a restart, with every node run once`, async () => {
    // Each kill point has its own session directory, so they do not disturb one another.
    await Promise.all(NODES.map((node) => killedAt(`workflow:${boundary}:${node}`)));
  });
}
