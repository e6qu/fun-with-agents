// What `fwa run` is given besides its prompt, and what it ends with (30.4,
// 30.5): a goal read from a file, a JSON Schema the final answer is held to,
// and one exit code for each way a run can stop (`RUN_EXIT_CODES`, printed in
// the usage).

import { readFileSync } from 'node:fs';
import { conformsTo, fields, parseJson, parseJsonSchema } from '@fwa/codec';
import { none, some } from '@fwa/core';
import type { Goal, NonEmptyArray, Option, Result, StopReason, TypeShape } from '@fwa/core';
import { acceptanceChecks, acceptanceInput } from '@fwa/tools';
import type { CheckInput } from '@fwa/tools';
import { RUN_EXIT_CODES } from './usage.ts';

/** The exit code of a run that stopped for `reason`. */
export function exitCodeOf(reason: StopReason): number {
  return RUN_EXIT_CODES[reason.kind];
}

const goalFile = fields<{ readonly acceptance: NonEmptyArray<CheckInput> }>({ acceptance: acceptanceInput });

/**
 * The goal in `file` for a run whose prompt is `objective` (30.4). The file
 * holds the checks only, written as a brief's are:
 * `{"acceptance": [{"kind": "Executable", "name": "...", "language": "Python", "code": "..."}, {"kind": "ModelJudged", "name": "...", "criterion": "..."}]}`.
 */
export function readGoal(file: string, objective: string): Result<Goal, string> {
  const parsed = parseJson(goalFile, readFileSync(file, 'utf8'));
  if (!parsed.ok) return { ok: false, error: `${file} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` };
  return { ok: true, value: { objective, acceptance: acceptanceChecks(parsed.value.acceptance) } };
}

/** A JSON Schema a run's final answer must conform to (30.5), as text for the model and as a shape to check against. */
export interface AnswerSchema {
  readonly text: string;
  readonly shape: TypeShape;
}

export function readAnswerSchema(file: string): Result<AnswerSchema, string> {
  const text = readFileSync(file, 'utf8');
  const shape = parseJsonSchema(text);
  if (!shape.ok) return { ok: false, error: `${file} is not a JSON Schema this agent takes: at ${shape.error.path}, expected ${shape.error.expected}` };
  return { ok: true, value: { text: text.trim(), shape: shape.value } };
}

/** The prompt with what the final answer must be added to it, so the model knows before it answers. */
export function promptWithSchema(prompt: string, schema: AnswerSchema): string {
  return `${prompt}\n\nYour final answer must be one JSON value and nothing else, with no text or code fence around it, that conforms to this JSON Schema:\n${schema.text}`;
}

/** Why `answer` is not a final answer that conforms to `schema`, if it is not. */
export function answerProblem(schema: AnswerSchema, answer: string): Option<string> {
  // `conformsTo` passes any text for a string schema: the answer must still be JSON.
  try {
    JSON.parse(answer);
  } catch {
    return some('it is not JSON');
  }
  const checked = conformsTo(schema.shape, answer);
  return checked.ok ? none : some(`at ${checked.error.path}, expected ${checked.error.expected}, found ${checked.error.found}`);
}
