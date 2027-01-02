// The command line (M5): run one prompt, chat, print a session's log, keep and list records about the agent itself
// (18.1), or report what its decision models were asked (27.6). It is one
// client of the session, like any other.
//
// Both runtimes share this module. It is started through `cli.ts` on Node and
// `cli-deno.ts` on Deno, and the entry point passes in the runtime it is.

import { fstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { client, parseJson } from '@fwa/codec';
import { canResumeAfter, decisionsReport, describeDecisionFailure, describeDenial, err, isLocalSource, none, ok, promptPending, renderDecisionsReport, some, userLine, utf8Decode } from '@fwa/core';
import type { AgentEvent, DecisionRecord, ModelRef, Option, Priority, Result, StopReason, WorkspaceMove } from '@fwa/core';
import { messageProviders } from '@fwa/provider-anthropic';
import { localProviders, openaiProviders } from '@fwa/provider-openai';
import { MAIN_AGENT, chooseModel, expandUserCommand, modelChoiceName, policySummary } from '@fwa/runtime';
import type { SessionNotice } from '@fwa/runtime';
import { DECISIONS_USAGE, parseDecisionsCommand, renderDecisions } from './decisions-command.ts';
import { exitWith } from './exit.ts';
import { noticeTurnEnd } from './turn-end.ts';
import { INTERRUPTED, NONCONFORMING_ANSWER, POLICY_USAGE, SANDBOX_USAGE, USAGE, WORKSPACE_USAGE, parsedArguments } from './usage.ts';
import { answerProblem, exitCodeOf, promptWithSchema, readAnswerSchema, readGoal } from './run-outcome.ts';
import type { AnswerSchema } from './run-outcome.ts';
import { sandboxNameProblem } from '../sandbox/pure/sandbox-rules.ts';
import { configuredEvaluation } from '../evaluation/evaluators.ts';
import type { HarnessLauncher } from '../evaluation/local.ts';
import { parseNodeSessionConfig } from '../session/node-config.ts';
import { readSessionStore } from '../session/read-session.ts';
import { openNodeSession, openNodeSessionInSandbox } from '../session/open-session.ts';
import type { NodeSession, NodeSessionOptions } from '../session/open-session.ts';
import type { NamedSandbox } from '../sandbox/sandbox-client.ts';
import { stderrTelemetry } from '../observability/process-signals.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import type { ProjectCommand } from './cli-project.ts';
import { costLine, sessionSpend } from './cost-line.ts';
import { noticeFrame } from '../interop/notice-frame.ts';

/**
 * Whether this entry point can serve the session over HTTP (21.4). The entry
 * point says so, like the runtime it is: nothing here finds it out.
 */
export type ServeCommand =
  | { readonly kind: 'NoServer' }
  | { readonly kind: 'Serves'; readonly usage: string; readonly serve: (host: RuntimeHost, harness: HarnessLauncher, line: ServeLine) => Promise<number> };

function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${bytes.length} bytes]`;
}

function oneLine(value: string, limit: number): string {
  const flat = value.replaceAll('\n', ' ');
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function describeDecision(record: DecisionRecord): string {
  const use = record.use;
  const what = use.kind === 'Hook' ? `hook ${use.hook}${use.probe.kind === 'Some' ? `, question "${use.probe.value}",` : ''} at ${use.point}${record.budget === 'Spent' ? ' (budget spent: shadow)' : ''}` : `judged check "${use.check}"`;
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

export function describeStop(reason: StopReason): string {
  switch (reason.kind) {
    case 'LimitReached':
      return `LimitReached (${reason.bound})`;
    case 'Cancelled':
      return `Cancelled (by ${reason.by})`;
    case 'LoopDetected':
      return `LoopDetected (${reason.pattern})`;
    case 'HookFailed':
      return `HookFailed (${reason.hook})`;
    case 'Blocked':
    case 'Failed':
    case 'CoreFault':
    case 'RecoveryFailed':
      return `${reason.kind} (${reason.detail})`;
    case 'Completed':
    case 'UserStopped':
      return reason.kind;
  }
}

function describeMove(move: WorkspaceMove): string {
  switch (move.kind) {
    case 'Imported':
      return `imported ${move.files} files from ${move.source}`;
    case 'RewindAbandoned':
      return `could not rewind to turn ${move.turn}: ${move.detail}`;
    case 'ImportAbandoned':
      return `the import of ${move.source} was dropped: ${move.detail}`;
    case 'Rewound':
      return `rewound to the start of turn ${move.turn}`;
  }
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
      // Y2: with no one asked, a denial is all the user hears of a grant that is missing; it names the rule or grant.
      return `  ${describeDenial(event.denial)}`;
    case 'egress_request':
      return event.record.disposition.kind === 'Denied' ? `  ${describeDenial({ kind: 'Egress', denial: event.record.disposition.denial })}` : undefined;
    case 'tool_outcome_unknown':
      return '  outcome unknown';
    case 'limit_reached':
      return `! limit reached: ${event.bound} (${event.value} of ${event.limit})`;
    case 'loop_detected':
      return `! loop ${event.stage === 'Warned' ? 'warning' : 'stop'}: ${event.pattern}, ${event.detail}`;
    case 'compaction':
      return `~ context compacted at ${event.contextTokens} tokens`;
    case 'error':
      if (event.error.kind === 'ModelFailed' && event.error.failure.kind === 'ResponseUnparseable') {
        const { path, expected } = event.error.failure;
        return `! error: ModelFailed (${path} expected ${expected})`;
      }
      return `! error: ${event.error.kind}${
        event.error.kind === 'ModelFailed' && event.error.failure.kind === 'ProviderError'
          ? ` (${event.error.failure.status} ${event.error.failure.detail})`
          : event.error.kind === 'UnexpectedMessage'
            ? ` (${event.error.detail})`
            : ''
      }`;
    case 'stopped':
      return event.reason.kind === 'Completed' ? undefined : `! stopped: ${describeStop(event.reason)}`;
    case 'sandbox_notice':
      return `# sandbox: ${event.text}`;
    case 'workspace_moved':
      return `# workspace: ${describeMove(event.move)}`;
    case 'skill_loaded':
      return `# skill ${event.skill}${event.tools.kind === 'Only' ? `, allowed tools until the turn ends: ${event.tools.tools.join(', ') || 'none'}` : ''}`;
    case 'goal_set':
      return `# goal: the turn ends when ${event.goal.acceptance.length === 1 ? 'its acceptance check passes' : `its ${event.goal.acceptance.length} acceptance checks pass`} (${event.goal.acceptance.map((check) => check.name).join(', ')})`;
    case 'goal_unmet':
      return `! goal not met yet, the agent goes on: ${event.failed.join('; ')}`;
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
  local = false,
  environment?: string,
): Promise<NodeSession> {
  if (local && host.name !== 'node') throw new Error('--local needs the Node host');
  const configText = local ? await (await import('./cli-local.ts')).localSessionConfig(directory) : readFileSync(configFile, 'utf8');
  const config = parseNodeSessionConfig(configText);
  const models = [...config.roles.map((role) => role.model), config.reviewer];
  const loopback = host.name === 'node' && models.some((model) => isLocalSource(model.provider))
    ? { localModels: (await import('../session/local-models.ts')).localModelTransport(models) }
    : {};
  if (environment !== undefined && host.name !== 'node' && environment !== 'sandbox' && environment !== 'wasm') throw new Error('Docker and environment files need the Node host');
  const options: NodeSessionOptions = {
    ...loopback,
    ...(environment === undefined ? {} : { executionEnvironment: environment === 'wasm' || environment === 'sandbox'
      ? { kind: 'Wasm' } as const : (await import('./cli-environment.ts')).environmentOption(environment) }),
    host,
    directory,
    session: 'main',
    configText,
    environment: process.env,
    fetch: globalThis.fetch,
    providers: [...messageProviders(), ...openaiProviders(), ...(host.name === 'node' ? localProviders() : [])],
    evaluation: configuredEvaluation(config, { harness, environment: process.env, now: () => Date.now() }),
    telemetry: stderrTelemetry((text) => process.stderr.write(text), trace),
    notify,
  };
  return sandbox.kind === 'Some' ? openNodeSessionInSandbox(options, sandbox.value) : openNodeSession(options);
}

type SessionCommand = 'run' | 'chat' | 'log' | 'record' | 'records' | 'decisions';

interface LineBase {
  readonly environment?: string;
  readonly local?: boolean;
  readonly config: string;
  /** The session's directory: `--dir`, or with `--session <name>`, the directory of that name in it. */
  readonly directory: string;
  /** The named sandbox the session is in, or none for a sandbox of its own (section 28). */
  readonly sandbox: Option<NamedSandbox>;
  readonly trace: boolean;
  /** Image files given with `run`'s prompt or `chat`'s first message (PJ3), as named. */
  readonly images: readonly string[];
}

/** What `serve` is told on top of what every command is told, checked. */
export interface ServeOptions {
  /** As given: `<host>:<port>`. */
  readonly listen: string;
  /** The host to listen on, without the brackets an IPv6 address is given in. */
  readonly host: string;
  readonly port: number;
  /** The environment variable that holds the token every client must present. */
  readonly tokenEnv: string;
  readonly followQueue: number;
  /**
   * With `--sessions`, the server keeps the sessions of the directory `--dir`, and the workspaces of
   * `--sandboxes` when that is given (design 32.6); without it, the one session the command names.
   */
  readonly home: Option<{ readonly sandboxes: Option<string> }>;
}

export type ServeLine = LineBase & { readonly command: 'serve'; readonly serve: ServeOptions };

type ProjectWord = 'import' | 'diff' | 'export' | 'turns' | 'rewind';

/** `import`, `diff`, `export`, `turns` and `rewind` (30.1, 30.4): what each was asked, in `project`. */
export type ProjectLine = LineBase & { readonly command: ProjectWord; readonly project: ProjectCommand };

/** The files `run` may be given (30.4, 30.5); every other command is given neither. */
export interface RunFiles {
  readonly goal: Option<string>;
  readonly jsonSchema: Option<string>;
}

/** What `run` writes to standard output while it runs: the agent's text, or with `--events jsonl` every event as a frame of the client protocol. */
export type RunOutput = 'Prose' | 'JsonLines';

/**
 * A command line in one of the forms of the usage text. `rest` is what follows the options: `run`'s prompt, `record`'s
 * record. `run` given no prompt reads it from standard input.
 */
export type CommandLine =
  | ServeLine
  | ProjectLine
  | (LineBase & { readonly command: SessionCommand; readonly rest: readonly string[]; readonly files: RunFiles; readonly output: RunOutput });

/** A session's name under `--session`: one path segment, so that it names a directory inside `--dir` and nothing outside it. */
const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Why `name` cannot name a session, or none when it can. */
export function sessionNameProblem(name: string): Option<string> {
  return SESSION_NAME.test(name) ? none : some(`"${name}" is not a session name: it is 1 to 64 letters, digits, "-" and "_", and starts with a letter or digit`);
}

/** The files a command line names for the session process to read, besides the configuration: the Deno launcher grants these. */
export function inputFilesOf(line: CommandLine): readonly string[] {
  // A project command's host paths are granted by the launcher from what it was asked (30.1).
  if (line.command === 'serve' || 'project' in line) return [];
  return [...[line.files.goal, line.files.jsonSchema].flatMap((file) => (file.kind === 'Some' ? [file.value] : [])), ...line.images];
}

/** What this process's command line asks for: one of the commands, the usage, or nothing it takes, and why. */
export type CommandLineParse = { readonly kind: 'Help' } | { readonly kind: 'Wrong'; readonly reason: string } | { readonly kind: 'Line'; readonly line: CommandLine };

const SESSION_COMMANDS: readonly SessionCommand[] = ['run', 'chat', 'log', 'record', 'records', 'decisions'];

function sessionCommand(word: string): Option<SessionCommand> {
  const found = SESSION_COMMANDS.find((command) => command === word);
  return found === undefined ? none : some(found);
}

const COUNT = /^[1-9][0-9]{0,8}$/;

const PROJECT_WORDS: readonly ProjectWord[] = ['import', 'diff', 'export', 'turns', 'rewind'];

function projectWord(word: string): Option<ProjectWord> {
  const found = PROJECT_WORDS.find((command) => command === word);
  return found === undefined ? none : some(found);
}

/** The arguments and options of `import`, `diff`, `export`, `turns` and `rewind`, checked. */
function projectCommandOf(
  word: ProjectWord,
  rest: readonly string[],
  options: { readonly stat: boolean; readonly patch: string | undefined; readonly to: string | undefined; readonly 'pi-session': string | undefined },
  directory: string,
): Result<ProjectCommand, string> {
  const given = (['stat', 'patch', 'to', 'pi-session'] as const).filter((option) => (option === 'stat' ? options.stat : options[option] !== undefined));
  const allowed = word === 'diff' ? ['stat'] : word === 'export' ? ['patch', 'to', 'pi-session'] : [];
  const stray = given.filter((option) => !allowed.includes(option));
  if (stray.length > 0) return err(`--${stray.join(', --')} ${stray.length === 1 ? 'is not an option' : 'are not options'} of \`${word}\``);
  const turn = (value: string | undefined): Result<number, string> =>
    value !== undefined && COUNT.test(value) ? ok(Number(value)) : err(`\`${word}\` takes a turn's number, a whole number of at least 1, as \`fwa turns\` lists them`);
  switch (word) {
    case 'import': {
      const [from, ...more] = rest;
      if (!from || more.length > 0) return err('`import` takes one argument, the directory to import');
      return ok({ kind: 'Import', from });
    }
    case 'diff':
      if (rest.length > 0) return err(`\`diff\` takes no arguments; it was given "${rest.join(' ')}"`);
      return ok({ kind: 'Diff', stat: options.stat });
    case 'export':
      if (rest.length > 0) return err(`\`export\` takes no arguments; it was given "${rest.join(' ')}"`);
      if (given.length !== 1) return err('`export` takes one of --patch <file>, --to <directory> and --pi-session <file>');
      if (options.patch !== undefined) return ok({ kind: 'ExportPatch', file: options.patch });
      if (options.to !== undefined) return ok({ kind: 'ExportTo', directory: options.to });
      if (options['pi-session'] !== undefined) return ok({ kind: 'ExportPiSession', file: options['pi-session'], session: directory });
      return err('`export` takes one of --patch <file>, --to <directory> and --pi-session <file>');
    case 'turns': {
      if (rest.length > 1) return err(`\`turns\` takes at most one argument, a turn's number; it was given "${rest.join(' ')}"`);
      if (rest[0] === undefined) return ok({ kind: 'Turns', turn: none });
      const number = turn(rest[0]);
      return number.ok ? ok({ kind: 'Turns', turn: some(number.value) }) : number;
    }
    case 'rewind': {
      if (rest.length !== 1) return err('`rewind` takes one argument, the turn to go back to');
      const number = turn(rest[0]);
      return number.ok ? ok({ kind: 'Rewind', turn: number.value }) : number;
    }
  }
}

function wrong(reason: string): CommandLineParse {
  return { kind: 'Wrong', reason };
}

/** The command line after the runtime and the script (`process.argv.slice(2)`), parsed. */
export function parseCommandLine(args: readonly string[]): CommandLineParse {
  const parsed = parsedArguments(() =>
    parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        config: { type: 'string' },
        environment: { type: 'string' },
        workspace: { type: 'string' },
        workspaces: { type: 'string' },
        local: { type: 'boolean' },
        dir: { type: 'string' },
        session: { type: 'string' },
        sandbox: { type: 'string' },
        sandboxes: { type: 'string' },
        sessions: { type: 'boolean' },
        trace: { type: 'boolean' },
        events: { type: 'string' },
        'pi-session': { type: 'string' },
        image: { type: 'string', multiple: true },
        listen: { type: 'string' },
        'token-env': { type: 'string' },
        'follow-queue': { type: 'string' },
        stat: { type: 'boolean' },
        patch: { type: 'string' },
        to: { type: 'string' },
        goal: { type: 'string' },
        'json-schema': { type: 'string' },
      },
    }),
  );
  if (!parsed.ok) return wrong(parsed.error);
  const { values, positionals } = parsed.value;
  const [word, ...rest] = positionals;
  if (values.help === true || word === 'help') return { kind: 'Help' };
  if (word === undefined) return wrong('no command was given');
  const project = projectWord(word);
  const known = word === 'serve' ? some<'serve' | SessionCommand | ProjectWord>('serve') : project.kind === 'Some' ? project : sessionCommand(word);
  if (known.kind === 'None') return wrong(`there is no command "${word}"`);
  const command = known.value;
  if (values.local && (values.config !== undefined || (command !== 'run' && command !== 'chat'))) return wrong('--local is for run or chat without --config');
  if (values.config === undefined && !values.local) return wrong(`\`${command}\` needs --config <file>`);
  if (values.dir === undefined) return wrong(`\`${command}\` needs --dir <session directory>`);
  // Checked before it is joined to the directory: a name such as `../x` would name a session outside it.
  if (values.session !== undefined) {
    const problem = sessionNameProblem(values.session);
    if (problem.kind === 'Some') return wrong(`--session: ${problem.value}`);
  }
  const workspace = values.workspace !== undefined || values.workspaces !== undefined;
  if (workspace && (values.sandbox !== undefined || values.sandboxes !== undefined)) return wrong('choose either workspace or sandbox options');
  const name = values.workspace ?? values.sandbox;
  const sandboxes = values.workspaces ?? values.sandboxes;
  // A server of many sessions picks none of them, and finds its workspaces in --sandboxes; it names no one sandbox.
  const home = values.sessions === true;
  if (home) {
    if (command !== 'serve') return wrong('--sessions is an option of `serve` only');
    if (values.session !== undefined) return wrong('--sessions serves every session in --dir: it takes no --session');
    if (name !== undefined) return wrong('--sessions serves every workspace in --sandboxes: it takes no --sandbox');
  }
  // A sandbox is named by both or by neither: one without the other is a mistake, not a default.
  if (!home && (name === undefined) !== (sandboxes === undefined)) return wrong(workspace ? 'give both --workspace <name> and --workspaces <directory>' : '--sandbox <name> and --sandboxes <directory> go together: give both, or neither');
  // Checked here, before anything is worked out from it: the Deno launcher grants the sandbox's directory, and
  // a name such as `../x` would name one outside the directory of sandboxes.
  if (name !== undefined) {
    const problem = sandboxNameProblem(name);
    if (problem.kind === 'Some') return wrong(problem.value);
  }
  const base: LineBase = {
    ...(values.environment === undefined ? {} : { environment: values.environment }),
    config: values.config ?? '',
    ...(values.local ? { local: true } : {}),
    directory: values.session === undefined ? values.dir : join(values.dir, values.session),
    sandbox: !home && name !== undefined && sandboxes !== undefined ? some({ name, sandboxes, ...(workspace ? { autoStart: true } : {}) }) : none,
    trace: values.trace === true,
    images: values.image ?? [],
  };
  if (base.images.length > 0 && command !== 'run' && command !== 'chat') return wrong('--image is an option of `run` and `chat` only');
  if (base.images.length > 0 && values.goal !== undefined) return wrong('--image cannot go with --goal: a goal carries no images');

  if (command === 'serve') {
    if (rest.length > 0) return wrong(`\`serve\` takes no arguments; it was given "${rest.join(' ')}"`);
    // An option of another command is a mistake, not something to leave unread.
    const others = (['goal', 'json-schema', 'events', 'stat', 'patch', 'to', 'pi-session'] as const).filter((option) => (option === 'stat' ? values.stat === true : values[option] !== undefined));
    if (others.length > 0) return wrong(`--${others.join(', --')} ${others.length === 1 ? 'is not an option' : 'are not options'} of \`serve\``);
    const listen = values.listen;
    const address = listen === undefined ? null : /^(.+):([0-9]{1,5})$/.exec(listen);
    if (listen === undefined || address === null) return wrong('`serve` needs --listen <host>:<port>');
    const port = Number(address[2]);
    if (port > 65_535) return wrong(`--listen: ${port} is not a port`);
    const tokenEnv = values['token-env'];
    if (tokenEnv === undefined) return wrong('`serve` needs --token-env <variable>');
    const followQueue = values['follow-queue'];
    if (followQueue === undefined || !COUNT.test(followQueue)) return wrong('`serve` needs --follow-queue <frames>, a whole number of at least 1');
    return {
      kind: 'Line',
      line: {
        ...base,
        command,
        serve: {
          listen,
          host: (address[1] ?? '').replace(/^\[(.*)\]$/, '$1'),
          port,
          tokenEnv,
          followQueue: Number(followQueue),
          home: home ? some({ sandboxes: sandboxes === undefined ? none : some(sandboxes) }) : none,
        },
      },
    };
  }

  const serving = (['listen', 'token-env', 'follow-queue'] as const).filter((option) => values[option] !== undefined);
  if (serving.length > 0) return wrong(`--${serving.join(', --')} ${serving.length === 1 ? 'is an option' : 'are options'} of \`serve\` only`);
  const running = (['goal', 'json-schema'] as const).filter((option) => values[option] !== undefined);
  if (command !== 'run' && running.length > 0) return wrong(`--${running.join(', --')} ${running.length === 1 ? 'is an option' : 'are options'} of \`run\` only`);
  if (values.events !== undefined) {
    if (command !== 'run') return wrong('--events is an option of `run` only');
    if (values.events !== 'jsonl') return wrong(`--events takes "jsonl"; it was given "${values.events}"`);
    // The answer alone on standard output, and every event on it, cannot both be.
    if (values['json-schema'] !== undefined) return wrong('--events cannot go with --json-schema: each wants standard output for itself');
  }
  if (command === 'import' || command === 'diff' || command === 'export' || command === 'turns' || command === 'rewind') {
    const asked = projectCommandOf(command, rest, { stat: values.stat === true, patch: values.patch, to: values.to, 'pi-session': values['pi-session'] }, base.directory);
    return asked.ok ? { kind: 'Line', line: { ...base, command, project: asked.value } } : wrong(asked.error);
  }
  const exporting = (['stat', 'patch', 'to', 'pi-session'] as const).filter((option) => values[option] !== undefined);
  if (exporting.length > 0) return wrong(`--${exporting.join(', --')} ${exporting.length === 1 ? 'is an option' : 'are options'} of \`diff\` and \`export\` only`);
  const files: RunFiles = { goal: values.goal === undefined ? none : some(values.goal), jsonSchema: values['json-schema'] === undefined ? none : some(values['json-schema']) };
  switch (command) {
    case 'run':
      // With no prompt after the options, `run` reads it from standard input (`runPrompt`).
      break;
    case 'record':
      // One argument, the record. Anything else is a quoting mistake, and guessing at it would keep the wrong record.
      if (rest.length !== 1) return wrong(`\`record\` takes the record as one argument (quote the JSON); it was given ${rest.length}`);
      break;
    case 'chat':
    case 'log':
    case 'records':
    case 'decisions':
      if (rest.length > 0) return wrong(`\`${command}\` takes no arguments; it was given "${rest.join(' ')}"`);
      break;
  }
  return { kind: 'Line', line: { ...base, command, rest, files, output: values.events === undefined ? 'Prose' : 'JsonLines' } };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * `run`'s prompt: what follows the options, or else all of standard input, which is not a terminal. Given both, it is
 * refused: which one was meant would be a guess. With a prompt, standard input is given when a shell gave it: a file
 * that is not empty, or a pipe that sends something before it ends (`… | fwa run`). A pipe is read to its end to know,
 * so one whose writer stays open is closed with `< /dev/null`. A terminal, `/dev/null` or the socket a program that
 * starts this one leaves open is not read.
 */
async function runPrompt(rest: readonly string[]): Promise<Result<string, string>> {
  const given = rest.join(' ');
  if (given.trim() !== '') {
    const stdin = fstatSync(0);
    const both = (stdin.isFile() && stdin.size > 0) || (stdin.isFIFO() && (await readStdin()) !== '');
    return both ? err('`run` was given a prompt and standard input as well; give one of them') : ok(given);
  }
  if (process.stdin.isTTY === true) return err('`run` needs the prompt, after the options or on standard input');
  const read = await readStdin();
  return read.trim() === '' ? err('`run` needs the prompt, after the options or on standard input; standard input had none') : ok(read);
}

/** How a turn this command line waits for ended. */
type TurnEnd =
  /** The main agent stopped: the turn is over, for whatever reason its stop says. */
  | 'Stopped'
  /** The session has ended, cannot be resumed, and refused the message. */
  | 'Refused'
  /** The message was not sent: an image it carried was refused, and the reason has been said. */
  | 'NotSent'
  /** The session refused the goal, and said why (30.4): no turn started. */
  | 'GoalRefused';

/**
 * Two interrupts this close together are one press of Ctrl-C. Under the Deno
 * launcher the terminal's signal reaches this process twice: from the
 * terminal, and passed on by the launcher, which is in the same process group.
 */
const SAME_PRESS_MS = 500;

/** Prints what the session holds without opening it: no recovery, no realm, no sandbox (see `read-session.ts`). */
function printStored(command: 'log' | 'records' | 'decisions', directory: string): number {
  const reading = readSessionStore(directory);
  if (command === 'log') {
    for (const event of reading.events(MAIN_AGENT)) process.stdout.write(`${event.seq}\t${event.kind}\t${describe(event) ?? ''}\n`);
  } else if (command === 'records') {
    for (const line of reading.records()) process.stdout.write(`${line}\n`);
  } else {
    // 27.6: the report is a pure function of the log, over every agent of the session.
    const events = reading.agents().flatMap((agent) => reading.events(agent));
    process.stdout.write(`${renderDecisionsReport(decisionsReport(events))}\n`);
  }
  return 0;
}

/** The commands that run on the Node host only, and why (30.6). */
const NODE_ONLY: Readonly<Record<string, string>> = {
  rpc: 'like `mcp serve`, the interfaces for other programs start from the Node entry point, and the Deno launcher works out no permissions for them',
  acp: 'like `mcp serve`, the interfaces for other programs start from the Node entry point, and the Deno launcher works out no permissions for them; ACP sessions are made by name in a directory of sessions, which the launcher would have to grant whole',
  sessions: 'it reads and copies several session directories, and the Deno launcher grants one',
};

/**
 * A line `chat` reads that is the command line's own, not a message (30.6): it is looked for before a prompt template,
 * so a template cannot have one of these names.
 */
type ChatCommand =
  | { readonly kind: 'Models' }
  | { readonly kind: 'ChangeModel'; readonly name: string }
  | { readonly kind: 'Usage' }
  | { readonly kind: 'Decisions'; readonly argument: string }
  | { readonly kind: 'Stop' }
  | { readonly kind: 'Send'; readonly text: string; readonly priority: 'Interrupt' | 'Later' };

function chatCommand(said: string): Option<ChatCommand> {
  const match = /^\/(model|usage|decisions|stop|interrupt|later)(?:\s+(.*))?$/s.exec(said.trim());
  if (match === null) return none;
  const argument = (match[2] ?? '').trim();
  switch (match[1]) {
    case 'model':
      return some(argument === '' ? { kind: 'Models' } : { kind: 'ChangeModel', name: argument });
    case 'usage':
      return some({ kind: 'Usage' });
    case 'decisions':
      return some({ kind: 'Decisions', argument });
    case 'stop':
      return some({ kind: 'Stop' });
    case 'interrupt':
      return some({ kind: 'Send', text: argument, priority: 'Interrupt' });
    default:
      return some({ kind: 'Send', text: argument, priority: 'Later' });
  }
}

async function main(host: RuntimeHost, server: ServeCommand, harness: HarnessLauncher, staging?: string): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === 'environment' && host.name === 'node') return (await import('./cli-environment.ts')).environmentCommand(args.slice(1));
  if (args[0] === 'workspace') return (await import('./cli-sandbox.ts')).sandboxCommand(host, args.slice(1), true);
  if (args[0] === 'sandbox') return (await import('./cli-sandbox.ts')).sandboxCommand(host, args.slice(1));
  if (args[0] === 'logs' || args[0] === 'traces' || args[0] === 'metrics') return (await import('./cli-signals.ts')).signalsCommand(args[0], args.slice(1));
  if (args[0] === 'policy') return (await import('./cli-policy.ts')).policyCommand(args.slice(1));
  // On Node, `cli.ts` takes these before this function is reached; any other entry point does not have them.
  const nodeOnly = args[0] === undefined ? undefined : NODE_ONLY[args[0]];
  if (nodeOnly !== undefined) {
    process.stderr.write(`fwa: \`${args[0] ?? ''}\` runs on the Node host only: ${nodeOnly}\n`);
    return 2;
  }
  const usage = `${server.kind === 'Serves' ? `${USAGE}\n\n${server.usage}` : USAGE}\n\n${POLICY_USAGE}\n\n${WORKSPACE_USAGE}\n\n${SANDBOX_USAGE}`;
  const parsed = parseCommandLine(args);
  if (parsed.kind === 'Help') {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  if (parsed.kind === 'Wrong') {
    process.stderr.write(`fwa: ${parsed.reason}\n\n${usage}\n`);
    return 2;
  }
  const line = parsed.line;

  if (line.command === 'serve') {
    if (server.kind === 'Serves') return server.serve(host, harness, line);
    process.stderr.write(`the ${host.name} host has no \`serve\` command\n`);
    return 2;
  }
  if (line.command === 'log' || line.command === 'records' || line.command === 'decisions') return printStored(line.command, line.directory);

  // `run`'s prompt and files are read before anything is opened: a goal or a schema that does not parse is a usage
  // error, and so is a prompt given twice. A project command (30.1, 30.4) takes none of them.
  const runFiles: RunFiles = 'project' in line ? { goal: none, jsonSchema: none } : line.files;
  const given = 'project' in line || line.command !== 'run' ? ok('') : await runPrompt(line.rest);
  if (!given.ok) {
    process.stderr.write(`fwa: ${given.error}\n`);
    return 2;
  }
  const request = given.value;
  const goal = runFiles.goal.kind === 'Some' ? readGoal(runFiles.goal.value, request) : undefined;
  const schema = runFiles.jsonSchema.kind === 'Some' ? readAnswerSchema(runFiles.jsonSchema.value) : undefined;
  for (const read of [goal, schema]) {
    if (read !== undefined && !read.ok) {
      process.stderr.write(`fwa: ${read.error}\n`);
      return 2;
    }
  }
  const answerSchema: Option<AnswerSchema> = schema?.ok === true ? some(schema.value) : none;
  const output: RunOutput = 'project' in line ? 'Prose' : line.output;
  // With a schema, standard output carries the answer alone: what the agent says on the way goes to standard error.
  const talk = answerSchema.kind === 'Some' ? process.stderr : process.stdout;

  let turnEnded: (how: TurnEnd) => void = () => undefined;
  /** Messages `chat` queued for after the running turn (`/later`): each starts a turn of its own when that one stops. */
  let queuedTurns = 0;
  let afterQueuedTurn: () => void = () => undefined;
  let midLine = false;
  const endLine = (): void => {
    if (midLine) talk.write('\n');
    midLine = false;
  };
  const notify = (notice: SessionNotice): void => {
    // With `--events jsonl`, standard output is the frames, each as a client following the conversation receives it (21.4).
    if (output === 'JsonLines') process.stdout.write(`${client.frame.encode(noticeFrame(notice))}\n`);
    if (notice.kind === 'Delta') {
      if (output === 'JsonLines') return;
      talk.write(notice.text);
      midLine = !notice.text.endsWith('\n');
      return;
    }
    // A fault is logged as an error, which standard error shows (31).
    if (notice.kind === 'Fault') return;
    if (notice.kind !== 'Event' || notice.actor !== MAIN_AGENT) return;
    const said = describe(notice.event);
    if (said !== undefined) {
      endLine();
      process.stderr.write(`${said}\n`);
    }
    if (notice.event.kind === 'stopped') {
      endLine();
      if (!canResumeAfter(notice.event.reason)) queuedTurns = 0;
      if (queuedTurns > 0) {
        // The turn a queued message starts is under way: the one waited for has not ended yet.
        queuedTurns -= 1;
        afterQueuedTurn();
      } else {
        turnEnded('Stopped');
      }
    }
    // An agent that has stopped and cannot be resumed answers a message with this error alone: no turn starts,
    // so no stop follows, and waiting for one would be waiting for ever.
    // A goal it does not take is refused the same way, and so is a switch of model (`/model`).
    if (notice.event.kind === 'error' && notice.event.error.kind === 'UnexpectedMessage' && (notice.event.error.message === 'UserMessage' || notice.event.error.message === 'UserGoal' || notice.event.error.message === 'ModelChanged')) {
      turnEnded(notice.event.error.message === 'UserGoal' ? 'GoalRefused' : 'Refused');
    }
  };

  const opened = await openForCommandLine(host, harness, line.config, line.directory, line.sandbox, notify, line.trace, line.local, line.environment);
  const finish = async (code: number): Promise<number> => {
    await opened.workspace.terminate();
    return code;
  };

  if (line.command === 'record') {
    const recorded = parseJson(client.recordRequest, line.rest[0] ?? '');
    if (!recorded.ok) {
      process.stderr.write(`the record does not parse at ${recorded.error.path}: expected ${recorded.error.expected}, found ${recorded.error.found}\n`);
      return finish(2);
    }
    const receipt = opened.session.recordFromUser(recorded.value);
    process.stdout.write(`${client.recordReceipt.encode(receipt)}\n`);
    return finish(0);
  }

  // Ctrl-C: the first stops the turn that is running, as a client's stop does; a second, while it stops, ends the
  // process (crash-only: the session resumes where it was when it is next opened). Between turns, `onIdle`.
  let turn: 'None' | 'Running' | 'Stopping' = 'None';
  let lastPress = Number.NEGATIVE_INFINITY;
  let onIdle: () => void = () => process.exit(INTERRUPTED);
  const interrupt = (): void => {
    const now = Date.now();
    if (now - lastPress < SAME_PRESS_MS) return;
    lastPress = now;
    if (turn === 'Running') {
      turn = 'Stopping';
      endLine();
      process.stderr.write('^C stopping the turn; Ctrl-C again ends the process\n');
      opened.session.stop();
    } else if (turn === 'Stopping') {
      process.exit(INTERRUPTED);
    } else {
      onIdle();
    }
  };
  process.on('SIGINT', interrupt);
  const waitForTurn = async (send: () => Result<null, string>): Promise<TurnEnd> => {
    const ended = new Promise<TurnEnd>((resolve) => {
      turnEnded = resolve;
    });
    turn = 'Running';
    const sent = send();
    if (!sent.ok) {
      turnEnded = () => undefined;
      turn = 'None';
      if (opened.session.messageAllowed(MAIN_AGENT).kind === 'NotNow') return 'Refused';
      process.stderr.write(`! not sent: ${sent.error}\n`);
      return 'NotSent';
    }
    const how = await ended;
    // 26.4: the hooks told that the turn has ended run after it. They answer under their deadlines, and the process
    // waits for them, so that their verdicts are in the log before it ends or takes the next line.
    while (opened.session.stateOf(MAIN_AGENT).asides.length > 0) await new Promise((resolve) => setTimeout(resolve, 10));
    turnEnded = () => undefined;
    turn = 'None';
    return how;
  };
  const refused = (): number => {
    const phase = opened.session.stateOf(MAIN_AGENT).phase;
    process.stderr.write(`! this session has ended${phase.kind === 'Stopped' ? ` (${describeStop(phase.reason)})` : ''} and takes no more messages: start another in a new directory\n`);
    return 1;
  };

  // A turn that was running when the session was last open (the process was killed, or interrupted twice) is
  // resumed by opening it. It ends before anything new is sent, or the new message would wait in the mailbox
  // behind it, and its stop would be taken for the end of the new one.
  const initial = opened.session.stateOf(MAIN_AGENT);
  if (promptPending(initial) || (initial.phase.kind !== 'Idle' && initial.phase.kind !== 'Stopped')) {
    process.stderr.write('# resuming the turn that was running when this session was last open\n');
    await waitForTurn(() => ok(null));
  }

  if ('project' in line) {
    const { projectCommand } = await import('./cli-project.ts');
    try {
      return await projectCommand(opened, line.project, line.directory, staging);
    } finally {
      await opened.workspace.terminate();
    }
  }
  const { command } = line;
  // The images go with the first message sent, and only with it (PJ3). A file that cannot be read stops here, before anything is sent.
  let images: readonly Uint8Array[] = [];
  try {
    images = line.images.map((file) => readFileSync(file));
  } catch (cause) {
    process.stderr.write(`! --image: ${cause instanceof Error ? cause.message : String(cause)}\n`);
    return finish(2);
  }
  const deliver = (text: string, priority: Priority): Result<null, string> => {
    if (images.length === 0) return opened.session.send(text, priority);
    const sent = opened.session.sendWithImages(none, text, images, priority);
    images = [];
    return sent;
  };

  if (command === 'run') {
    const asked = answerSchema.kind === 'Some' ? promptWithSchema(request, answerSchema.value) : request;
    const send =
      goal?.ok === true
        ? () => opened.session.sendGoal({ ...goal.value, objective: asked }, 'Next')
        : () => deliver(asked, 'Next');
    const how = await waitForTurn(send);
    if (how === 'Refused') return finish(refused());
    if (how === 'NotSent') return finish(2);
    // Why is on standard error already: the error the session answered with names the check and the grant.
    if (how === 'GoalRefused') return finish(1);
    const ended = opened.session.stateOf(MAIN_AGENT).phase;
    // Stopped is how a turn ends; anything else here is a fault in this loop, not a stop reason.
    if (ended.kind !== 'Stopped') throw new Error(`the turn ended with the session ${ended.kind}`);
    if (ended.reason.kind !== 'Completed' || answerSchema.kind === 'None') return finish(exitCodeOf(ended.reason));
    const answer = opened.session.stateOf(MAIN_AGENT).lastReply.trim();
    const problem = answerProblem(answerSchema.value, answer);
    if (problem.kind === 'Some') {
      process.stderr.write(`! the final answer does not conform to ${line.files.jsonSchema.kind === 'Some' ? line.files.jsonSchema.value : 'the schema'}: ${problem.value}\n`);
      return finish(NONCONFORMING_ANSWER);
    }
    process.stdout.write(`${answer}\n`);
    return finish(exitCodeOf(ended.reason));
  }

  // Y2: whoever chats sees first what the agent may do without asking.
  process.stderr.write(policySummary(opened.config).join('\n') + '\n');
  // At a terminal a line typed while a turn runs goes into it at once (steering). Input that is not a terminal is a
  // script: each line waits for the turn before it to end, as if typed after it.
  const live = process.stdin.isTTY === true;
  const lines = createInterface({ input: process.stdin, output: process.stderr, prompt: '> ' });
  // On a terminal, readline reads Ctrl-C as a key and says so here; the process gets no signal.
  lines.on('SIGINT', interrupt);
  onIdle = () => lines.close();
  // Input that is not a terminal can end while a turn is still running. The lines already read
  // are still delivered below, but there is nobody left to prompt, and prompting then throws.
  let inputEnded = false;
  lines.once('close', () => {
    inputEnded = true;
  });
  const prompt = (): void => {
    if (!inputEnded) lines.prompt();
  };
  // The cost line after each turn says what that turn used: the session's total when it started is kept here.
  let spentBefore = sessionSpend(opened.session);
  const sayCost = (): void => {
    const now = sessionSpend(opened.session);
    process.stderr.write(`${costLine(spentBefore, now)}\n`);
    spentBefore = now;
  };
  afterQueuedTurn = sayCost;
  /** The turn running, when one is; a session that has ended sets `exitCode`. */
  let running: Promise<void> | undefined;
  let exitCode = 0;
  const afterTurn = (how: TurnEnd): void => {
    running = undefined;
    if (how === 'Refused') {
      exitCode = refused();
      lines.close();
      return;
    }
    if (how === 'Stopped') {
      sayCost();
      const stopped = opened.session.stateOf(MAIN_AGENT).phase;
      const summary = stopped.kind === 'Stopped' ? `fwa: the turn ended: ${describeStop(stopped.reason)}` : 'fwa: the turn ended';
      noticeTurnEnd(opened.config.turnEndNotice, summary, (text) => process.stderr.write(text), opened.signals.observer('cli'));
    }
    prompt();
  };
  const send = async (text: string, priority: Priority): Promise<void> => {
    if (running !== undefined) {
      // Steering (9.2): the message goes to the running turn, which takes it at its next step; `Interrupt` also stops
      // the tool calls it has not run yet, and `Later` waits for the turn to end and starts one of its own.
      const sent = deliver(text, priority);
      if (!sent.ok) process.stderr.write(`! not sent: ${sent.error}\n`);
      else if (priority === 'Later') {
        queuedTurns += 1;
        process.stderr.write('# queued: it starts a turn when this one ends\n');
      } else process.stderr.write(`# sent into the running turn${priority === 'Interrupt' ? ', interrupting the tool calls it has not run' : ''}\n`);
      prompt();
      return;
    }
    const turnOver = waitForTurn(() => deliver(text, priority)).then(afterTurn);
    running = turnOver;
    if (!live) await turnOver;
  };
  prompt();
  for await (const said of lines) {
    if (said.trim() === '') {
      prompt();
      continue;
    }
    const own = chatCommand(said);
    if (own.kind === 'Some') {
      const asked = own.value;
      switch (asked.kind) {
        case 'Models': {
          const current = opened.session.stateOf(MAIN_AGENT).model;
          const { choices, notOffered } = opened.session.modelOffer();
          // A choice is said by the name `/model` takes; one of another provider says which.
          const said = (choice: ModelRef): string => {
            const name = modelChoiceName(choices, choice);
            return choice.provider === current.provider || name.includes('/') ? name : `${name} (${choice.provider})`;
          };
          const others = choices.filter((choice) => choice.provider !== current.provider || choice.model !== current.model).map(said);
          const barred = notOffered.map((entry) => `${entry.model.provider}/${entry.model.model} (${entry.reason})`);
          process.stderr.write(
            `# model: ${current.model} (${current.provider}); it can be switched to: ${others.join(', ') || 'no other, as the configuration names no other'}${barred.length === 0 ? '' : `; not offered: ${barred.join(', ')}`}\n`,
          );
          break;
        }
        case 'ChangeModel': {
          const known = chooseModel(opened.session.modelOffer(), asked.name).ok;
          if (running !== undefined || !known || opened.session.stateOf(MAIN_AGENT).phase.kind !== 'Stopped') {
            // Refused (the session says why), or before the first turn, when there is nothing to summarize and the switch is at once.
            const changed = opened.session.changeModel(asked.name);
            process.stderr.write(changed.ok ? `# the main agent is on ${changed.value.model} (${changed.value.provider})\n` : `! ${changed.error}\n`);
            break;
          }
          // After a turn the conversation is summarized for the new model first: the next line waits for that to end.
          process.stderr.write(`# the main agent switches to ${asked.name}: the conversation is summarized for it\n`);
          const how = await waitForTurn(() => {
            const changed = opened.session.changeModel(asked.name);
            return changed.ok ? ok(null) : err(changed.error);
          });
          if (how === 'Refused') {
            lines.close();
            return finish(refused());
          }
          if (how === 'Stopped') sayCost();
          break;
        }
        case 'Decisions': {
          // 27.7: read against the decisions the session has now; the session checks the change and says why it refuses one.
          const command = parseDecisionsCommand(asked.argument, opened.session.decisions());
          if (!command.ok) process.stderr.write(`! ${command.error}\n`);
          else if (command.value.kind === 'Show') process.stderr.write(`${renderDecisions(opened.session.decisions())}\n`);
          else if (command.value.kind === 'Help') process.stderr.write(`${DECISIONS_USAGE}\n`);
          else {
            const changed = opened.session.changeDecisions(command.value.change);
            process.stderr.write(changed.ok ? `# ${command.value.done}\n` : `! ${changed.error}\n`);
          }
          break;
        }
        case 'Usage':
          process.stderr.write(`${costLine(spentBefore, sessionSpend(opened.session)).replace(/^# turn:/, '# this turn so far:')}\n`);
          break;
        case 'Stop':
          if (running === undefined) process.stderr.write('# no turn is running\n');
          else interrupt();
          break;
        case 'Send':
          if (asked.text !== '') {
            await send(asked.text, asked.priority);
            continue;
          }
          process.stderr.write(`! /${asked.priority === 'Later' ? 'later' : 'interrupt'} takes the message to send\n`);
          break;
      }
      prompt();
      continue;
    }
    // A line `/name args` is a prompt template (30.2): what it expands to is sent. An unknown one is refused with the list.
    // A line starting `//` is text with one `/` removed.
    const parsedLine = userLine(said);
    const expanded = parsedLine.kind === 'Command' ? await expandUserCommand(opened.session, said) : undefined;
    if (expanded !== undefined && !expanded.ok && expanded.error.kind === 'Refused') {
      process.stderr.write(`! ${expanded.error.detail}\n`);
      prompt();
      continue;
    }
    await send(expanded !== undefined && expanded.ok ? expanded.value.text : parsedLine.kind === 'Text' ? parsedLine.text : said, 'Next');
  }
  // The end of input at a terminal (Ctrl-D) while a turn runs: it ends first.
  while (running !== undefined) await running;
  return finish(exitCode);
}

/** Runs the command line on the given runtime and ends the process with its exit code. */
export function runCli(host: RuntimeHost, server: ServeCommand, harness: HarnessLauncher, staging?: string): void {
  exitWith(main(host, server, harness, staging));
}
