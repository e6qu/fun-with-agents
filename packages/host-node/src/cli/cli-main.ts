// The command line (M5 lists the CLI; this is its first form): run one prompt,
// chat, print a session's log, keep and list records about the agent itself
// (18.1), or report what its decision models were asked (27.6). It is one
// client of the session, like any other.
//
// Both runtimes share this module. It is started through `cli.ts` on Node and
// `cli-deno.ts` on Deno, and the entry point passes in the runtime it is.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { client, parseJson } from '@fwa/codec';
import { decisionsReport, describeDecisionFailure, none, renderDecisionsReport, some, utf8Decode } from '@fwa/core';
import type { AgentEvent, DecisionRecord, Option } from '@fwa/core';
import { anthropicProvider } from '@fwa/provider-anthropic';
import { openaiProvider } from '@fwa/provider-openai';
import { MAIN_AGENT } from '@fwa/runtime';
import type { SessionNotice } from '@fwa/runtime';
import { SANDBOX_USAGE } from './sandbox-usage.ts';
import { sandboxNameProblem } from '../sandbox/pure/sandbox-rules.ts';
import { configuredEvaluation } from '../evaluation/evaluators.ts';
import type { HarnessLauncher } from '../evaluation/local.ts';
import { parseSessionConfig } from '../session/assemble-session.ts';
import { openNodeSession, openNodeSessionInSandbox } from '../session/open-session.ts';
import type { NodeSession, NodeSessionOptions } from '../session/open-session.ts';
import type { NamedSandbox } from '../sandbox/sandbox-client.ts';
import { lineTelemetry, silentTelemetry } from '../session/ports.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';

export const USAGE = `usage:
  fwa run  --config <file> --dir <session directory> "<prompt>"
  fwa chat --config <file> --dir <session directory>
  fwa log  --config <file> --dir <session directory>
  fwa record  --config <file> --dir <session directory> '<record as JSON>'
  fwa records --config <file> --dir <session directory>
  fwa decisions --config <file> --dir <session directory>

Each takes --sandbox <name> --sandboxes <directory> (both, or neither) for a
session whose programs run in a named sandbox, shared with the other sessions
allocated to it; without them a session has a sandbox of its own. A session
stays in the sandbox it was made in.

\`record\` keeps a bug or an improvement candidate about the agent itself in the
session, marked as a user's. The JSON is what the client protocol takes:
  {"kind":"Bug","summary":"","expected":"","actual":"","severity":"low|medium|high","component":"","reproduction":""}
  {"kind":"Improvement","summary":"","rationale":"","component":"","evidence":""}
\`records\` prints what the session holds, one JSON line each. A record is data:
the agent is never instructed by one.
\`decisions\` prints what the session's log holds about its decision models
(section 27 of the design): how often each decision point was asked, what was
decided, what it cost, and how shadow answers compare with the judge's.

Every option is required. Secrets are read from the environment variables the
configuration names, by the egress proxy alone.`;

/**
 * Whether this entry point can serve the session over HTTP (21.4). The entry
 * point says so, like the runtime it is: nothing here finds it out.
 */
export type ServeCommand =
  | { readonly kind: 'NoServer' }
  | { readonly kind: 'Serves'; readonly usage: string; readonly serve: (host: RuntimeHost, harness: HarnessLauncher, line: CommandLine) => Promise<number> };

function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${bytes.length} bytes]`;
}

function oneLine(value: string, limit: number): string {
  const flat = value.replaceAll('\n', ' ');
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function describeDecision(record: DecisionRecord): string {
  const what = record.use.kind === 'Hook' ? `hook ${record.use.hook} at ${record.use.point}` : `judged check "${record.use.check}"`;
  const outcome = record.outcome;
  const came =
    outcome.kind === 'Decided'
      ? `${outcome.answer.toLowerCase()} (p(yes) ${outcome.yes.toFixed(3)})`
      : outcome.kind === 'Undecided'
        ? outcome.why.kind === 'BetweenThresholds'
          ? `undecided (p(yes) ${outcome.why.yes.toFixed(3)})`
          : `not asked: the state is ${outcome.why.bytes} bytes, over the limit of ${outcome.why.limit}`
        : `no answer: ${describeDecisionFailure(outcome.failure)}`;
  return `? decision, ${what}, ${record.mode.kind === 'Shadow' ? 'shadow' : 'acting'}: ${came}`;
}

function describe(event: AgentEvent): string | undefined {
  switch (event.kind) {
    case 'decision':
      return describeDecision(event.record);
    case 'tool_call':
      return event.ref.kind === 'System' ? undefined : `→ ${event.invocation.tool}${event.ref.kind === 'Code' ? ' (from code)' : ''}`;
    case 'tool_result':
      return event.ref.kind === 'System' ? undefined : `  ${event.outcome.kind === 'Succeeded' ? 'ok' : 'failed'}: ${oneLine(text(event.outcome.content.bytes), 160)}`;
    case 'policy_denied':
      return `  denied: ${event.denial.kind}`;
    case 'tool_outcome_unknown':
      return '  outcome unknown';
    case 'limit_reached':
      return `! limit reached: ${event.bound} (${event.value} of ${event.limit})`;
    case 'loop_detected':
      return `! loop ${event.stage === 'Warned' ? 'warning' : 'stop'}: ${event.pattern}, ${event.detail}`;
    case 'compaction':
      return `~ context compacted at ${event.contextTokens} tokens`;
    case 'error':
      return `! error: ${event.error.kind}${event.error.kind === 'ModelFailed' && event.error.failure.kind === 'ProviderError' ? ` (${event.error.failure.status} ${event.error.failure.detail})` : ''}`;
    case 'stopped':
      return event.reason.kind === 'Completed' ? undefined : `! stopped: ${event.reason.kind}${'detail' in event.reason ? ` (${event.reason.detail})` : ''}`;
    case 'sandbox_notice':
      return `# sandbox: ${event.text}`;
    default:
      return undefined;
  }
}

/**
 * Opens the session a command works on. In `propose` mode its evaluation
 * evidence comes from the evaluator the configuration names (17.3); `harness`
 * is how this entry point starts the harness of a `Local` one.
 */
export async function openForCommandLine(
  host: RuntimeHost,
  harness: HarnessLauncher,
  configFile: string,
  directory: string,
  sandbox: Option<NamedSandbox>,
  notify: (notice: SessionNotice) => void,
  trace: boolean,
): Promise<NodeSession> {
  const configText = readFileSync(configFile, 'utf8');
  const options: NodeSessionOptions = {
    host,
    directory,
    session: 'main',
    configText,
    environment: process.env,
    fetch: globalThis.fetch,
    providers: [anthropicProvider(), openaiProvider()],
    evaluation: configuredEvaluation(parseSessionConfig(configText), { harness, environment: process.env, now: () => Date.now() }),
    telemetry: trace ? lineTelemetry((line) => process.stderr.write(`${line}\n`)) : silentTelemetry,
    notify,
    diagnostics: (line) => process.stderr.write(line),
  };
  return sandbox.kind === 'Some' ? openNodeSessionInSandbox(options, sandbox.value) : openNodeSession(options);
}

export interface CommandLine {
  readonly command: string;
  readonly config: string;
  readonly directory: string;
  /** The named sandbox the session is in, or none for a sandbox of its own (section 28). */
  readonly sandbox: Option<NamedSandbox>;
  readonly trace: boolean;
  readonly rest: readonly string[];
  /** The options of \`serve\`: what was given of them. */
  readonly listen: Option<string>;
  readonly tokenEnv: Option<string>;
  readonly followQueue: Option<string>;
}

function given(value: string | undefined): Option<string> {
  return value === undefined ? none : some(value);
}

/** This process's command line, or nothing when it is not one of the forms in the usage text. */
export function parseCommandLine(): Option<CommandLine> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      dir: { type: 'string' },
      sandbox: { type: 'string' },
      sandboxes: { type: 'string' },
      trace: { type: 'boolean' },
      listen: { type: 'string' },
      'token-env': { type: 'string' },
      'follow-queue': { type: 'string' },
    },
  });
  const [command, ...rest] = positionals;
  if (command === undefined || values.config === undefined || values.dir === undefined || !['run', 'chat', 'log', 'serve', 'record', 'records', 'decisions'].includes(command)) return none;
  // A sandbox is named by both or by neither: one without the other is a mistake, not a default.
  if ((values.sandbox === undefined) !== (values.sandboxes === undefined)) return none;
  // Checked here, before anything is worked out from it: the Deno launcher grants the sandbox's directory, and
  // a name such as `../x` would name one outside the directory of sandboxes.
  if (values.sandbox !== undefined && sandboxNameProblem(values.sandbox).kind === 'Some') return none;
  return some({
    command,
    config: values.config,
    directory: values.dir,
    sandbox: values.sandbox !== undefined && values.sandboxes !== undefined ? some({ name: values.sandbox, sandboxes: values.sandboxes }) : none,
    trace: values.trace === true,
    rest,
    listen: given(values.listen),
    tokenEnv: given(values['token-env']),
    followQueue: given(values['follow-queue']),
  });
}

async function main(host: RuntimeHost, server: ServeCommand, harness: HarnessLauncher): Promise<number> {
  if (process.argv[2] === 'sandbox') return (await import('./cli-sandbox.ts')).sandboxCommand(host, process.argv.slice(3));
  const usage = `${server.kind === 'Serves' ? `${USAGE}\n\n${server.usage}` : USAGE}\n\n${SANDBOX_USAGE}`;
  const parsed = parseCommandLine();
  if (parsed.kind === 'None') {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const { command, rest } = parsed.value;

  if (command === 'serve') {
    if (server.kind === 'Serves') return server.serve(host, harness, parsed.value);
    process.stderr.write(`the ${host.name} host has no \`serve\` command\n`);
    return 2;
  }

  let stopped: () => void = () => undefined;
  let midLine = false;
  const notify = (notice: SessionNotice): void => {
    if (notice.kind === 'Delta') {
      process.stdout.write(notice.text);
      midLine = !notice.text.endsWith('\n');
      return;
    }
    if (notice.kind === 'Fault') {
      process.stderr.write(`! core fault in ${notice.actor}: ${notice.detail}\n`);
      return;
    }
    if (notice.kind !== 'Event' || notice.actor !== MAIN_AGENT) return;
    const line = describe(notice.event);
    if (line !== undefined) {
      if (midLine) process.stdout.write('\n');
      midLine = false;
      process.stderr.write(`${line}\n`);
    }
    if (notice.event.kind === 'stopped') {
      if (midLine) process.stdout.write('\n');
      midLine = false;
      stopped();
    }
  };

  const opened = await openForCommandLine(host, harness, parsed.value.config, parsed.value.directory, parsed.value.sandbox, notify, parsed.value.trace);
  const finish = async (code: number): Promise<number> => {
    await opened.workspace.terminate();
    return code;
  };
  const turnEnds = (): Promise<void> =>
    new Promise((resolve) => {
      stopped = resolve;
    });

  if (command === 'log') {
    for (const event of opened.session.read(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER)) {
      process.stdout.write(`${event.seq}\t${event.kind}\t${describe(event) ?? ''}\n`);
    }
    return finish(0);
  }

  if (command === 'records') {
    for (const line of opened.session.records()) process.stdout.write(`${line}\n`);
    return finish(0);
  }

  if (command === 'decisions') {
    // 27.6: the report is a pure function of the log, over every agent of the session.
    const events = opened.session.agentIds().flatMap((agent) => opened.session.read(agent, 0, Number.MAX_SAFE_INTEGER));
    process.stdout.write(`${renderDecisionsReport(decisionsReport(events))}\n`);
    return finish(0);
  }

  if (command === 'record') {
    // One argument, the record. Anything else is a quoting mistake, and guessing at it would keep the wrong record.
    const [json, ...extra] = rest;
    if (json === undefined || extra.length > 0) {
      process.stderr.write(`${usage}\n`);
      return finish(2);
    }
    const parsed = parseJson(client.recordRequest, json);
    if (!parsed.ok) {
      process.stderr.write(`the record does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}\n`);
      return finish(2);
    }
    const receipt = opened.session.recordFromUser(parsed.value);
    process.stdout.write(`${client.recordReceipt.encode(receipt)}\n`);
    return finish(0);
  }

  if (command === 'run') {
    const prompt = rest.join(' ');
    if (prompt === '') {
      process.stderr.write(`${usage}\n`);
      return finish(2);
    }
    const done = turnEnds();
    opened.session.send(prompt, 'Next');
    await done;
    const phase = opened.session.stateOf(MAIN_AGENT).phase;
    return finish(phase.kind === 'Stopped' && phase.reason.kind === 'Completed' ? 0 : 1);
  }

  const lines = createInterface({ input: process.stdin, output: process.stderr, prompt: '> ' });
  // Input that is not a terminal can end while a turn is still running. The lines already read
  // are still delivered below, but there is nobody left to prompt, and prompting then throws.
  let inputEnded = false;
  lines.once('close', () => {
    inputEnded = true;
  });
  const prompt = (): void => {
    if (!inputEnded) lines.prompt();
  };
  prompt();
  for await (const line of lines) {
    if (line.trim() === '') {
      prompt();
      continue;
    }
    const done = turnEnds();
    opened.session.send(line, 'Next');
    await done;
    prompt();
  }
  return finish(0);
}

/** Runs the command line on the given runtime and ends the process with its exit code. */
export function runCli(host: RuntimeHost, server: ServeCommand, harness: HarnessLauncher): void {
  main(host, server, harness).then(
    (code) => process.exit(code),
    (cause: unknown) => {
      process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
      process.exit(1);
    },
  );
}
