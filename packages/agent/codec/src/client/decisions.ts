// A session's decisions as its user sees and changes them (27.7): which
// decision hooks are asked, of which service, with what thresholds and mode,
// and whether the judge puts a check to a decision model first. Only the user
// changes them, through a client of the session; no tool reaches them.

import { ANY_FILTER, DECISION_HOOK_POINTS, DecisionServiceName, HookName, Probability, ToolPattern, decisionEffectAt, err, ok } from '@fwa/core';
import type { DecideFirst, DecisionHookSpec, DecisionMode, DecisionSettings, HookPoint, NonEmptyArray, Option, Result } from '@fwa/core';
import { boolean, fields, list, oneOf, optional, string, tagged } from '../combinators/codec.ts';
import type { Codec } from '../combinators/codec.ts';
import { decideFirst, decisionHookSpec, decisionServiceName, decisionSettings, hookName } from '../wire/domain.ts';

/** Where a decision hook comes from: the configuration as written, the configuration as the user changed it, or the user alone. */
export type DecisionHookOrigin = 'Configured' | 'Changed' | 'Written';

export const DECISION_HOOK_ORIGINS: NonEmptyArray<DecisionHookOrigin> = ['Configured', 'Changed', 'Written'];

/** One decision hook as the session has it now. `on`: whether it is asked; the user may turn a hook of the configuration off. */
export interface DecisionHookView {
  readonly spec: DecisionHookSpec;
  readonly origin: DecisionHookOrigin;
  readonly on: boolean;
}

/** A decision service the configuration names: a hook or the judge may ask only these. */
export interface DecisionServiceView {
  readonly name: DecisionServiceName;
  readonly model: string;
}

/** A session's decisions: what may be asked, what is, and what the user changed. */
export interface DecisionsView {
  /** The configuration's services. None: decisions are off in the configuration, and nothing can be asked. */
  readonly services: readonly DecisionServiceView[];
  readonly hooks: readonly DecisionHookView[];
  /** The judge's `decideFirst` as configured, and as it is now. */
  readonly judge: { readonly configured: DecideFirst; readonly current: DecideFirst };
  /** What the user changed, over the configuration. */
  readonly settings: DecisionSettings;
}

/**
 * One change the user makes. `Set` changes a hook the session has, whole;
 * `Add` writes a new one; `Remove` takes a written hook away, or puts a
 * changed one back as configured. `Judge` with none puts the judge back as
 * configured. `Reset` undoes every change.
 */
export type DecisionChange =
  | { readonly kind: 'Off'; readonly hook: HookName }
  | { readonly kind: 'On'; readonly hook: HookName }
  | { readonly kind: 'Set'; readonly hook: DecisionHookSpec }
  | { readonly kind: 'Add'; readonly hook: DecisionHookSpec }
  | { readonly kind: 'Remove'; readonly hook: HookName }
  | { readonly kind: 'Judge'; readonly decideFirst: Option<DecideFirst> }
  | { readonly kind: 'Reset' };

export const decisionChange: Codec<DecisionChange> = tagged<DecisionChange, 'kind'>('kind', {
  Off: { hook: hookName },
  On: { hook: hookName },
  Set: { hook: decisionHookSpec },
  Add: { hook: decisionHookSpec },
  Remove: { hook: hookName },
  Judge: { decideFirst: optional(decideFirst) },
  Reset: {},
});

export const decisionsView: Codec<DecisionsView> = fields<DecisionsView>({
  services: list(fields<DecisionServiceView>({ name: decisionServiceName, model: string })),
  hooks: list(fields<DecisionHookView>({ spec: decisionHookSpec, origin: oneOf(DECISION_HOOK_ORIGINS), on: boolean })),
  judge: fields({ configured: decideFirst, current: decideFirst }),
  settings: decisionSettings,
});

// --- a decision hook as a person writes it, in a form or on a command line --------------------

/** How a decision is used, in one word: `shadow` records only; `act` follows the answer, going on undecided without one; `act-stop` stops the turn without one. */
export const DECISION_MODE_WORDS: NonEmptyArray<string> = ['shadow', 'act', 'act-stop'];

export function decisionModeWord(mode: DecisionMode): string {
  if (mode.kind === 'Shadow') return 'shadow';
  return mode.whenUnavailable === 'Stop' ? 'act-stop' : 'act';
}

export function decisionModeOfWord(word: string): Result<DecisionMode, string> {
  switch (word.trim().toLowerCase()) {
    case 'shadow':
      return ok({ kind: 'Shadow' });
    case 'act':
      return ok({ kind: 'Act', whenUnavailable: 'Undecided' });
    case 'act-stop':
      return ok({ kind: 'Act', whenUnavailable: 'Stop' });
    default:
      return err(`"${word}" is not a mode: say ${DECISION_MODE_WORDS.join(', ')}`);
  }
}

/** A decision hook's fields as text, the way a person fills them in. */
export interface DecisionHookDraft {
  readonly name: string;
  /** Hook points, by name. */
  readonly points: readonly string[];
  /** Tool names or globs, separated by commas or spaces; none: any tool. */
  readonly tools: string;
  readonly service: string;
  readonly instructions: string;
  readonly yes: string;
  readonly no: string;
  /** What a "yes" tells the model: the reason of a denial before an action, the context added after one. */
  readonly onYes: string;
  readonly yesAtLeast: string;
  readonly noAtMost: string;
  readonly mode: string;
}

/** A hook as a draft, to be changed and read back. */
export function decisionHookDraft(spec: DecisionHookSpec): DecisionHookDraft {
  return {
    name: spec.name,
    points: spec.points,
    tools: spec.filter.tools.kind === 'Any' ? '' : spec.filter.tools.values.join(', '),
    service: spec.service,
    instructions: spec.question.instructions,
    yes: spec.question.yes,
    no: spec.question.no,
    onYes: spec.onYes.kind === 'Deny' ? spec.onYes.reason : spec.onYes.text,
    yesAtLeast: String(spec.thresholds.yesAtLeast),
    noAtMost: String(spec.thresholds.noAtMost),
    mode: decisionModeWord(spec.mode),
  };
}

function probabilityOf(text: string, what: string): Result<Probability, string> {
  const value = text.trim() === '' ? Number.NaN : Number(text);
  const parsed = Probability.parse(value);
  return parsed.ok ? parsed : err(`${what} must be a number from 0 to 1, and is "${text}"`);
}

/**
 * The hook a draft says, or the first thing wrong with it. What a "yes" does
 * follows from the points: a denial before an action, context after one
 * (DM4). Roles and hosts are kept from `base`, the hook the draft was made
 * from, and so are its further questions and their rule, and the rest of its
 * filter; a new hook applies to every role and host. The session checks the
 * rest as it checks the configuration's hooks.
 */
export function decisionHookFromDraft(draft: DecisionHookDraft, base: Option<DecisionHookSpec>): Result<DecisionHookSpec, string> {
  const name = HookName.parse(draft.name.trim());
  if (!name.ok) return err(`"${draft.name}" is not a hook name: ${name.error.expected}`);
  const points: HookPoint[] = [];
  for (const word of draft.points) {
    const point = DECISION_HOOK_POINTS.find((candidate) => candidate.toLowerCase() === word.trim().toLowerCase());
    if (point === undefined) return err(`"${word}" is not a point a decision hook attaches to: say ${DECISION_HOOK_POINTS.join(', ')}`);
    if (!points.includes(point)) points.push(point);
  }
  const [first, ...rest] = points;
  if (first === undefined) return err('a decision hook needs at least one point');
  const effect = decisionEffectAt(first);
  if (effect === 'NotADecisionPoint') return err(`${first} is not a decision point`);
  if (rest.some((point) => decisionEffectAt(point) !== effect)) return err('a hook\'s points are all before an action, where a "yes" denies, or all after one, where it adds context');
  const patterns: ToolPattern[] = [];
  for (const word of draft.tools.split(/[\s,]+/).filter((part) => part !== '')) {
    const pattern = ToolPattern.parse(word);
    if (!pattern.ok) return err(`"${word}" is not ${pattern.error.expected}`);
    patterns.push(pattern.value);
  }
  const [firstTool, ...moreTools] = patterns;
  const service = DecisionServiceName.parse(draft.service.trim());
  if (!service.ok) return err(`"${draft.service}" is not a decision service name`);
  const yesAtLeast = probabilityOf(draft.yesAtLeast, 'yes at least');
  if (!yesAtLeast.ok) return yesAtLeast;
  const noAtMost = probabilityOf(draft.noAtMost, 'no at most');
  if (!noAtMost.ok) return noAtMost;
  const mode = decisionModeOfWord(draft.mode);
  if (!mode.ok) return mode;
  const filter = base.kind === 'Some' ? base.value.filter : ANY_FILTER;
  return ok({
    name: name.value,
    points: [first, ...rest],
    filter: { ...filter, tools: firstTool === undefined ? { kind: 'Any' } : { kind: 'Only', values: [firstTool, ...moreTools] } },
    question: { instructions: draft.instructions.trim(), yes: draft.yes.trim(), no: draft.no.trim() },
    service: service.value,
    onYes: effect === 'Deny' ? { kind: 'Deny', reason: draft.onYes.trim() } : { kind: 'AddContext', text: draft.onYes.trim() },
    thresholds: { yesAtLeast: yesAtLeast.value, noAtMost: noAtMost.value },
    mode: mode.value,
    probes: base.kind === 'Some' ? base.value.probes : [],
    rule: base.kind === 'Some' ? base.value.rule : 'AllYes',
    budget: base.kind === 'Some' ? base.value.budget : { kind: 'Unlimited' },
  });
}

/** The judge's setting as text: no service, off; else the service and its thresholds and mode. */
export interface DecideFirstDraft {
  readonly service: string;
  readonly passAtLeast: string;
  readonly failAtMost: string;
  readonly mode: string;
}

export function decideFirstDraft(first: DecideFirst): DecideFirstDraft {
  return first.kind === 'Off'
    ? { service: '', passAtLeast: '0.9', failAtMost: '0.1', mode: 'shadow' }
    : { service: first.service, passAtLeast: String(first.passAtLeast), failAtMost: String(first.failAtMost), mode: decisionModeWord(first.mode) };
}

export function decideFirstFromDraft(draft: DecideFirstDraft): Result<DecideFirst, string> {
  if (draft.service.trim() === '') return ok({ kind: 'Off' });
  const service = DecisionServiceName.parse(draft.service.trim());
  if (!service.ok) return err(`"${draft.service}" is not a decision service name`);
  const passAtLeast = probabilityOf(draft.passAtLeast, 'pass at least');
  if (!passAtLeast.ok) return passAtLeast;
  const failAtMost = probabilityOf(draft.failAtMost, 'fail at most');
  if (!failAtMost.ok) return failAtMost;
  const mode = decisionModeOfWord(draft.mode);
  return mode.ok ? ok({ kind: 'On', service: service.value, passAtLeast: passAtLeast.value, failAtMost: failAtMost.value, mode: mode.value }) : mode;
}

/** A hook's question, mode and thresholds in a line or two, as `/decisions` and the Decisions tab show them. */
export function describeDecisionHook(view: DecisionHookView): string {
  const { spec } = view;
  const tools = spec.filter.tools.kind === 'Any' ? '' : ` on ${spec.filter.tools.values.join(', ')}`;
  const state = view.on ? decisionModeWord(spec.mode) : 'off';
  const origin = view.origin === 'Configured' ? '' : view.origin === 'Changed' ? ', changed' : ', written in this session';
  const stops = spec.filter.stops.kind === 'Any' ? '' : ` of a ${spec.filter.stops.values.join(' or ')} stop`;
  const paths = spec.filter.paths.kind === 'Any' ? '' : ` writing ${spec.filter.paths.values.join(', ')}`;
  const prompts = spec.filter.prompts === 'First' ? ' on the opening message' : '';
  const probes =
    spec.probes.length === 0
      ? ''
      : ` Then ${spec.probes.map((probe) => `"${probe.name}" (yes ≥ ${probe.thresholds.yesAtLeast}, no ≤ ${probe.thresholds.noAtMost})`).join(', ')}; ${spec.rule === 'AllYes' ? 'yes when every one is yes' : 'yes when any one is yes'}.`;
  const budget = spec.budget.kind === 'PerUserTurn' ? ` At most ${spec.budget.acts} a user turn, then shadow.` : '';
  return `${spec.name} (${state}${origin}): at ${spec.points.join(', ')}${tools}${stops}${paths}${prompts}, asks "${spec.service}": ${spec.question.instructions} yes ≥ ${spec.thresholds.yesAtLeast}, no ≤ ${spec.thresholds.noAtMost};${probes} a yes ${spec.onYes.kind === 'Deny' ? 'denies' : 'adds context'}.${budget}`;
}

export function describeDecideFirst(first: DecideFirst): string {
  return first.kind === 'Off' ? 'the judge model decides alone' : `put to "${first.service}" first (${decisionModeWord(first.mode)}): pass ≥ ${first.passAtLeast}, fail ≤ ${first.failAtMost}`;
}
