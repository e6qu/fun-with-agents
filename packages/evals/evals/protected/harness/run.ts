// The runner (17.1, 17.2): each selected task, under each selected arm, the
// configured number of times, each in a fresh session in a process of its
// own. One record is appended to the result log per run. The evaluation's
// spending budget is enforced here: a run is never started without budget
// left, each session's own spending bound is narrowed to what is left, and
// going over ends the evaluation as failed. Nothing waits for a person.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { isNonEmpty, none, some } from '@fwa/core';
import type { Count, MicroUsd, NonEmptyArray } from '@fwa/core';
import type { RuntimeHost } from '@fwa/host-node';
import type { Config } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { driverRequest } from '../../src/drivers/driver-request.ts';
import type { DriverProvider } from '../../src/drivers/driver-request.ts';
import { scriptedProvider } from '../../src/scripted/scripted.ts';
import { NO_DECISIONS, NO_USAGE, applyConfigChanges, count, decideOutcome, describeModelFailure, measureRun, microUsd, millis, modelFailureOf, narrowBounds, refusesEvaluation, startingFileText } from '../pure/index.ts';
import type { Arm, FailureReason, Layer, Outcome, ResultRecord, RunMeasures, TaskSet } from '../pure/index.ts';
import { gradeSession, readLogs } from './grade-session.ts';
import type { Graded, Judge } from './grade-session.ts';
import { judgeOn, liveJudge, missingSecrets, startRelay } from './live.ts';
import { parsedConfig } from './options.ts';
import type { LiveAccess, Relay } from './live.ts';
import { withMeasured } from './measured.ts';
import type { RunMeasured } from './measured.ts';
import { startScriptedRelay } from './scripted-relay.ts';
import { replayRegression, whyEnded } from './regression.ts';
import { appendResult } from './results.ts';
import { armApplies, referenceFor } from './suite.ts';
import type { SessionTask, Suite } from './suite.ts';

/**
 * How a module is started as the agent's process: the command and its
 * arguments. `connects` is the loopback addresses (`host:port`) the process
 * must reach, the harness's relay for a run: a launcher that narrows what the
 * process may connect to, as one on Deno does, must let it reach those.
 */
export type Launcher = (
  module: string,
  args: readonly string[],
  sessionDirectory: string,
  configFile: string,
  connects: readonly string[],
) => { readonly command: string; readonly args: readonly string[] };

/**
 * The environment of the agent's process. A live run must say `Only`: the
 * harness's own environment holds the credential and is not passed on.
 */
export type DriverEnvironment = { readonly kind: 'Inherit' } | { readonly kind: 'Only'; readonly variables: { readonly [name: string]: string } };

/**
 * Who the agent's process runs as. `OtherUser`: an operating system user with
 * fewer rights than the harness, reached through `sudo -n`. It can read
 * neither the harness's environment nor, if the checkout is closed to it, the
 * protected location, and what it may reach on the network is for the machine
 * to restrict. The harness never asks for a password: without the right to
 * run as that user the evaluation fails.
 */
export type AgentUser = { readonly kind: 'SameUser' } | { readonly kind: 'OtherUser'; readonly name: string };

export type ProviderMode =
  /**
   * Scripted reference runs: no network and no key. The harness plays the
   * script, so what they report are the script's numbers, counted by the
   * harness, and not measurements of a model.
   */
  | { readonly kind: 'Scripted' }
  | { readonly kind: 'Live'; readonly access: LiveAccess };

export interface Selection {
  readonly sets: NonEmptyArray<TaskSet>;
  readonly layers: NonEmptyArray<Layer>;
  /** Arm names. A task is run under each of these that applies to it. */
  readonly arms: NonEmptyArray<string>;
}

export interface EvaluationOptions {
  readonly host: RuntimeHost;
  readonly launch: Launcher;
  readonly driverEnvironment: DriverEnvironment;
  readonly agentUser: AgentUser;
  /** The agent's driver module: `packages/evals/evals/src/drivers/eval-driver.ts` of the revision under evaluation. */
  readonly driverModule: string;
  /** The module that replays a regression case on that revision's core: its `packages/evals/evals/src/drivers/replay-driver.ts`. */
  readonly replayModule: string;
  /** The commit of the agent under evaluation, and of the harness. */
  readonly commit: string;
  readonly harnessCommit: string;
  /** The evaluation's configuration, as text. Its `evaluation` settings give the budget. */
  readonly configText: string;
  /** How many times each task is run. The configured count, unless the caller is only looking at the suite. */
  readonly runs: Count;
  readonly suite: Suite;
  readonly selection: Selection;
  readonly resultsFile: string;
  /**
   * An empty or absent directory. The harness makes three directories in it:
   * `requests` (what each agent process is handed), `sessions` (a directory
   * for each run, where its process makes its session; the only place it can
   * write to) and `graded` (the harness's own copies, closed to everyone
   * else). A run's request and its directory are closed too once it has ended.
   */
  readonly workDirectory: string;
  readonly provider: ProviderMode;
  readonly now: () => number;
  readonly progress: (line: string) => void;
}

export type EvaluationEnd =
  | { readonly kind: 'Finished'; readonly records: readonly ResultRecord[]; readonly spent: MicroUsd }
  /** The budget ran out. The records made so far are in the log; the evaluation has failed (17.2). */
  | { readonly kind: 'BudgetExhausted'; readonly records: readonly ResultRecord[]; readonly spent: MicroUsd; readonly budget: MicroUsd };

function must<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }, what: string): T {
  if (!result.ok) throw new Error(`${what}: ${result.error}`);
  return result.value;
}

interface DriverEnd {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

function layout(workDirectory: string): { readonly requests: string; readonly sessions: string; readonly graded: string } {
  return { requests: join(workDirectory, 'requests'), sessions: join(workDirectory, 'sessions'), graded: join(workDirectory, 'graded') };
}

/**
 * Closes what a run was handed, or the directory of what it left, to everyone but the harness, once the run has ended
 * and, as another user, every process of it has been ended (X12). A later run, of this side or of the other side of a
 * proposal, runs as the same user: it must read neither the held-out prompts in an earlier request nor an earlier
 * held-out session.
 */
function closeToAgent(path: string, mode: number): void {
  // A process of the same user may have removed it; another user cannot write the directory it is in.
  if (existsSync(path)) chmodSync(path, mode);
}

type SessionCopy = { readonly kind: 'Copied' } | { readonly kind: 'Absent' } | { readonly kind: 'Refused'; readonly detail: string };

/**
 * Copies a finished run's session into a directory of the harness's own, for grading. The session was made, and
 * is owned, by the agent's user, so only directories and files with one name are copied: the harness reads and
 * writes the copy with its own rights, and through a symbolic or hard link that would be whatever the link names,
 * such as an earlier run's graded copy.
 */
function copyForGrading(from: string, into: string): SessionCopy {
  if (lstatSync(from, { throwIfNoEntry: false }) === undefined) return { kind: 'Absent' };
  const refused: string[] = [];
  // Asked of every entry, the top one included, before it is copied; a link is never followed to ask.
  const plain = (source: string): boolean => {
    const entry = lstatSync(source);
    // A realm's runtime directory on Deno (its DENO_DIR, which holds a link Deno makes to itself) is a cache grading never reads: it is left out.
    if (entry.isDirectory() && source !== from && basename(source).endsWith('.runtime')) return false;
    if (entry.isDirectory() || (entry.isFile() && entry.nlink === 1)) return true;
    refused.push(`${relative(from, source) || '.'} is ${entry.isSymbolicLink() ? 'a symbolic link' : entry.isFile() ? 'a file with more than one name' : 'not a file or a directory'}`);
    return false;
  };
  try {
    cpSync(from, into, { recursive: true, errorOnExist: true, force: false, filter: plain });
  } catch (cause) {
    return { kind: 'Refused', detail: `the session could not be copied for grading: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
  if (refused.length > 0) return { kind: 'Refused', detail: `the session is not a plain directory of files: ${refused.slice(0, 5).join(', ')}` };
  return lstatSync(join(into, 'session.sqlite'), { throwIfNoEntry: false })?.isFile() === true ? { kind: 'Copied' } : { kind: 'Absent' };
}

/**
 * Ends every process of the other user. A kill of `sudo` does not reach the
 * process it started, and a process left over from one run must not be there
 * during the next, or while its session is copied for grading.
 */
function endAgentProcesses(user: AgentUser): void {
  // `kill -KILL -1` as that user signals everything it owns, the kill itself included: how it exits says nothing.
  if (user.kind === 'OtherUser') spawnSync('sudo', ['-n', '-u', user.name, '--', 'kill', '-KILL', '-1'], { stdio: 'ignore' });
}

/** Runs the driver and waits for it. One that outlives its time is killed: killing is the only way a run is stopped. */
function runDriver(started: { readonly command: string; readonly args: readonly string[] }, environment: DriverEnvironment, user: AgentUser, cwd: string, timeoutMs: number): Promise<DriverEnd> {
  const command = user.kind === 'OtherUser' ? 'sudo' : started.command;
  const args = user.kind === 'OtherUser' ? ['-n', '-u', user.name, '--', started.command, ...started.args] : started.args;
  return new Promise((resolve, reject) => {
    // It starts in the sessions directory: the harness's own directory may be closed to the user it runs as.
    const child = spawn(command, [...args], { cwd, ...(environment.kind === 'Only' ? { env: environment.variables } : {}), stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    let timedOut = false;
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4000);
    });
    // Only a replay's one line is read from here. Anything longer is not a reply, and the cap keeps it out of memory.
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 1_000_000) stdout = `${stdout}${chunk.toString('utf8')}`;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      // A process it started may still hold the pipes open; what it would write is not waited for.
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    child.on('error', (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
    child.on('exit', () => endAgentProcesses(user));
    // 'close', not 'exit': the process can end before what it wrote has all been read from the pipes.
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, stdout, stderr });
    });
  });
}

const ZERO_MEASURES: RunMeasures = { usage: NO_USAGE, spend: microUsd(0), modelTurns: count(0), toolCalls: count(0), wallMs: millis(0), boundsReached: [], stop: 'NotStopped', decisions: NO_DECISIONS };

const scriptedJudge = (verdict: string, run: string): Judge => {
  const providers: readonly ModelProvider[] = [scriptedProvider('anthropic', [], [], () => verdict).provider, scriptedProvider('openai', [], [], () => verdict).provider];
  const offline: typeof fetch = async () => {
    throw new Error('a scripted judge does not reach the network');
  };
  return judgeOn(providers, () => offline, 60_000, run);
};

interface RunResult {
  readonly outcome: Outcome;
  readonly measures: RunMeasures;
  readonly graded: Pick<Graded, 'graderUsage' | 'graderSpend'>;
  /** Why the provider refuses this evaluation's requests, when the run shows it does: the evaluation stops there. */
  readonly refused?: string;
}

async function runSessionTask(options: EvaluationOptions, config: Config, task: SessionTask, arm: Arm, run: number, remaining: number): Promise<RunResult> {
  const { statement } = task;
  const label = `${statement.id}-${arm.name}-${run}`;
  const armed = must(applyConfigChanges(options.configText, [...arm.changes, ...statement.config]), `arm "${arm.name}" on task "${statement.id}"`);
  const configText = must(narrowBounds(armed, statement.limits, remaining), `task "${statement.id}"`);
  // Refuse a changed configuration here, by name, and not as a failed run of the agent.
  const runConfig = parsedConfig(configText);
  // The label repeats in every evaluation, and on both sides of a proposal: what names this run's judge must not.
  const judged = `${label}.${randomUUID()}`;

  // Every model call of the run is answered through the relay, which counts what each used (W3).
  let provider: DriverProvider;
  let judge: Judge;
  let relay: Relay;
  if (options.provider.kind === 'Scripted') {
    const found = referenceFor(options.suite, statement.id, arm.name);
    if (found === undefined) throw new Error(`there is no scripted reference run of task "${statement.id}" under arm "${arm.name}"`);
    relay = await startScriptedRelay(config, found.script, runConfig.decisions);
    provider = { kind: 'Scripted', relay: relay.url, token: relay.token, secretVariables: config.secrets.names.map((entry) => entry.variable) };
    judge = scriptedJudge(found.judge, judged);
  } else {
    relay = await startRelay(config, options.provider.access, runConfig.decisions);
    provider = { kind: 'Live', relay: relay.url, token: relay.token, secretVariables: config.secrets.names.map((entry) => entry.variable) };
    judge = liveJudge(config, options.provider.access, judged);
  }

  const places = layout(options.workDirectory);
  // The run's own directory is the harness's, so the harness can close it; while the run lasts, the agent's user may write in it.
  const runDirectory = join(places.sessions, label);
  const directory = join(runDirectory, 'session');
  const requestFile = join(places.requests, `${label}.request.json`);
  let ended: DriverEnd;
  // The run's time is the harness's to measure, from starting the agent's process to its end: the log's times are the process's own.
  let began: number | undefined = undefined;
  let wallMs = 0;
  // From here the relay is listening: whatever fails before the run ends, it is closed.
  try {
    mkdirSync(runDirectory);
    chmodSync(runDirectory, 0o777);
    writeFileSync(
      requestFile,
      driverRequest.encode({
        host: options.host.name,
        directory,
        configText,
        files: statement.files.map((file) => ({ path: file.path, content: startingFileText(file) })),
        prompts: statement.prompts,
        wallMsPerPrompt: statement.limits.wallMsPerPrompt,
        provider,
      }),
    );
    // The request holds the configuration, so it is the one file the agent's process must be let read.
    const started = options.launch(options.driverModule, [requestFile], directory, requestFile, [new URL(relay.url).host]);
    began = options.now();
    // The driver holds each prompt to its limit itself; the margin is for starting and stopping the process.
    ended = await runDriver(started, options.driverEnvironment, options.agentUser, runDirectory, statement.prompts.length * statement.limits.wallMsPerPrompt + 60_000);
  } finally {
    wallMs = began === undefined ? 0 : Math.max(0, options.now() - began);
    await relay.close();
    closeToAgent(requestFile, 0o600);
    closeToAgent(runDirectory, 0o700);
  }
  const measured: RunMeasured = { ...relay.measured(), wallMs: millis(wallMs) };

  // Grade a copy this process owns, in a directory only it can enter: nothing of the agent's can change what is graded.
  const graded = join(places.graded, label);
  const copied = copyForGrading(directory, graded);
  const noGrader = { graderUsage: NO_USAGE, graderSpend: microUsd(0) };
  if (copied.kind === 'Refused') return { outcome: { kind: 'Failed', reasons: [{ kind: 'RunFailed', detail: copied.detail }] }, measures: withMeasured(ZERO_MEASURES, measured), graded: noGrader };
  if (ended.code !== 0) {
    const detail = ended.timedOut ? 'the run was killed: it outlived its time' : `the agent's process ended with ${ended.code === null ? 'a signal' : `exit code ${ended.code}`}: ${whyEnded(ended.stderr)}`;
    // What the run spent before it failed still counts against the budget.
    return { outcome: { kind: 'Failed', reasons: [{ kind: 'RunFailed', detail }] }, measures: withMeasured(copied.kind === 'Copied' ? measureRun(readLogs(graded, config)) : ZERO_MEASURES, measured), graded: noGrader };
  }
  // A model call that failed is the provider's doing, not the agent's: the run is recorded as failed, and not graded.
  const logs = readLogs(graded, config);
  const failure = modelFailureOf(logs);
  if (failure !== undefined) {
    const measures = withMeasured(measureRun(logs), measured);
    const detail = describeModelFailure(failure);
    return {
      outcome: { kind: 'Failed', reasons: [{ kind: 'RunFailed', detail: `the model call failed: ${detail}` }] },
      measures,
      graded: noGrader,
      ...(refusesEvaluation(failure, measures) ? { refused: detail } : {}),
    };
  }
  const result = await gradeSession({ host: options.host, directory: graded, configText, task, judge, measured });
  return { outcome: decideOutcome(result.results), measures: result.measures, graded: result };
}

/** Runs the selected part of the suite and appends one record per run to the result log. */
export async function runEvaluation(options: EvaluationOptions): Promise<EvaluationEnd> {
  const config = parsedConfig(options.configText);
  const runs = options.runs;
  if (runs < 1) throw new Error('an evaluation makes at least one run of each task');
  const budget = config.evaluation.spendBudget;
  if (options.provider.kind === 'Live') {
    if (options.driverEnvironment.kind !== 'Only') throw new Error("a live evaluation must give the agent's process an environment of its own: the harness's holds the credential");
    const missing = missingSecrets(config, options.provider.access.environment);
    if (missing.length > 0) throw new Error(`a live evaluation needs the evaluation credential: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set`);
  }
  const arms = options.selection.arms.map((name) => {
    const found = options.suite.arms.arms.find((arm) => arm.name === name);
    if (found === undefined) throw new Error(`there is no arm "${name}"`);
    return found;
  });
  // An arm that changes what the configuration does not have would run the configuration as it is under another name.
  const lacking = arms.filter((arm) => arm.requires.kind === 'Some' && config.decisions.kind === 'Off');
  for (const arm of lacking) options.progress(`arm "${arm.name}" is not run: the configuration names no decision service`);
  // Every run is a fresh session: a directory that already holds something could hand a run an old session's log.
  if (existsSync(options.workDirectory) && readdirSync(options.workDirectory).length > 0) throw new Error(`the work directory ${options.workDirectory} is not empty: every evaluation starts in an empty one`);
  // The work directory is written freely and the result log is only ever added to: keeping one out of the other keeps that true.
  if (resolve(options.resultsFile).startsWith(`${resolve(options.workDirectory)}${sep}`)) throw new Error(`the result log ${options.resultsFile} is inside the work directory: a result log is only ever added to`);
  mkdirSync(options.workDirectory, { recursive: true });
  const places = layout(options.workDirectory);
  for (const place of [places.requests, places.sessions, places.graded]) mkdirSync(place);
  chmodSync(places.graded, 0o700);
  // Another user may open the request, and enter the run's directory, that it is named, and may not list the others:
  // their names are the tasks'. Nor can it make, rename or remove anything in either.
  chmodSync(places.requests, 0o711);
  chmodSync(places.sessions, 0o711);
  const root = config.roles.find((role) => role.name === config.rootRole);
  if (root === undefined) throw new Error(`rootRole "${config.rootRole}" is not in the role catalogue`);
  const shared = {
    version: 1 as const,
    commit: options.commit,
    harnessCommit: options.harnessCommit,
    configHash: createHash('sha256').update(options.configText).digest('hex'),
    model: `${root.model.provider}/${root.model.model}`,
    provider: options.provider.kind,
    runs,
    budget,
  };

  const records: ResultRecord[] = [];
  let spent = 0;
  const record = (set: TaskSet, layer: Layer, task: string, arm: string, run: number, result: RunResult): void => {
    const made: ResultRecord = {
      ...shared,
      set,
      layer,
      task,
      arm,
      run: count(run),
      outcome: result.outcome,
      usage: result.measures.usage,
      spend: result.measures.spend,
      graderUsage: result.graded.graderUsage,
      graderSpend: result.graded.graderSpend,
      wallMs: result.measures.wallMs,
      modelTurns: result.measures.modelTurns,
      toolCalls: result.measures.toolCalls,
      boundsReached: result.measures.boundsReached,
      // A run that asked for no decision and sent none records none.
      decisions: result.measures.decisions.calls === 0 && result.measures.decisions.counts.asked === 0 ? none : some(result.measures.decisions),
      at: millis(options.now()),
    };
    appendResult(options.resultsFile, made);
    records.push(made);
    // A decision request is paid for as a model call is: it counts against the budget.
    spent += made.spend + made.graderSpend + (made.decisions.kind === 'Some' ? made.decisions.value.spend : 0);
    // What is printed may be read by anyone who can read a job's output. Why a held-out run failed is in the result log only (X12).
    const reasons = made.outcome.kind === 'Solved' ? [] : made.outcome.reasons.map((reason: FailureReason) => (reason.kind === 'GraderFailed' ? `${reason.grader} (${reason.detail})` : reason.detail));
    const why = made.outcome.kind === 'Solved' ? '' : set === 'held-out' ? `: ${reasons.length} reason(s), in the result log` : `: ${reasons.join('; ')}`;
    options.progress(`${task} [${arm}] run ${run} of ${runs}: ${made.outcome.kind}${why}`);
  };
  const exhausted = (): EvaluationEnd => ({ kind: 'BudgetExhausted', records, spent: microUsd(spent), budget });

  for (const task of options.suite.tasks) {
    if (!options.selection.sets.includes(task.set) || !options.selection.layers.includes(task.statement.layer)) continue;
    for (const arm of arms) {
      if (!armApplies(arm, task.statement) || lacking.includes(arm)) continue;
      for (let run = 1; run <= runs; run++) {
        if (spent >= budget) return exhausted();
        const result = await runSessionTask(options, config, task, arm, run, budget - spent);
        record(task.set, task.statement.layer, task.statement.id, arm.name, run, result);
        // The message names no task: it is printed, and the task may be held out (X12).
        if (result.refused !== undefined) {
          throw new Error(`the provider refused a run's first model call, so it would refuse every run: ${result.refused}. The records made so far are in the result log.`);
        }
        if (spent > budget) return exhausted();
      }
    }
  }

  // Regression cases are held out with the graders. Each is replayed by the revision under evaluation, on its own core;
  // a replay calls no model and spends nothing.
  if (options.selection.layers.includes('Regression') && options.selection.sets.includes('held-out')) {
    for (const kase of options.suite.cases) {
      for (let run = 1; run <= runs; run++) {
        const requestFile = join(places.requests, `${kase.id}-${REPLAY_ARM}-${run}.request.json`);
        const outcome = await replayRegression(options.configText, kase, requestFile, async (file) => {
          try {
            return await runDriver(options.launch(options.replayModule, [file], places.sessions, file, []), options.driverEnvironment, options.agentUser, places.sessions, REPLAY_TIME_MS);
          } finally {
            closeToAgent(file, 0o600);
          }
        });
        record('held-out', 'Regression', kase.id, REPLAY_ARM, run, { outcome, measures: ZERO_MEASURES, graded: { graderUsage: NO_USAGE, graderSpend: microUsd(0) } });
      }
    }
  }
  return { kind: 'Finished', records, spent: microUsd(spent) };
}

/** How long one replay may take: it folds a log and applies one message, with no model and no sandbox. */
const REPLAY_TIME_MS = 60_000;

/** The arm name on a regression case's records: a replay runs under no arm. */
export const REPLAY_ARM = 'replay';

/** The arms of a selection that says "all": every arm the suite defines. */
export function allArms(suite: Suite): NonEmptyArray<string> {
  const names = suite.arms.arms.map((arm) => arm.name);
  if (!isNonEmpty(names)) throw new Error('the suite defines no arm');
  return names;
}

