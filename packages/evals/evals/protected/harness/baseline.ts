// Another agent on the coding benchmark's tasks, for comparison (17.1,
// docs/INTEROP.md). Each run is the same as one of ours as far as the harness
// can make it: the same starting files and prompt, the same caps (the task's
// time, tokens and spending, the configuration's bounds, the evaluation's
// budget), the same graders run on what the agent left, and a record in the
// same result log, under the arm `agent-<name>`.
//
// The other agent's model calls go through `fwa egress serve`, which holds the
// vendor key and refuses a call over the run's spending cap and counts every
// call in its ledger, which is what the record's usage and spending are read
// from. Its tools are the served role's, through `fwa mcp serve`, which works
// in a session of its own whose `/workspace` is the task's starting state; the
// graders run on that session, as they run on ours. Its own tools must be
// turned off by its definition, as the example definitions do.

import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { parseJson } from '@fwa/codec';
import { TokenCount, isNonEmpty, none } from '@fwa/core';
import type { MicroUsd, ModelUsage } from '@fwa/core';
import { LEDGER_FILE, readLedger } from '@fwa/host-node';
import type { RuntimeHost } from '@fwa/host-node';
import { NO_DECISIONS, NO_USAGE, agentArm, agentDefinition, applyConfigChanges, count, decideOutcome, fillPlaceholders, microUsd, millis, narrowBounds, renderEstimate, withinBudget } from '../pure/index.ts';
import type { AgentDefinition, FailureReason, Outcome, ResultRecord, RunMeasures } from '../pure/index.ts';
import type { CommandHost } from './cli.ts';
import { EXIT } from './cli.ts';
import { chosenTasks, codingDirectory, loadCodingBench } from './coding.ts';
import type { CodingTask } from './coding.ts';
import { gradeSession } from './grade-session.ts';
import type { Judge } from './grade-session.ts';
import { withMeasured } from './measured.ts';
import { TASK_SETS, chosen, configFile, parsedConfig, required } from './options.ts';
import { appendResult } from './results.ts';
import { benchArms, benchReport, planRuns } from './bench.ts';

/** A command line that starts the fwa command, to which the subcommand's arguments are added. */
export interface Started {
  readonly command: string;
  readonly args: readonly string[];
}

export interface BaselineOptions {
  readonly host: RuntimeHost;
  readonly agent: AgentDefinition;
  /** Starts `fwa egress serve`, with the vendor key in `egressEnvironment`. */
  readonly egress: Started;
  /** The proxy's whole environment: `PATH`, the configuration's vendor key, and nothing the agent needs. */
  readonly egressEnvironment: { readonly [name: string]: string };
  /** Starts `fwa mcp serve`: the agent starts it, from the MCP settings the runner writes. */
  readonly mcp: Started;
  /** The agent's `PATH`. Nothing else of the harness's environment reaches it. */
  readonly path: string;
  readonly harnessCommit: string;
  readonly configText: string;
  readonly runs: number;
  readonly tasks: readonly CodingTask[];
  readonly resultsFile: string;
  /** An empty or absent directory, outside of which the result log is. */
  readonly workDirectory: string;
  /** `Live` for a vendor's model; `Scripted` when the proxy's far end is a stand-in, as in the tests. */
  readonly provider: 'Live' | 'Scripted';
  readonly now: () => number;
  readonly progress: (line: string) => void;
}

export type BaselineEnd =
  | { readonly kind: 'Finished'; readonly records: readonly ResultRecord[]; readonly spent: MicroUsd }
  | { readonly kind: 'BudgetExhausted'; readonly records: readonly ResultRecord[]; readonly spent: MicroUsd; readonly budget: MicroUsd };

/** The configuration a run is served and graded under: the agent's role as the root, the task's caps, and the proxy's spending cap narrowed to them. */
export function baselineConfig(configText: string, role: string, task: CodingTask, remaining: number): string {
  const rooted = applyConfigChanges(configText, [{ kind: 'Set', path: ['rootRole'], json: JSON.stringify(role) }]);
  if (!rooted.ok) throw new Error(rooted.error);
  const narrowed = narrowBounds(rooted.value, task.definition.limits, remaining);
  if (!narrowed.ok) throw new Error(`task "${task.definition.id}": ${narrowed.error}`);
  const config = parsedConfig(narrowed.value);
  const cap = config.bounds.spendPerSession;
  // The proxy enforces its own budgets, not the session's bounds: each is narrowed to the run's cap.
  const raw = JSON.parse(narrowed.value) as { egress: { budgets: { perSession: { spend: number }; perRole: { role: string; budget: { spend: number } }[] } } };
  const budgets = raw.egress.budgets;
  budgets.perSession.spend = Math.min(budgets.perSession.spend, cap);
  for (const entry of budgets.perRole) entry.budget.spend = Math.min(entry.budget.spend, cap);
  return JSON.stringify(raw, null, 2);
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address !== null ? done(address.port) : fail(new Error('no port'))));
    });
  });
}

interface Proxy {
  readonly url: string;
  readonly close: () => Promise<void>;
}

/** Starts `fwa egress serve` for one run, and waits until it says it is listening. */
async function startProxy(options: BaselineOptions, configFile: string, directory: string, token: string, role: string): Promise<Proxy> {
  const port = await freePort();
  const child = spawn(
    options.egress.command,
    [...options.egress.args, 'egress', 'serve', '--config', configFile, '--role', role, '--dir', directory, '--listen', `127.0.0.1:${port}`, '--token-env', 'FWA_EDGE_TOKEN', '--max-request-bytes', '4000000', '--max-concurrent', '4'],
    { env: { ...options.egressEnvironment, FWA_EDGE_TOKEN: token }, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let said = '';
  const exited = new Promise<void>((done) => child.on('exit', () => done()));
  await new Promise<void>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`fwa egress serve did not start within 60 seconds: ${said.slice(-2000)}`)), 60_000);
    child.stderr.on('data', (chunk: Buffer) => {
      said = `${said}${chunk.toString('utf8')}`.slice(-8000);
      if (said.includes('fwa egress serve:')) {
        clearTimeout(timer);
        done();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      fail(new Error(`fwa egress serve ended with ${code}: ${said.slice(-2000)}`));
    });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      child.kill('SIGTERM');
      await exited;
    },
  };
}

/** What the proxy's ledger says the run's calls used: the vendor's own counts, and the money the proxy charged. */
export function ledgerUsage(directory: string): { readonly usage: ModelUsage; readonly spend: MicroUsd; readonly calls: number } {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let spend = 0;
  let calls = 0;
  for (const entry of readLedger(join(directory, LEDGER_FILE))) {
    if (entry.kind !== 'Spent') continue;
    input += entry.input;
    output += entry.output;
    cacheRead += entry.cacheRead;
    cacheWrite += entry.cacheWrite;
    spend += entry.amount;
    calls++;
  }
  const tokens = (value: number): TokenCount => {
    const parsed = TokenCount.parse(value);
    if (!parsed.ok) throw new Error(`the ledger in ${directory} adds up to ${value} tokens, which is not a count`);
    return parsed.value;
  };
  return { usage: { input: tokens(input), output: tokens(output), cacheRead: tokens(cacheRead), cacheWrite: tokens(cacheWrite) }, spend: microUsd(spend), calls };
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

type AgentEnd = { readonly kind: 'Exited'; readonly code: number | null; readonly output: string } | { readonly kind: 'Killed'; readonly why: string; readonly output: string };

/**
 * Runs the agent in a process group of its own, so that what it starts (the
 * served tools) ends with it. It is killed when it outlives the task's time,
 * or when the ledger shows more tokens than the task allows: the proxy caps
 * spending, and tokens are counted here.
 */
function runAgent(command: string, args: readonly string[], environment: { readonly [name: string]: string }, cwd: string, timeMs: number, tokens: number, ledgerDirectory: string): Promise<AgentEnd> {
  return new Promise((done, fail) => {
    const child = spawn(command, [...args], { cwd, env: environment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let killed: string | undefined;
    const keep = (chunk: Buffer): void => {
      output = `${output}${chunk.toString('utf8')}`.slice(-8000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const stop = (why: string): void => {
      if (killed !== undefined || child.pid === undefined) return;
      killed = why;
      killGroup(child.pid);
    };
    const timer = setTimeout(() => stop(`the run was killed: it outlived its time of ${timeMs} ms`), timeMs);
    const watch = setInterval(() => {
      const used = ledgerUsage(ledgerDirectory).usage;
      const total = used.input + used.output + used.cacheRead + used.cacheWrite;
      if (total > tokens) stop(`the run was killed: its calls used ${total} tokens, more than the task's ${tokens}`);
    }, 1_000);
    child.on('error', (cause) => {
      clearTimeout(timer);
      clearInterval(watch);
      fail(cause);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearInterval(watch);
      const pid = child.pid;
      // The served tools close their session when the agent's end of the pipe closes; they are given a while to, then ended.
      const settle = async (): Promise<void> => {
        for (let waited = 0; pid !== undefined && groupAlive(pid) && waited < 20_000; waited += 200) await new Promise((wake) => setTimeout(wake, 200));
        if (pid !== undefined) killGroup(pid);
      };
      void settle().then(() => done(killed === undefined ? { kind: 'Exited', code, output } : { kind: 'Killed', why: killed, output }));
    });
  });
}

const noJudge: Judge = async () => ({ ok: false, error: 'the coding benchmark has no model-judged grader' });

const ZERO_MEASURES: RunMeasures = {
  usage: NO_USAGE,
  spend: microUsd(0),
  modelTurns: count(0),
  toolCalls: count(0),
  wallMs: millis(0),
  boundsReached: [],
  stop: 'NotStopped',
  decisions: NO_DECISIONS,
};

/** Runs another agent on each task the configured number of times, and appends one record per run. The budget is enforced as the runner enforces it. */
export async function runBaseline(options: BaselineOptions): Promise<BaselineEnd> {
  const config = parsedConfig(options.configText);
  const budget = config.evaluation.spendBudget;
  const arm = agentArm(options.agent.name);
  if (!arm.ok) throw new Error(arm.error);
  if (existsSync(options.workDirectory) && readdirSync(options.workDirectory).length > 0) throw new Error(`the work directory ${options.workDirectory} is not empty: every evaluation starts in an empty one`);
  if (resolve(options.resultsFile).startsWith(`${resolve(options.workDirectory)}${sep}`)) throw new Error(`the result log ${options.resultsFile} is inside the work directory: a result log is only ever added to`);
  const role = config.roles.find((candidate) => candidate.name === options.agent.role);
  if (role === undefined) throw new Error(`agent "${options.agent.name}" uses role "${options.agent.role}", which the configuration does not define`);
  if (role.model.provider !== options.agent.vendor) throw new Error(`agent "${options.agent.name}" calls the ${options.agent.vendor} route, and role "${role.name}" uses a ${role.model.provider} model`);
  mkdirSync(options.workDirectory, { recursive: true });

  const shared = {
    version: 1 as const,
    commit: `agent:${options.agent.name}`,
    harnessCommit: options.harnessCommit,
    configHash: createHash('sha256').update(options.configText).digest('hex'),
    model: `${role.model.provider}/${role.model.model}`,
    provider: options.provider,
    runs: count(options.runs),
    budget,
  };
  const records: ResultRecord[] = [];
  let spent = 0;
  for (const task of options.tasks) {
    for (let run = 1; run <= options.runs; run++) {
      if (spent >= budget) return { kind: 'BudgetExhausted', records, spent: microUsd(spent), budget };
      const label = `${task.definition.id}-${arm.value}-${run}`;
      const runDirectory = join(options.workDirectory, label);
      const project = join(runDirectory, 'project');
      const session = join(runDirectory, 'session');
      const edge = join(runDirectory, 'egress');
      const home = join(runDirectory, 'home');
      const cwd = join(runDirectory, 'agent');
      for (const directory of [project, edge, home, cwd]) mkdirSync(directory, { recursive: true });
      for (const [path, content] of task.start) {
        const file = join(project, ...path.split('/'));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
      const runConfig = baselineConfig(options.configText, options.agent.role, task, budget - spent);
      const configFile = join(runDirectory, 'config.json');
      writeFileSync(configFile, runConfig);
      const mcpConfig = join(runDirectory, 'mcp.json');
      writeFileSync(
        mcpConfig,
        `${JSON.stringify({ mcpServers: { fwa: { type: 'stdio', command: options.mcp.command, args: [...options.mcp.args, 'mcp', 'serve', '--config', configFile, '--role', options.agent.role, '--dir', session, '--project', project] } } }, null, 2)}\n`,
      );
      const token = randomBytes(24).toString('hex');
      const proxy = await startProxy(options, configFile, edge, token, options.agent.role);
      const values = new Map([
        ['prompt', task.definition.prompt],
        ['mcpConfig', mcpConfig],
        ['egressUrl', `${proxy.url}/${options.agent.vendor}`],
        ['egressToken', token],
        ['model', role.model.model],
        ['home', home],
        ['task', task.definition.id],
      ]);
      const fill = (text: string): string => {
        const filled = fillPlaceholders(text, values);
        if (!filled.ok) throw new Error(`agent "${options.agent.name}": ${filled.error}`);
        return filled.value;
      };
      const environment: { [name: string]: string } = { PATH: options.path };
      for (const variable of options.agent.environment) environment[variable.name] = fill(variable.value);
      const began = options.now();
      let ended: AgentEnd;
      try {
        ended = await runAgent(fill(options.agent.command), options.agent.args.map(fill), environment, cwd, task.definition.limits.wallMsPerPrompt, task.definition.limits.tokens, edge);
      } finally {
        await proxy.close();
      }
      const wallMs = millis(Math.max(0, options.now() - began));
      const used = ledgerUsage(edge);
      const measured = { usage: used.usage, spend: used.spend, decisions: { calls: 0, inputTokens: 0, outputTokens: 0, spend: microUsd(0) }, wallMs };

      let outcome: Outcome;
      let measures: RunMeasures;
      const failedRun = (detail: string): Outcome => ({ kind: 'Failed', reasons: [{ kind: 'RunFailed', detail } satisfies FailureReason] });
      if (!existsSync(join(session, 'session.sqlite'))) {
        outcome = failedRun(`the agent never started the served tools: ${ended.output.slice(-500)}`);
        measures = withMeasured(ZERO_MEASURES, measured);
      } else if (ended.kind === 'Killed') {
        outcome = failedRun(ended.why);
        measures = withMeasured(ZERO_MEASURES, measured);
      } else if (ended.code !== 0) {
        outcome = failedRun(`the agent's process ended with exit code ${ended.code === null ? 'none (a signal)' : ended.code}: ${ended.output.slice(-500)}`);
        measures = withMeasured(ZERO_MEASURES, measured);
      } else {
        const graded = await gradeSession({ host: options.host, directory: session, configText: runConfig, task: task.session, judge: noJudge, measured });
        outcome = decideOutcome(graded.results);
        measures = graded.measures;
      }
      const made: ResultRecord = {
        ...shared,
        set: task.set,
        layer: 'Tasks',
        task: task.definition.id,
        arm: arm.value,
        run: count(run),
        outcome,
        usage: measures.usage,
        spend: measures.spend,
        graderUsage: NO_USAGE,
        graderSpend: microUsd(0),
        wallMs: measures.wallMs,
        modelTurns: count(used.calls),
        toolCalls: measures.toolCalls,
        boundsReached: measures.boundsReached,
        decisions: none,
        at: millis(options.now()),
      };
      appendResult(options.resultsFile, made);
      records.push(made);
      spent += made.spend;
      const reasons = outcome.kind === 'Solved' ? '' : task.set === 'held-out' ? `: ${outcome.reasons.length} reason(s), in the result log` : `: ${outcome.reasons.map((reason) => (reason.kind === 'GraderFailed' ? `${reason.grader} (${reason.detail})` : reason.detail)).join('; ')}`;
      options.progress(`${task.definition.id} [${arm.value}] run ${run} of ${options.runs}: ${outcome.kind}${reasons}`);
      if (spent > budget) return { kind: 'BudgetExhausted', records, spent: microUsd(spent), budget };
    }
  }
  return { kind: 'Finished', records, spent: microUsd(spent) };
}

/** `bench baseline`: the estimate, the budget's gate, then the runs, then the report. */
export async function baselineCommand(args: readonly string[], command: CommandHost): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { config: { type: 'string' }, agent: { type: 'string' }, set: { type: 'string' }, tasks: { type: 'string' }, runs: { type: 'string' }, results: { type: 'string' }, work: { type: 'string' } },
  });
  const { text: configText, config } = configFile(required(values, 'config'));
  const agentFile = required(values, 'agent');
  const parsed = parseJson(agentDefinition, readFileSync(agentFile, 'utf8'));
  if (!parsed.ok) throw new Error(`${agentFile} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
  const agent = parsed.value;
  const bench = loadCodingBench(codingDirectory(command.repository));
  const tasks = chosenTasks(bench, required(values, 'tasks'), chosen(required(values, 'set'), TASK_SETS, 'set'));
  const runsText = required(values, 'runs');
  if (runsText !== 'configured' && !/^[1-9][0-9]{0,5}$/.test(runsText)) throw new Error('--runs is "configured" or a whole number of at least 1');
  const runs = runsText === 'configured' ? config.evaluation.runs : Number(runsText);
  const arm = agentArm(agent.name);
  if (!arm.ok) throw new Error(arm.error);

  const { made, models } = planRuns(configText, tasks, [{ name: arm.value, changes: [] }], runs, { role: agent.role });
  command.print(renderEstimate(made, models.join(', ')));
  const allowed = withinBudget(made);
  command.print(allowed.ok ? `OK: ${allowed.value}.` : `REFUSED: ${allowed.error}.`);
  if (!allowed.ok) return EXIT.rejected;

  const path = command.environment['PATH'];
  if (path === undefined || path === '') throw new Error("PATH is not set: the agent is given the harness's PATH, and nothing else");
  // The proxy holds the vendor key: it is given the configuration's key variables, and the agent none of them.
  const egressEnvironment: { [name: string]: string } = { PATH: path };
  for (const secret of config.secrets.names) {
    const value = command.environment[secret.variable];
    if (value === undefined || value === '') throw new Error(`the proxy needs the vendor key: ${secret.variable} is not set`);
    egressEnvironment[secret.variable] = value;
  }
  const cli = join(command.repository, 'packages/hosts/host-node/src/cli/cli.ts');
  const fwa = command.launch(cli, [], '', '', []);
  const resultsFile = resolve(required(values, 'results'));
  const end = await runBaseline({
    host: command.host,
    agent,
    egress: fwa,
    egressEnvironment,
    mcp: fwa,
    path,
    harnessCommit: command.revision(command.repository),
    configText,
    runs,
    tasks,
    resultsFile,
    workDirectory: resolve(required(values, 'work')),
    provider: 'Live',
    now: command.now,
    progress: command.print,
  });
  command.print('');
  command.print(benchReport(bench, end.records, benchArms(command.repository)));
  if (end.kind === 'BudgetExhausted') {
    command.print(`FAILED: the evaluation's spending budget is exhausted (${end.spent} of ${end.budget} micro-dollars). The records made so far are in ${resultsFile}.`);
    return EXIT.failed;
  }
  return isNonEmpty(end.records) ? EXIT.ok : EXIT.failed;
}
