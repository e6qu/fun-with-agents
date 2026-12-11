// The coding benchmark's commands (17.1). Every option is required and none
// has a default (principle 3), except `--dry-run`, which only ever makes a run
// spend less.
//
//   snapshot  fetches a repository at its pinned commit and writes its snapshot
//   verify    proves every chosen task: the reference solves it, and the starting state fails it
//   estimate  prints what a live run would cost, and whether the budget allows it
//   live      prints the estimate, refuses a run over the budget, then runs (or, with --dry-run, plays scripted replies)
//   baseline  runs another agent on the same tasks, with the same caps and graders (baseline.ts)
//   report    prints the report of one or more result logs, by task and by arm

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseJson } from '@fwa/codec';
import { isNonEmpty } from '@fwa/core';
import type { NonEmptyArray } from '@fwa/core';
import {
  applyConfigChanges,
  armReport,
  armSet,
  armsOf,
  codingRepositories,
  count,
  estimate,
  renderArmReport,
  renderCodingReport,
  renderEstimate,
  renderTotals,
  withinBudget,
} from '../pure/index.ts';
import type { Arm, ArmSet, Estimate, PlannedRuns, ResultRecord } from '../pure/index.ts';
import { baselineCommand } from './baseline.ts';
import type { CommandHost } from './cli.ts';
import { EXIT } from './cli.ts';
import { chosenTasks, codingDirectory, codingSuite, loadCodingBench, makeSnapshot } from './coding.ts';
import type { CodingBench, CodingTask, ScriptedPlay } from './coding.ts';
import { TASK_SETS, agentEnvironment, chosen, configFile, isolationOf, parsedConfig, required } from './options.ts';
import { readResults } from './results.ts';
import { runEvaluation } from './run.ts';
import type { DriverEnvironment, EvaluationEnd } from './run.ts';

/** The arms of the evaluation suite, which the benchmark shares. */
export function benchArms(repository: string): ArmSet {
  const file = join(repository, 'packages/evals/evals/protected/arms.json');
  const parsed = parseJson(armSet, readFileSync(file, 'utf8'));
  if (!parsed.ok) throw new Error(`${file} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}`);
  return parsed.value;
}

function armsNamed(arms: ArmSet, text: string): NonEmptyArray<Arm> {
  const picked = text.split(',').map((name) => {
    const found = arms.arms.find((arm) => arm.name === name);
    if (found === undefined) throw new Error(`there is no arm "${name}"; the arms are ${arms.arms.map((arm) => arm.name).join(', ')}`);
    // A coding task is a Python task: an arm that applies only to other types would not run, and would be estimated for nothing.
    if (found.appliesTo.kind === 'Types' && !found.appliesTo.types.includes('Python')) throw new Error(`arm "${name}" does not apply to the coding tasks, which are Python tasks`);
    return found;
  });
  if (!isNonEmpty(picked)) throw new Error('no arm was named');
  return picked;
}

/** The root role's model and prices under an arm: what the agent's calls are priced at. */
export function modelUnder(configText: string, changes: Arm['changes'], role: 'Root' | { readonly role: string }): { readonly name: string; readonly pricing: PlannedRuns['pricing'] } {
  const armed = applyConfigChanges(configText, changes);
  if (!armed.ok) throw new Error(armed.error);
  const config = parsedConfig(armed.value);
  const roleName = role === 'Root' ? config.rootRole : role.role;
  const found = config.roles.find((candidate) => candidate.name === roleName);
  if (found === undefined) throw new Error(`the configuration has no role "${roleName}"`);
  return { name: `${found.model.provider}/${found.model.model}`, pricing: found.model.pricing };
}

/** What a run of the chosen tasks under the chosen arms would cost, at the expected usage of each task and the configured prices. */
export function planRuns(configText: string, tasks: readonly CodingTask[], arms: readonly { readonly name: string; readonly changes: Arm['changes'] }[], runs: number, role: 'Root' | { readonly role: string }): { readonly made: Estimate; readonly models: readonly string[] } {
  const config = parsedConfig(configText);
  const budget = config.evaluation.spendBudget;
  const planned: PlannedRuns[] = [];
  const models: string[] = [];
  for (const arm of arms) {
    const model = modelUnder(configText, arm.changes, role);
    if (!models.includes(model.name)) models.push(model.name);
    for (const task of tasks) {
      planned.push({ task: task.definition.id, arm: arm.name, runs, expected: task.definition.expected, capPerRun: Math.min(task.definition.limits.spend, config.bounds.spendPerSession, budget), pricing: model.pricing });
    }
  }
  return { made: estimate(planned, budget), models };
}

/** The report of a set of records over the benchmark's tasks: by task, then each arm's totals, compared. */
export function benchReport(bench: CodingBench, records: readonly ResultRecord[], arms: ArmSet): string {
  const present = armsOf(records);
  const lines = [renderCodingReport(records, bench.tasks.map((task) => ({ id: task.definition.id, kind: task.definition.kind, repository: task.repository.name, set: task.set })))];
  if (isNonEmpty(present)) lines.push('', renderArmReport(armReport(records, { arms: arms.arms, comparisons: [{ name: 'coding', requirement: '17.1, the coding benchmark', arms: present }] })));
  lines.push(renderTotals(records));
  return lines.join('\n');
}

function runsOf(text: string, configured: number): number {
  if (text === 'configured') return configured;
  if (!/^[1-9][0-9]{0,5}$/.test(text)) throw new Error('--runs is "configured" or a whole number of at least 1');
  return Number(text);
}

/** What a dry run's scripted model does with each task: the reference on every other one, nothing on the rest. */
export function dryRunPlay(tasks: readonly CodingTask[]): (task: CodingTask) => ScriptedPlay {
  return (task) => (tasks.indexOf(task) % 2 === 0 ? 'Reference' : 'Idle');
}

interface BenchRun {
  readonly configText: string;
  readonly tasks: NonEmptyArray<CodingTask>;
  readonly arms: ArmSet;
  readonly armNames: NonEmptyArray<string>;
  readonly runs: number;
  readonly resultsFile: string;
  readonly workDirectory: string;
  readonly provider: { readonly kind: 'Scripted'; readonly play: (task: CodingTask) => ScriptedPlay } | { readonly kind: 'Live' };
  readonly driverEnvironment: DriverEnvironment;
  readonly agentUser: ReturnType<typeof isolationOf>;
}

/** Runs the chosen tasks through the evaluation runner, which enforces the budget and stops at it. */
export function runBench(command: CommandHost, run: BenchRun): Promise<EvaluationEnd> {
  return runEvaluation({
    host: command.host,
    launch: command.launch,
    driverEnvironment: run.driverEnvironment,
    agentUser: run.agentUser,
    driverModule: join(command.repository, 'packages/evals/evals/src/drivers/eval-driver.ts'),
    replayModule: join(command.repository, 'packages/evals/evals/src/drivers/replay-driver.ts'),
    commit: command.revision(command.repository),
    harnessCommit: command.revision(command.repository),
    configText: run.configText,
    runs: count(run.runs),
    suite: codingSuite(run.tasks, run.arms, run.provider.kind === 'Scripted' ? run.provider.play : () => 'Idle'),
    selection: { sets: TASK_SETS, layers: ['Tasks'], arms: run.armNames },
    resultsFile: run.resultsFile,
    workDirectory: run.workDirectory,
    provider: run.provider.kind === 'Scripted' ? { kind: 'Scripted' } : { kind: 'Live', access: { environment: command.environment, fetch: command.fetch, providers: command.providers } },
    now: command.now,
    progress: command.print,
  });
}

const RUN_OPTIONS = {
  config: { type: 'string' },
  set: { type: 'string' },
  tasks: { type: 'string' },
  arm: { type: 'string' },
  runs: { type: 'string' },
  results: { type: 'string' },
  work: { type: 'string' },
  isolation: { type: 'string' },
  'dry-run': { type: 'boolean' },
} as const;

function printEstimate(command: CommandHost, made: Estimate, models: readonly string[]): boolean {
  command.print(renderEstimate(made, models.join(', ')));
  const allowed = withinBudget(made);
  command.print(allowed.ok ? `OK: ${allowed.value}.` : `REFUSED: ${allowed.error}.`);
  return allowed.ok;
}

async function live(args: readonly string[], command: CommandHost): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: RUN_OPTIONS });
  const { text: configText, config } = configFile(required(values, 'config'));
  const bench = loadCodingBench(codingDirectory(command.repository));
  const tasks = chosenTasks(bench, required(values, 'tasks'), chosen(required(values, 'set'), TASK_SETS, 'set'));
  const arms = benchArms(command.repository);
  const picked = armsNamed(arms, required(values, 'arm'));
  const runs = runsOf(required(values, 'runs'), config.evaluation.runs);
  const dryRun = values['dry-run'] === true;

  // The estimate is of the live run, dry or not: a dry run proves the command the owner will run, gate included.
  const { made, models } = planRuns(configText, tasks, picked, runs, 'Root');
  if (!printEstimate(command, made, models)) return EXIT.rejected;

  const resultsFile = resolve(required(values, 'results'));
  const workDirectory = resolve(required(values, 'work'));
  const agentUser = isolationOf(required(values, 'isolation'));
  const armNames = picked.map((arm) => arm.name);
  if (!isNonEmpty(armNames)) throw new Error('no arm was named');
  const play = dryRunPlay(tasks);
  if (dryRun) command.print(`Dry run: a scripted model applies the reference to ${tasks.filter((task) => play(task) === 'Reference').length} task(s) and changes nothing in ${tasks.filter((task) => play(task) === 'Idle').length}; no model is called and nothing is spent.`);
  const end = await runBench(command, {
    configText,
    tasks,
    arms,
    armNames,
    runs,
    resultsFile,
    workDirectory,
    provider: dryRun ? { kind: 'Scripted', play } : { kind: 'Live' },
    driverEnvironment: dryRun ? { kind: 'Inherit' } : agentEnvironment(command.environment),
    agentUser,
  });
  command.print('');
  command.print(benchReport(bench, end.records, arms));
  if (end.kind === 'BudgetExhausted') {
    command.print(`FAILED: the evaluation's spending budget is exhausted (${end.spent} of ${end.budget} micro-dollars). The records made so far are in ${resultsFile}.`);
    return EXIT.failed;
  }
  if (dryRun) {
    // A dry run knows what each run must come to: the reference solves its task, and changing nothing solves none.
    const wrong = end.records.filter((record) => {
      const task = tasks.find((candidate) => candidate.definition.id === record.task);
      return task === undefined || (play(task) === 'Reference') !== (record.outcome.kind === 'Solved');
    });
    for (const record of wrong) command.print(`FAILED: ${record.task} [${record.arm}] run ${record.run} came to ${record.outcome.kind}, which its script does not`);
    if (wrong.length > 0 || end.records.length !== tasks.length * picked.length * runs) return EXIT.failed;
    command.print(`Dry run passed: ${end.records.length} run(s) graded as their scripts should be. The results are in ${resultsFile}.`);
  }
  return EXIT.ok;
}

function estimateCommand(args: readonly string[], command: CommandHost): number {
  const { values } = parseArgs({ args: [...args], options: { config: { type: 'string' }, set: { type: 'string' }, tasks: { type: 'string' }, arm: { type: 'string' }, runs: { type: 'string' } } });
  const { text: configText, config } = configFile(required(values, 'config'));
  const bench = loadCodingBench(codingDirectory(command.repository));
  const tasks = chosenTasks(bench, required(values, 'tasks'), chosen(required(values, 'set'), TASK_SETS, 'set'));
  const picked = armsNamed(benchArms(command.repository), required(values, 'arm'));
  const { made, models } = planRuns(configText, tasks, picked, runsOf(required(values, 'runs'), config.evaluation.runs), 'Root');
  return printEstimate(command, made, models) ? EXIT.ok : EXIT.rejected;
}

/**
 * Proves the chosen tasks in the sandbox, with the scripted model: the
 * reference run must pass every check, and a run that changes nothing must
 * fail the task's own checks (its hidden tests, or its structural check).
 */
async function verify(args: readonly string[], command: CommandHost): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { config: { type: 'string' }, set: { type: 'string' }, tasks: { type: 'string' }, out: { type: 'string' } } });
  const { text: configText } = configFile(required(values, 'config'));
  const bench = loadCodingBench(codingDirectory(command.repository));
  const tasks = chosenTasks(bench, required(values, 'tasks'), chosen(required(values, 'set'), TASK_SETS, 'set'));
  const out = resolve(required(values, 'out'));
  if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`${out} is not empty`);
  const arms = benchArms(command.repository);
  let failed = 0;
  for (const play of ['Reference', 'Idle'] as const) {
    const label = play === 'Reference' ? 'reference' : 'start';
    command.print(`--- the ${label === 'reference' ? 'reference solution' : 'starting state'} of each task`);
    const end = await runBench(command, {
      configText,
      tasks,
      arms,
      armNames: ['baseline'],
      runs: 1,
      resultsFile: join(out, `${label}.jsonl`),
      workDirectory: join(out, `work-${label}`),
      provider: { kind: 'Scripted', play: () => play },
      driverEnvironment: { kind: 'Inherit' },
      agentUser: { kind: 'SameUser' },
    });
    for (const task of tasks) {
      const record = end.records.find((candidate) => candidate.task === task.definition.id);
      if (record === undefined) {
        command.print(`FAILED: ${task.definition.id} was not run`);
        failed++;
        continue;
      }
      const failing = record.outcome.kind === 'Failed' ? record.outcome.reasons.map((reason) => (reason.kind === 'GraderFailed' ? reason.grader : `run: ${reason.detail}`)) : [];
      const own = task.definition.checks.filter((check) => check.kind === 'HiddenTests' || check.kind === 'Script').map((check) => check.name);
      const right = play === 'Reference' ? failing.length === 0 : own.length > 0 && own.every((name) => failing.includes(name)) && !failing.some((name) => name.startsWith('run:'));
      if (!right) failed++;
      command.print(`${right ? 'ok' : 'FAILED'}: ${task.definition.id} at its ${label}: ${failing.length === 0 ? 'every check passed' : `failed ${failing.join(', ')}`}`);
    }
  }
  command.print(failed === 0 ? `Verified ${tasks.length} task(s): each reference passes every check, and each starting state fails its own.` : `FAILED: ${failed} check(s) of the verification did not hold.`);
  return failed === 0 ? EXIT.ok : EXIT.failed;
}

async function snapshotCommand(args: readonly string[], command: CommandHost): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { repository: { type: 'string' } } });
  const directory = codingDirectory(command.repository);
  const listed = parseJson(codingRepositories, readFileSync(join(directory, 'repositories.json'), 'utf8'));
  if (!listed.ok) throw new Error(`repositories.json does not parse at ${listed.error.path}`);
  const name = required(values, 'repository');
  const chosenOnes = name === 'all' ? listed.value.repositories : listed.value.repositories.filter((repository) => repository.name === name);
  if (chosenOnes.length === 0) throw new Error(`repositories.json defines no repository "${name}"`);
  for (const repository of chosenOnes) {
    const made = await makeSnapshot(directory, repository, command.fetch);
    command.print(`wrote ${made.file}: ${made.files} file(s) of ${repository.github} at ${repository.commit}`);
  }
  return EXIT.ok;
}

function reportCommand(args: readonly string[], command: CommandHost): number {
  const { values } = parseArgs({ args: [...args], options: { results: { type: 'string' } } });
  const records = required(values, 'results')
    .split(',')
    .flatMap((file) => readResults(file));
  command.print(benchReport(loadCodingBench(codingDirectory(command.repository)), records, benchArms(command.repository)));
  return EXIT.ok;
}

export async function benchMain(argv: readonly string[], command: CommandHost): Promise<number> {
  const [name, ...rest] = argv;
  switch (name) {
    case 'live':
      return live(rest, command);
    case 'estimate':
      return estimateCommand(rest, command);
    case 'verify':
      return verify(rest, command);
    case 'baseline':
      return baselineCommand(rest, command);
    case 'snapshot':
      return snapshotCommand(rest, command);
    case 'report':
      return reportCommand(rest, command);
    default:
      throw new Error('usage: <live | estimate | verify | baseline | snapshot | report> <options>; see docs/USAGE.md, "The coding benchmark"');
  }
}
