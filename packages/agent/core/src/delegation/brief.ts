// The delegation brief (MA11, 20.7): the only way to hand work to another agent.

import type { Count, MicroUsd, RoleName, TokenCount, ToolName, WorkspacePath } from '../base/brand.ts';
import type { NonEmptyArray } from '../base/result.ts';
import type { TypeShape } from '../base/shape.ts';
import type { Program } from '../domain/workspace.ts';

/** Curated context: the specific things the task needs. Never empty, never the whole conversation. */
export type BriefContext =
  | { readonly kind: 'Note'; readonly text: string }
  | { readonly kind: 'File'; readonly path: WorkspacePath }
  | { readonly kind: 'PriorResult'; readonly text: string };

export type Boundaries =
  | { readonly kind: 'ReadOnly' }
  | { readonly kind: 'WriteScope'; readonly paths: NonEmptyArray<WorkspacePath> };

/** An acceptance check says whether it is executable or model-judged (MA12). */
export type AcceptanceCheck =
  /** `tool` is the executor the program runs with; whoever writes the brief must itself be allowed that tool. */
  | { readonly kind: 'Executable'; readonly name: string; readonly tool: ToolName; readonly program: Program }
  | { readonly kind: 'ModelJudged'; readonly name: string; readonly criterion: string };

/**
 * A root session's goal (30.4): the user's objective, and the checks that say
 * it is met. The turn it opens ends only when they pass or a bound is reached.
 */
export interface Goal {
  readonly objective: string;
  readonly acceptance: NonEmptyArray<AcceptanceCheck>;
}

export interface BudgetShare {
  readonly tokens: TokenCount;
  readonly spend: MicroUsd;
  readonly wallMs: Count;
}

/** A role from the catalogue, optionally narrowed for one task (20.2). Narrowing can only remove. */
export interface RoleUse {
  readonly role: RoleName;
  readonly withoutTools: readonly ToolName[];
  readonly extraInstructions: string;
}

export interface Brief {
  readonly role: RoleUse;
  readonly objective: string;
  readonly context: NonEmptyArray<BriefContext>;
  readonly boundaries: Boundaries;
  readonly output: TypeShape;
  readonly acceptance: NonEmptyArray<AcceptanceCheck>;
  readonly stepCap: Count;
  readonly budget: BudgetShare;
}
