// Reports over result records: cost per solved task by arm (22.9, MA16), and
// the summary of failures on development tasks that the agent may read (X12).
// The numbers of a scripted run are those of its script. They show that the
// suite works; they are not measurements of a model, and every report says so.

import { none, some, usageTotal } from '@fwa/core';
import type { Option } from '@fwa/core';
import { count } from './grade.ts';
import type { ArmSet, FailureSummary, ResultRecord } from './types.ts';

export interface ArmTotals {
  readonly arm: string;
  readonly runs: number;
  readonly solved: number;
  /** Micro-dollars over every run of the arm, failed ones included. */
  readonly spend: number;
  readonly tokens: number;
  readonly toolCalls: number;
  readonly wallMs: number;
  /** Micro-dollars per solved task, rounded up; none when no run was solved. */
  readonly costPerSolved: Option<number>;
  readonly tokensPerSolved: Option<number>;
  readonly toolCallsPerSolved: Option<number>;
}

export interface ComparisonReport {
  readonly name: string;
  readonly requirement: string;
  /** The tasks every arm of the comparison has results for. Only these are counted. */
  readonly tasks: readonly string[];
  readonly arms: readonly ArmTotals[];
}

export interface ArmReport {
  /** `Scripted` when any record came from a scripted run: the numbers are then not measurements. */
  readonly provider: 'Scripted' | 'Live';
  readonly comparisons: readonly ComparisonReport[];
}

function perSolved(total: number, solved: number): Option<number> {
  return solved === 0 ? none : some(Math.ceil(total / solved));
}

export function armTotals(arm: string, records: readonly ResultRecord[]): ArmTotals {
  const solved = records.filter((record) => record.outcome.kind === 'Solved').length;
  const sum = (of: (record: ResultRecord) => number): number => records.reduce((total, record) => total + of(record), 0);
  const spend = sum((record) => record.spend);
  const tokens = sum((record) => usageTotal(record.usage));
  const toolCalls = sum((record) => record.toolCalls);
  return {
    arm,
    runs: records.length,
    solved,
    spend,
    tokens,
    toolCalls,
    wallMs: sum((record) => record.wallMs),
    costPerSolved: perSolved(spend, solved),
    tokensPerSolved: perSolved(tokens, solved),
    toolCallsPerSolved: perSolved(toolCalls, solved),
  };
}

/**
 * Cost per solved task for each comparison's arms, over the tasks all of its
 * arms ran: an arm is not made to look cheaper by having skipped a task.
 */
export function armReport(records: readonly ResultRecord[], arms: ArmSet): ArmReport {
  const comparisons = arms.comparisons.map((comparison): ComparisonReport => {
    const tasksOf = (arm: string): string[] => records.filter((record) => record.arm === arm).map((record) => record.task);
    const tasks = tasksOf(comparison.arms[0])
      .filter((task, index, all) => all.indexOf(task) === index)
      .filter((task) => comparison.arms.every((arm) => tasksOf(arm).includes(task)))
      .sort();
    return {
      name: comparison.name,
      requirement: comparison.requirement,
      tasks,
      arms: comparison.arms.map((arm) =>
        armTotals(
          arm,
          records.filter((record) => record.arm === arm && tasks.includes(record.task)),
        ),
      ),
    };
  });
  return { provider: records.some((record) => record.provider === 'Scripted') ? 'Scripted' : 'Live', comparisons };
}

export const SCRIPTED_NOTE =
  'These runs used scripted reference replies. The tokens, money and time below are those of the scripts and of this machine, not of a model: they show that the suite runs, and they measure nothing.';

const shown = (value: Option<number>): string => (value.kind === 'Some' ? String(value.value) : 'none solved');

export function renderArmReport(report: ArmReport): string {
  const lines: string[] = [];
  if (report.provider === 'Scripted') lines.push(SCRIPTED_NOTE, '');
  for (const comparison of report.comparisons) {
    if (comparison.tasks.length === 0) {
      lines.push(`${comparison.name} (${comparison.requirement}): no task was run under every arm of this comparison`);
      continue;
    }
    lines.push(`${comparison.name} (${comparison.requirement}), over ${comparison.tasks.length} task(s): ${comparison.tasks.join(', ') || 'none'}`);
    for (const arm of comparison.arms) {
      lines.push(
        `  ${arm.arm}: solved ${arm.solved} of ${arm.runs}; micro-dollars per solved task ${shown(arm.costPerSolved)}; tokens per solved task ${shown(arm.tokensPerSolved)}; tool calls per solved task ${shown(arm.toolCallsPerSolved)}`,
      );
    }
  }
  return lines.join('\n');
}

/** A one-line count of a set of records, for the end of a run. */
export function renderTotals(records: readonly ResultRecord[]): string {
  const totals = armTotals('all', records);
  const graders = records.reduce((total, record) => total + record.graderSpend, 0);
  return `${totals.solved} of ${totals.runs} run(s) solved; ${totals.spend} micro-dollars by the agent and ${graders} by graders; ${totals.tokens} tokens`;
}

/**
 * What the agent may read of its failures (X12): for each development task
 * and arm, how many runs were solved and which graders failed, by name. No
 * grader's expectation, no detail of a failure and nothing of a held-out task.
 */
export function summariseFailures(records: readonly ResultRecord[]): Option<FailureSummary> {
  const dev = records.filter((record) => record.set === 'dev');
  const first = dev[0];
  if (first === undefined) return none;
  const keyOf = (record: ResultRecord): string => `${record.task} ${record.arm}`;
  const leaders = dev.filter((record, index) => dev.findIndex((other) => keyOf(other) === keyOf(record)) === index);
  const tasks = leaders.map((leader) => {
    const group = dev.filter((record) => keyOf(record) === keyOf(leader));
    const failed: string[] = [];
    for (const record of group) {
      if (record.outcome.kind !== 'Failed') continue;
      for (const reason of record.outcome.reasons) {
        const name = reason.kind === 'GraderFailed' ? reason.grader : reason.kind === 'RunFailed' ? 'run' : 'replay';
        if (!failed.includes(name)) failed.push(name);
      }
    }
    return { task: leader.task, arm: leader.arm, runs: count(group.length), solved: count(group.filter((record) => record.outcome.kind === 'Solved').length), failed };
  });
  return some({ commit: first.commit, configHash: first.configHash, model: first.model, provider: first.provider, tasks });
}
