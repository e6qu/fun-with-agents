// One measurement of `scripts/budgets.ts`, in a process of its own so that
// what it measures is not mixed with what the parent has loaded. The parent
// starts this file once per measurement, on Node or on Deno, and reads one
// line of JSON from it. The first argument names the runtime it was started
// on, which is the host the session is opened with; nothing here asks.
//
//   <node|deno> build <directory> <events>     a session whose main log has at least <events> events
//   <node|deno> recover <directory> <events>   open that session again; how long until it is ready
//   <node|deno> heap <directory>               the heap of an agent with a new session in <directory>, before its first request
//   <node|deno> sandbox-heap <directory> <port> the heap of a named sandbox's process with four sessions joined, read through its inspector at <port>

import { join } from 'node:path';
import process from 'node:process';
import { none } from '../packages/agent/core/src/index.ts';
import { BUDGET_NOTES_REQUEST, budgetNotesScript, budgetSessionConfig, scriptedProvider } from '../packages/evals/evals/src/index.ts';
import { denoHost, nodeHost, openNodeSession, openNodeSessionInSandbox, silentTelemetry } from '../packages/hosts/host-node/src/index.ts';
import { parseSessionConfig } from '../packages/hosts/host-node/src/session/assemble-session.ts';
import { makeSandbox, sandboxSettingsOf, startSandbox } from '../packages/hosts/host-node/src/sandbox/sandbox.ts';
import type { NodeSession, RuntimeHost } from '../packages/hosts/host-node/src/index.ts';
import { MAIN_AGENT } from '../packages/agent/runtime/src/index.ts';
import type { ModelProvider } from '../packages/agent/ports/src/index.ts';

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

/** How many sessions join the sandbox whose process is measured: as many as the shared-sandbox test runs at once. */
const SANDBOX_SESSIONS = 4;

/** One call of the V8 inspector protocol over its WebSocket. */
function inspectorCall(socket: WebSocket, id: number, method: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const answered = (event: MessageEvent): void => {
      const message: unknown = JSON.parse(String(event.data));
      if (typeof message !== 'object' || message === null || Reflect.get(message, 'id') !== id) return;
      socket.removeEventListener('message', answered);
      const error: unknown = Reflect.get(message, 'error');
      if (error !== undefined) reject(new Error(`${method}: ${JSON.stringify(error)}`));
      else resolve(Reflect.get(message, 'result'));
    };
    socket.addEventListener('message', answered);
    socket.send(JSON.stringify({ id, method }));
  });
}

/** The V8 heap in use of the process whose inspector listens at `port`, after forced collections. */
async function inspectedHeap(port: number): Promise<number> {
  const targets: unknown = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const first: unknown = Array.isArray(targets) ? targets[0] : undefined;
  const url: unknown = typeof first === 'object' && first !== null ? Reflect.get(first, 'webSocketDebuggerUrl') : undefined;
  if (typeof url !== 'string') throw new Error(`the inspector at port ${port} lists no target`);
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error(`the inspector at ${url} could not be reached`)), { once: true });
  });
  try {
    // Twice, with a pause between, as the agent's heap is settled: what the first collection frees can free more.
    await inspectorCall(socket, 1, 'HeapProfiler.collectGarbage');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await inspectorCall(socket, 2, 'HeapProfiler.collectGarbage');
    const usage: unknown = await inspectorCall(socket, 3, 'Runtime.getHeapUsage');
    const used: unknown = typeof usage === 'object' && usage !== null ? Reflect.get(usage, 'usedSize') : undefined;
    if (typeof used !== 'number') throw new Error('Runtime.getHeapUsage gave no usedSize');
    return used;
  } finally {
    socket.close();
  }
}

/**
 * The heap of a named sandbox's process (section 28) with `SANDBOX_SESSIONS`
 * sessions joined and nothing asked of them yet. The process is started as
 * `fwa sandbox start` starts it, with one change: its runtime's inspector
 * listens on `port`, which is how its heap is read from outside.
 */
async function sandboxHeap(host: RuntimeHost, directory: string, port: number): Promise<object> {
  const inspect = `--inspect=127.0.0.1:${port}`;
  const inspected: RuntimeHost = {
    ...host,
    sandboxProcess: (sandboxes, name, signals) => {
      const program = host.sandboxProcess(sandboxes, name, signals);
      // Deno takes the flag after its subcommand, Node before the script.
      const args = host.name === 'deno' ? [program.args[0] ?? 'run', inspect, ...program.args.slice(1)] : [inspect, ...program.args];
      return { ...program, args };
    },
  };
  const configText = budgetSessionConfig(0, NO_BROWSER);
  const parsed = parseSessionConfig(configText);
  const sandbox = { sandboxes: join(directory, 'sandboxes'), name: 'budget' };
  makeSandbox(sandbox, sandboxSettingsOf(parsed), parsed.sandboxIdleStopMs, parsed.observability);
  const child = await startSandbox(inspected, sandbox, 'Attached');
  const sessions: NodeSession[] = [];
  try {
    const alone = await inspectedHeap(port);
    for (let index = 0; index < SANDBOX_SESSIONS; index++) {
      sessions.push(
        await openNodeSessionInSandbox(
          {
            host,
            directory: join(directory, `session-${index}`),
            session: 'budget',
            configText,
            environment: {},
            fetch: offline,
            providers: [scriptedProvider('anthropic', []).provider],
            telemetry: silentTelemetry,
            notify: () => undefined,
            evaluation: none,
          },
          sandbox,
        ),
      );
    }
    const joined = await inspectedHeap(port);
    const version = host.name === 'deno' ? `deno ${String(Reflect.get(process.versions, 'deno'))}` : process.version;
    return { aloneHeapBytes: alone, joinedHeapBytes: joined, sessions: SANDBOX_SESSIONS, runtime: version };
  } finally {
    for (const opened of sessions) await opened.workspace.terminate();
    child.kill('SIGKILL');
  }
}

async function main(): Promise<object> {
  const [runtime, mode, directory, count] = process.argv.slice(2);
  const host = runtime === 'node' ? nodeHost() : runtime === 'deno' ? denoHost() : undefined;
  if (host !== undefined && directory !== undefined) {
    if (mode === 'build' && count !== undefined) return build(host, directory, Number(count));
    if (mode === 'recover' && count !== undefined) return recover(host, directory, Number(count));
    if (mode === 'heap') return heap(host, directory);
    if (mode === 'sandbox-heap' && count !== undefined) return sandboxHeap(host, directory, Number(count));
  }
  throw new Error(
    'usage: budget-probe.ts <node|deno> build <directory> <events> | <node|deno> recover <directory> <events> | <node|deno> heap <directory> | <node|deno> sandbox-heap <directory> <inspector port>',
  );
}

process.stdout.write(`${JSON.stringify(await main())}\n`);
