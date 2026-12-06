// What the user changed of a session's decisions (27.7), over what the
// configuration says: decision hooks turned off, changed or written in the
// session, and whether the judge puts a check to a decision model first. Only
// the user changes them, as messages the agents record, so they replay; no
// tool reaches them, and nothing here can make a decision more than it is:
// a hook the user writes is checked as the configuration's are (27.4).

import type { DecisionServiceName, HookName } from '../base/brand.ts';
import { none } from '../base/result.ts';
import type { NonEmptyArray, Option } from '../base/result.ts';
import type { DecisionHookEffect, DecisionMode, Probability, YesNoThresholds } from './decisions.ts';
import type { HookDefinition, HookFilter, HookPoint, Scope } from './hooks.ts';

/** A yes/no question with both meanings in words (27.4). */
export interface YesNoQuestion {
  readonly instructions: string;
  readonly yes: string;
  readonly no: string;
}

/** A decision hook whole: where it is asked, what, of which service, and what a "yes" does (27.4). */
export interface DecisionHookSpec {
  readonly name: HookName;
  readonly points: NonEmptyArray<HookPoint>;
  readonly filter: HookFilter;
  readonly question: YesNoQuestion;
  /** The decision service the question is put to. */
  readonly service: DecisionServiceName;
  readonly onYes: DecisionHookEffect;
  readonly thresholds: YesNoThresholds;
  readonly mode: DecisionMode;
}

/** Whether a judged acceptance check is put to a decision model before the judge model (27.5), and to which. */
export type DecideFirst =
  | { readonly kind: 'Off' }
  | { readonly kind: 'On'; readonly service: DecisionServiceName; readonly passAtLeast: Probability; readonly failAtMost: Probability; readonly mode: DecisionMode };

export interface DecisionSettings {
  /** Hooks of the configuration the user turned off. */
  readonly off: readonly HookName[];
  /**
   * Decision hooks as the user set them, each whole: a hook of the
   * configuration with another service, thresholds or mode, in its place, or
   * one the user wrote, after the configuration's.
   */
  readonly hooks: readonly DecisionHookSpec[];
  /** The judge's `decideFirst` as the user set it. `None`: as configured. */
  readonly judge: Option<DecideFirst>;
}

/** A session's decisions as its configuration states them: nothing changed. */
export const CONFIGURED_DECISIONS: DecisionSettings = { off: [], hooks: [], judge: none };

function definitionOf(spec: DecisionHookSpec): HookDefinition {
  return { name: spec.name, kind: 'Decision', points: spec.points, filter: spec.filter };
}

/**
 * The hooks an agent runs: the configuration's, less those turned off, each the
 * user changed in its place, and then those the user wrote, in the order
 * written. The order of the configuration's is kept, so hooks run as before.
 */
export function effectiveHooks(configured: readonly HookDefinition[], settings: DecisionSettings): readonly HookDefinition[] {
  const out: HookDefinition[] = [];
  for (const hook of configured) {
    if (settings.off.includes(hook.name)) continue;
    const changed = settings.hooks.find((spec) => spec.name === hook.name);
    out.push(changed === undefined ? hook : definitionOf(changed));
  }
  for (const spec of settings.hooks) if (!configured.some((hook) => hook.name === spec.name)) out.push(definitionOf(spec));
  return out;
}

/** The judge's setting in effect: the user's, or the configuration's. */
export function effectiveDecideFirst(configured: DecideFirst, settings: DecisionSettings): DecideFirst {
  return settings.judge.kind === 'Some' ? settings.judge.value : configured;
}

function sameList<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): boolean {
  return a.length === b.length && a.every((item, index) => {
    const other = b[index];
    return other !== undefined && same(item, other);
  });
}

function sameScope<T>(a: Scope<T>, b: Scope<T>): boolean {
  if (a.kind === 'Any' || b.kind === 'Any') return a.kind === b.kind;
  return sameList(a.values, b.values, (x, y) => x === y);
}

function sameMode(a: DecisionMode, b: DecisionMode): boolean {
  if (a.kind === 'Shadow' || b.kind === 'Shadow') return a.kind === b.kind;
  return a.whenUnavailable === b.whenUnavailable;
}

/** Whether two decision hooks say the same, field by field. */
export function sameDecisionHook(a: DecisionHookSpec, b: DecisionHookSpec): boolean {
  const effect = a.onYes.kind === 'Deny' ? (b.onYes.kind === 'Deny' && a.onYes.reason === b.onYes.reason) : b.onYes.kind === 'AddContext' && a.onYes.text === b.onYes.text;
  return (
    a.name === b.name &&
    sameList(a.points, b.points, (x, y) => x === y) &&
    sameScope(a.filter.tools, b.filter.tools) &&
    sameScope(a.filter.roles, b.filter.roles) &&
    sameScope(a.filter.hosts, b.filter.hosts) &&
    a.question.instructions === b.question.instructions &&
    a.question.yes === b.question.yes &&
    a.question.no === b.question.no &&
    a.service === b.service &&
    effect &&
    a.thresholds.yesAtLeast === b.thresholds.yesAtLeast &&
    a.thresholds.noAtMost === b.thresholds.noAtMost &&
    sameMode(a.mode, b.mode)
  );
}

function sameDecideFirst(a: DecideFirst, b: DecideFirst): boolean {
  if (a.kind === 'Off' || b.kind === 'Off') return a.kind === b.kind;
  return a.service === b.service && a.passAtLeast === b.passAtLeast && a.failAtMost === b.failAtMost && sameMode(a.mode, b.mode);
}

/** Whether two settings say the same: a change to what an agent holds already is not recorded again. */
export function sameDecisionSettings(a: DecisionSettings, b: DecisionSettings): boolean {
  const judge = a.judge.kind === 'None' || b.judge.kind === 'None' ? a.judge.kind === b.judge.kind : sameDecideFirst(a.judge.value, b.judge.value);
  return sameList(a.off, b.off, (x, y) => x === y) && sameList(a.hooks, b.hooks, sameDecisionHook) && judge;
}
