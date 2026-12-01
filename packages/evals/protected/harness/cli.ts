// The evaluation commands. Every option is required and none has a default
// (principle 3): an evaluation that is not fully said is not run.
//
//   run      runs part of the suite and appends one record per run to a result log
//   compare  applies the acceptance rule (17.3) to two result logs
//   report   prints cost per solved task by arm (22.9, MA16) from a result log
//   summary  writes the summary of failures on development tasks the agent may read (X12)
//   verdict  writes the verdict a proposal reads, from two result logs (18.3)
//   proposal evaluates one proposed change against its base on this machine (18.3)

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isNonEmpty } from '@fwa/core';
import type { NonEmptyArray } from '@fwa/core';
import { nodeToolRegistry } from '@fwa/host-node';
import type { RuntimeHost } from '@fwa/host-node';
import { describeConfigError, parseConfig } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/runtime';
import { LAYERS, METRICS, armReport, count, decideAcceptance, describeDecision, failureSummary, renderArmReport, renderTotals, summariseFailures } from '../pure/index.ts';
import type { Layer, Metric, TaskSet } from '../pure/index.ts';
import { proposalCommand, verdictCommand } from './proposal.ts';
import { readResults } from './results.ts';
import { allArms, runEvaluation } from './run.ts';
import type { AgentUser, DriverEnvironment, Launcher } from './run.ts';
import { loadSuite, repositorySuite } from './suite.ts';

/** What the entry point of a runtime gives the commands. */
export interface CommandHost {
  readonly host: RuntimeHost;
  /** Starts a module on this runtime. */
  readonly launch: Launcher;
  /** The repository this harness is part of. */
  readonly repository: string;
  /**
   * What a checkout is of: its commit, with `-dirty` after it when the working
   * tree differs from that commit. It throws for a directory that is no checkout:
   * a result must name what it is a result of. It is asked of the harness's own
   * checkout, and of the candidate's only when the command says `--candidate-commit git`:
   * a version control command run in a directory someone else wrote can be made to run their code.
   */
  readonly revision: (repository: string) => string;
  readonly environment: { readonly [name: string]: string | undefined };
  readonly fetch: typeof fetch;
  /** The vendors' adapters, for live runs. */
  readonly providers: readonly ModelProvider[];
  readonly now: () => number;
  readonly print: (line: string) => void;
}

/** How a command ended, as its exit code. */
export const EXIT = { ok: 0, failed: 1, rejected: 2 } as const;

function required(values: { readonly [name: string]: string | boolean | undefined }, name: string): string {
  const value = values[name];
  if (typeof value !== 'string' || value === '') throw new Error(`--${name} is required`);
  return value;
}

function chosen<T extends string>(text: string, all: NonEmptyArray<T>, what: string): NonEmptyArray<T> {
  if (text === 'all') return all;
  const picked: T[] = [];
  for (const part of text.split(',')) {
    const found = all.find((candidate) => candidate === part);
    if (found === undefined) throw new Error(`${what} "${part}" is not one of ${all.join(', ')}, or "all"`);
    picked.push(found);
  }
  if (!isNonEmpty(picked)) throw new Error(`no ${what} was named`);
  return picked;
}

const SETS: NonEmptyArray<TaskSet> = ['dev', 'held-out'];

async function run(args: readonly string[], command: CommandHost): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      config: { type: 'string' },
      provider: { type: 'string' },
      set: { type: 'string' },
      layer: { type: 'string' },
      arm: { type: 'string' },
      runs: { type: 'string' },
      results: { type: 'string' },
      work: { type: 'string' },
      candidate: { type: 'string' },
      'candidate-commit': { type: 'string' },
      isolation: { type: 'string' },
    },
  });
  const configFile = required(values, 'config');
  const configText = readFileSync(configFile, 'utf8');
  const parsed = parseConfig(configText, nodeToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(`${configFile}: ${describeConfigError(parsed.error)}`);
  const suite = loadSuite(repositorySuite(command.repository));

  // `configured` is the configuration's run count. A number is for looking at the suite: the acceptance rule still asks for the configured count.
  const runsText = required(values, 'runs');
  if (runsText !== 'configured' && !/^[1-9][0-9]{0,5}$/.test(runsText)) throw new Error('--runs is "configured" or a whole number of at least 1');
  const runs = runsText === 'configured' ? parsed.value.evaluation.runs : count(Number(runsText));

  const provider = required(values, 'provider');
  if (provider !== 'scripted' && provider !== 'live') throw new Error('--provider is "scripted" or "live"');
  // Who the agent's process runs as. `none`: this user. `user:<name>`: another user, through sudo.
  const isolation = required(values, 'isolation');
  const user = /^user:([a-z_][a-z0-9_-]*)$/.exec(isolation)?.[1];
  if (isolation !== 'none' && user === undefined) throw new Error('--isolation is "none" or "user:<name>"');
  const agentUser: AgentUser = user === undefined ? { kind: 'SameUser' } : { kind: 'OtherUser', name: user };
  const driverEnvironment: DriverEnvironment = provider === 'live' ? { kind: 'Only', variables: { PATH: command.environment['PATH'] ?? '' } } : { kind: 'Inherit' };

  const candidate = resolve(required(values, 'candidate'));
  // `git`: ask the candidate's checkout, which is right only for a checkout this user made. Otherwise the commit id itself.
  const commitText = required(values, 'candidate-commit');
  if (commitText !== 'git' && !/^[0-9a-f]{40}$/.test(commitText)) throw new Error('--candidate-commit is "git" or a full commit id of 40 hexadecimal digits');
  const armText = required(values, 'arm');
  const armNames = armText === 'all' ? allArms(suite) : armText.split(',');
  if (!isNonEmpty(armNames)) throw new Error('no arm was named');
  const resultsFile = required(values, 'results');
  const end = await runEvaluation({
    host: command.host,
    launch: command.launch,
    driverEnvironment,
    agentUser,
    driverModule: join(candidate, 'packages/evals/src/drivers/eval-driver.ts'),
    replayModule: join(candidate, 'packages/evals/src/drivers/replay-driver.ts'),
    commit: commitText === 'git' ? command.revision(candidate) : commitText,
    harnessCommit: command.revision(command.repository),
    configText,
    runs,
    suite,
    selection: { sets: chosen(required(values, 'set'), SETS, 'set'), layers: chosen<Layer>(required(values, 'layer'), LAYERS, 'layer'), arms: armNames },
    resultsFile,
    workDirectory: resolve(required(values, 'work')),
    provider: provider === 'scripted' ? { kind: 'Scripted' } : { kind: 'Live', access: { environment: command.environment, fetch: command.fetch, providers: command.providers } },
    now: command.now,
    progress: command.print,
  });

  command.print('');
  command.print(renderArmReport(armReport(end.records, suite.arms)));
  command.print(renderTotals(end.records));
  if (end.kind === 'BudgetExhausted') {
    command.print(`FAILED: the evaluation's spending budget is exhausted (${end.spent} of ${end.budget} micro-dollars). The records made so far are in ${resultsFile}.`);
    return EXIT.failed;
  }
  // A scripted reference run is the suite's own test: one that is not solved means the suite or the agent is broken.
  if (provider === 'scripted' && end.records.some((record) => record.outcome.kind !== 'Solved')) {
    command.print('FAILED: a scripted reference run was not solved.');
    return EXIT.failed;
  }
  return EXIT.ok;
}

function compare(args: readonly string[], command: CommandHost): number {
  const { values } = parseArgs({ args: [...args], options: { config: { type: 'string' }, baseline: { type: 'string' }, candidate: { type: 'string' }, target: { type: 'string' } } });
  const configFile = required(values, 'config');
  const parsed = parseConfig(readFileSync(configFile, 'utf8'), nodeToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(`${configFile}: ${describeConfigError(parsed.error)}`);
  const targetText = required(values, 'target');
  const target: Metric | undefined = METRICS.find((metric) => metric === targetText);
  if (target === undefined) throw new Error(`--target is one of ${METRICS.join(', ')}`);
  const baseline = readResults(required(values, 'baseline'));
  const candidate = readResults(required(values, 'candidate'));
  const decision = decideAcceptance({ baseline, candidate, target, settings: parsed.value.evaluation });
  if ([...baseline, ...candidate].some((record) => record.provider === 'Scripted')) command.print('Note: these results include scripted runs. Their numbers are those of the scripts, not measurements of a model.');
  command.print(describeDecision(decision));
  return decision.kind === 'Accepted' ? EXIT.ok : EXIT.rejected;
}

function report(args: readonly string[], command: CommandHost): number {
  const { values } = parseArgs({ args: [...args], options: { results: { type: 'string' } } });
  const records = readResults(required(values, 'results'));
  command.print(renderArmReport(armReport(records, loadSuite(repositorySuite(command.repository)).arms)));
  command.print(renderTotals(records));
  return EXIT.ok;
}

function summary(args: readonly string[], command: CommandHost): number {
  const { values } = parseArgs({ args: [...args], options: { results: { type: 'string' }, out: { type: 'string' } } });
  const results = required(values, 'results');
  const out = required(values, 'out');
  // The summary replaces its file, and a result log is never replaced.
  if (resolve(out) === resolve(results)) throw new Error('--out names the result log itself: a result log is only ever added to');
  const made = summariseFailures(readResults(results));
  if (made.kind === 'None') throw new Error('the result log holds no run of a development task');
  writeFileSync(out, `${failureSummary.encode(made.value)}\n`);
  command.print(`wrote ${out}: ${made.value.tasks.length} development task(s) by arm, ${made.value.tasks.filter((task) => task.solved < task.runs).length} with a failed run`);
  return EXIT.ok;
}

export async function main(argv: readonly string[], command: CommandHost): Promise<number> {
  const [name, ...rest] = argv;
  switch (name) {
    case 'run':
      return run(rest, command);
    case 'compare':
      return compare(rest, command);
    case 'report':
      return report(rest, command);
    case 'summary':
      return summary(rest, command);
    case 'verdict':
      return verdictCommand(rest, command);
    case 'proposal':
      return proposalCommand(rest, command);
    default:
      throw new Error('usage: <run | compare | report | summary | verdict | proposal> <options>; see packages/evals/protected/README.md');
  }
}
