// One measurement of `scripts/budgets.ts`, in a process of its own so that
// what it measures is not mixed with what the parent has loaded. The parent
// starts this file once per measurement and reads one line of JSON from it.
//
//   build <directory> <events>     a session whose main log has at least <events> events
//   recover <directory> <events>   open that session again; how long until it is ready
//   heap                           the heap of an agent with a new session, before its first request

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { none } from '../packages/core/src/index.ts';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../packages/evals/src/index.ts';
import type { ScriptedReply } from '../packages/evals/src/index.ts';
import { nodeHost, openNodeSession, silentTelemetry } from '../packages/host-node/src/index.ts';
import type { NodeSession } from '../packages/host-node/src/index.ts';
import { MAIN_AGENT } from '../packages/runtime/src/index.ts';
import type { ModelProvider } from '../packages/runtime/src/index.ts';

/** Tool calls in one scripted model turn. The example configuration's bound. */
const CALLS_PER_TURN = 20;

const offline: typeof fetch = async () => {
  throw new Error('a budget measurement must not reach the network');
};

/**
 * The shipped example configuration, with the two run bounds lifted that a
 * session of ten thousand events in one user turn would otherwise stop at.
 * Nothing that recovery reads is changed: the checkpoint interval is the
 * shipped one.
 */
function measuredConfig(events: number): string {
  const settings: { bounds: { modelTurnsPerSession: number; modelTurnsPerUserTurn: number } } = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  settings.bounds.modelTurnsPerSession = turnsFor(events) + 10;
  settings.bounds.modelTurnsPerUserTurn = turnsFor(events) + 10;
  return JSON.stringify(settings);
}

function open(directory: string, configText: string, provider: ModelProvider): Promise<NodeSession> {
  return openNodeSession({
    host: nodeHost(),
    directory,
    session: 'budget',
    configText,
    environment: {},
    fetch: offline,
    providers: [provider],
    telemetry: silentTelemetry,
    notify: () => undefined,
    diagnostics: (text) => process.stderr.write(text),
    evaluation: none,
  });
}

function eventCount(opened: NodeSession): number {
  return opened.session.read(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER).length;
}

async function stopped(opened: NodeSession, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (opened.session.stateOf(MAIN_AGENT).phase.kind !== 'Stopped') {
    if (Date.now() - started > timeoutMs) throw new Error(`the agent did not stop within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Model turns enough for `events` events: a turn of twenty tool calls writes a little over forty. */
function turnsFor(events: number): number {
  return Math.ceil(events / (2 * CALLS_PER_TURN)) + 2;
}

async function build(directory: string, events: number): Promise<object> {
  const turns = turnsFor(events);
  const script: ScriptedReply[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const calls = [];
    for (let index = 0; index < CALLS_PER_TURN; index++) {
      const n = turn * CALLS_PER_TURN + index;
      calls.push(call(`c${n}`, 'write_file', { path: `note-${n}.txt`, content: `note ${n}\n` }));
    }
    script.push(reply(...calls));
  }
  script.push(reply(say('Done.')));
  const started = Date.now();
  const opened = await open(directory, measuredConfig(events), scriptedProvider('anthropic', script).provider);
  try {
    opened.session.send('Write the notes.', 'Next');
    await stopped(opened, 600_000);
    const phase = opened.session.stateOf(MAIN_AGENT).phase;
    const written = eventCount(opened);
    if (phase.kind !== 'Stopped' || phase.reason.kind !== 'Completed') throw new Error(`the session to measure did not complete: ${JSON.stringify(phase)} after ${written} events`);
    if (written < events) throw new Error(`the session to measure has ${written} events, fewer than the ${events} asked for`);
    return { events: written, buildMs: Date.now() - started };
  } finally {
    await opened.workspace.terminate();
  }
}

async function recover(directory: string, events: number): Promise<object> {
  // `performance.now()` counts from the start of this process.
  const started = performance.now();
  const opened = await open(directory, measuredConfig(events), scriptedProvider('anthropic', []).provider);
  const readyMs = performance.now() - started;
  try {
    const state = opened.session.stateOf(MAIN_AGENT);
    return {
      // From the call that opens the session to the session being ready: every actor's state folded from its log.
      readyMs,
      // From the start of this process: the above, and loading the agent's own code from source before it.
      sinceProcessStartMs: started + readyMs,
      events: eventCount(opened),
      seq: state.seq,
      phase: state.phase.kind,
    };
  } finally {
    await opened.workspace.terminate();
  }
}

async function heap(): Promise<object> {
  const collect: unknown = Reflect.get(globalThis, 'gc');
  if (typeof collect !== 'function') throw new Error('the heap measurement needs node --expose-gc');
  const settle = async (): Promise<number> => {
    // Twice, with a turn of the event loop between: what the first collection frees can free more.
    collect();
    await new Promise((resolve) => setTimeout(resolve, 50));
    collect();
    return process.memoryUsage().heapUsed;
  };
  const loaded = await settle();
  const directory = mkdtempSync(join(tmpdir(), 'fwa-budget-heap-'));
  const opened = await open(directory, measuredConfig(0), scriptedProvider('anthropic', []).provider);
  try {
    const ready = await settle();
    return { loadedHeapBytes: loaded, readyHeapBytes: ready, node: process.version };
  } finally {
    await opened.workspace.terminate();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<object> {
  const [mode, directory, count] = process.argv.slice(2);
  if (mode === 'build' && directory !== undefined && count !== undefined) return build(directory, Number(count));
  if (mode === 'recover' && directory !== undefined && count !== undefined) return recover(directory, Number(count));
  if (mode === 'heap') return heap();
  throw new Error('usage: budget-probe.ts build <directory> <events> | recover <directory> <events> | heap');
}

process.stdout.write(`${JSON.stringify(await main())}\n`);
