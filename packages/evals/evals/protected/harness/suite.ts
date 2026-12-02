// Where the suite lives and how it is read. Every file is parsed by its codec;
// a file that does not parse stops the load with its name and the path inside it.

import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fields, nonEmptyList, parseJson, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { NonEmptyArray } from '@fwa/core';
import { driverScript } from '../../src/drivers/driver-request.ts';
import type { DriverScript } from '../../src/drivers/driver-request.ts';
import { armSet, regressionCase, taskGraders, taskStatement } from '../pure/index.ts';
import type { Arm, ArmSet, Grader, RegressionCase, TaskSet, TaskStatement } from '../pure/index.ts';

/** The directories and the file a suite is read from. */
export interface SuiteLocation {
  /** Development task statements. The one part of the suite the agent may read (X12). */
  readonly devTasks: string;
  readonly heldOutTasks: string;
  /** The graders of every task, development and held-out. */
  readonly graders: string;
  /** Scripted reference runs. */
  readonly reference: string;
  readonly regression: string;
  readonly arms: string;
}

/** The suite of a checkout. Everything but the development statements is under the protected location. */
export function repositorySuite(repository: string): SuiteLocation {
  const guarded = join(repository, 'packages/evals/evals/protected');
  return {
    devTasks: join(repository, 'packages/evals/evals/tasks/dev'),
    heldOutTasks: join(guarded, 'held-out'),
    graders: join(guarded, 'graders'),
    reference: join(guarded, 'reference'),
    regression: join(guarded, 'regression'),
    arms: join(guarded, 'arms.json'),
  };
}

/** A task that runs a session: what the agent is given, and how the outcome is graded. */
export interface SessionTask {
  readonly set: TaskSet;
  readonly statement: TaskStatement;
  readonly graders: NonEmptyArray<Grader>;
}

/** One scripted reference run of a task: the replies, the arms it stands for, and what a scripted judge answers. */
export interface ReferenceRun {
  readonly arms: NonEmptyArray<string>;
  readonly script: DriverScript;
  /** The reply of the scripted judge to every model-judged grader. */
  readonly judge: string;
}

export interface Reference {
  readonly task: string;
  readonly runs: NonEmptyArray<ReferenceRun>;
}

export const reference: Codec<Reference> = fields<Reference>({
  task: string,
  runs: nonEmptyList(fields<ReferenceRun>({ arms: nonEmptyList(string), script: driverScript, judge: string })),
});

export interface Suite {
  readonly tasks: readonly SessionTask[];
  readonly cases: readonly RegressionCase[];
  readonly arms: ArmSet;
  readonly references: readonly Reference[];
}

function read<T>(codec: Codec<T>, file: string): T {
  const parsed = parseJson(codec, readFileSync(file, 'utf8'));
  if (!parsed.ok) throw new Error(`${file} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
  return parsed.value;
}

function readAll<T>(codec: Codec<T>, directory: string, idOf: (value: T) => string): T[] {
  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort();
  return files.map((name) => {
    const value = read(codec, join(directory, name));
    // A file is found by its name: one whose content names something else would be graded as the wrong task.
    if (`${idOf(value)}.json` !== name) throw new Error(`${join(directory, name)} holds "${idOf(value)}"; a file is named after what it holds`);
    return value;
  });
}

export function loadSuite(location: SuiteLocation): Suite {
  const graders = readAll(taskGraders, location.graders, (value) => value.task);
  const statements: { set: TaskSet; statement: TaskStatement }[] = [
    ...readAll(taskStatement, location.devTasks, (value) => value.id).map((statement) => ({ set: 'dev' as const, statement })),
    ...readAll(taskStatement, location.heldOutTasks, (value) => value.id).map((statement) => ({ set: 'held-out' as const, statement })),
  ];
  const tasks = statements.map(({ set, statement }): SessionTask => {
    if (statements.filter((other) => other.statement.id === statement.id).length > 1) throw new Error(`task "${statement.id}" is defined twice`);
    const found = graders.find((entry) => entry.task === statement.id);
    if (found === undefined) throw new Error(`task "${statement.id}" has no graders in ${location.graders}`);
    return { set, statement, graders: found.graders };
  });
  for (const entry of graders) {
    if (!tasks.some((task) => task.statement.id === entry.task)) throw new Error(`${join(location.graders, `${entry.task}.json`)} grades a task that does not exist`);
  }
  const arms = read(armSet, location.arms);
  for (const comparison of arms.comparisons) {
    for (const name of comparison.arms) if (!arms.arms.some((arm) => arm.name === name)) throw new Error(`${basename(location.arms)}: comparison "${comparison.name}" names arm "${name}", which is not defined`);
  }
  const references = readAll(reference, location.reference, (value) => value.task);
  for (const entry of references) {
    if (!tasks.some((task) => task.statement.id === entry.task)) throw new Error(`${join(location.reference, `${entry.task}.json`)} is a reference run of a task that does not exist`);
    for (const run of entry.runs) for (const name of run.arms) if (!arms.arms.some((arm) => arm.name === name)) throw new Error(`reference run of "${entry.task}" names arm "${name}", which is not defined`);
  }
  return { tasks, cases: readAll(regressionCase, location.regression, (value) => value.id), arms, references };
}

/** Whether an arm applies to a task. */
export function armApplies(arm: Arm, statement: TaskStatement): boolean {
  return arm.appliesTo.kind === 'AllTasks' || arm.appliesTo.types.includes(statement.type);
}

/** The scripted reference run of a task under an arm, if the suite has one. */
export function referenceFor(suite: Suite, task: string, arm: string): ReferenceRun | undefined {
  return suite.references.find((entry) => entry.task === task)?.runs.find((run) => run.arms.includes(arm));
}


