// One measurement of `scripts/budgets.ts`, in a process of its own so that
// what it measures is not mixed with what the parent has loaded. The parent
// starts this file once per measurement, on Node or on Deno, and reads one
// line of JSON from it. The first argument names the runtime it was started
// on, which is the host the session is opened with; nothing here asks.
//
//   <node|deno> build <directory> <events>     a session whose main log has at least <events> events
//   <node|deno> recover <directory> <events>   open that session again; how long until it is ready
//   <node|deno> heap <directory>               the heap of an agent with a new session in <directory>, before its first request

import process from 'node:process';
import { none } from '../packages/agent/core/src/index.ts';
import { BUDGET_NOTES_REQUEST, budgetNotesScript, budgetSessionConfig, scriptedProvider } from '../packages/evals/evals/src/index.ts';
import { denoHost, nodeHost, openNodeSession, silentTelemetry } from '../packages/hosts/host-node/src/index.ts';
import type { NodeSession, RuntimeHost } from '../packages/hosts/host-node/src/index.ts';
import { MAIN_AGENT } from '../packages/agent/runtime/src/index.ts';
import type { ModelProvider } from '../packages/agent/runtime/src/index.ts';

const NO_BROWSER = { kind: 'NoBrowser' } as const;

const offline: typeof fetch = async () => {
  throw new Error('a budget measurement must not reach the network');
};

function open(host: RuntimeHost, directory: string, configText: string, provider: ModelProvider): Promise<NodeSession> {
  return openNodeSession({
    host,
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

async function build(host: RuntimeHost, directory: string, events: number): Promise<object> {
  const script = budgetNotesScript(events);
  const started = Date.now();
  const opened = await open(host, directory, budgetSessionConfig(events, NO_BROWSER), scriptedProvider('anthropic', script).provider);
  try {
    opened.session.send(BUDGET_NOTES_REQUEST, 'Next');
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

async function recover(host: RuntimeHost, directory: string, events: number): Promise<object> {
  // `performance.now()` counts from the start of this process, on both runtimes.
  const started = performance.now();
  const opened = await open(host, directory, budgetSessionConfig(events, NO_BROWSER), scriptedProvider('anthropic', []).provider);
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

async function heap(host: RuntimeHost, directory: string): Promise<object> {
  const collect: unknown = Reflect.get(globalThis, 'gc');
  if (typeof collect !== 'function') throw new Error('the heap measurement needs the collector exposed: node --expose-gc, or deno run --v8-flags=--expose-gc');
  const settle = async (): Promise<number> => {
    // Twice, with a turn of the event loop between: what the first collection frees can free more.
    collect();
    await new Promise((resolve) => setTimeout(resolve, 50));
    collect();
    return process.memoryUsage().heapUsed;
  };
  const loaded = await settle();
  const opened = await open(host, directory, budgetSessionConfig(0, NO_BROWSER), scriptedProvider('anthropic', []).provider);
  try {
    const ready = await settle();
    const version = host.name === 'deno' ? `deno ${String(Reflect.get(process.versions, 'deno'))}` : process.version;
    return { loadedHeapBytes: loaded, readyHeapBytes: ready, runtime: version };
  } finally {
    await opened.workspace.terminate();
  }
}

async function main(): Promise<object> {
  const [runtime, mode, directory, count] = process.argv.slice(2);
  const host = runtime === 'node' ? nodeHost() : runtime === 'deno' ? denoHost() : undefined;
  if (host !== undefined && directory !== undefined) {
    if (mode === 'build' && count !== undefined) return build(host, directory, Number(count));
    if (mode === 'recover' && count !== undefined) return recover(host, directory, Number(count));
    if (mode === 'heap') return heap(host, directory);
  }
  throw new Error('usage: budget-probe.ts <node|deno> build <directory> <events> | <node|deno> recover <directory> <events> | <node|deno> heap <directory>');
}

process.stdout.write(`${JSON.stringify(await main())}\n`);
