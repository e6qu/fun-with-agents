// What `fwa egress serve` does with a model call that sets no output limit
// (29.3, I5). The limit is what bounds what a call may cost, so a call without
// one is refused, unless the configuration says, for that role and that
// vendor's route, to insert a limit of its own. Some clients never send one
// (Codex CLI on the Responses API), and could not use the proxy otherwise.
//
// The setting is required for every role and both routes; nothing has a
// default. A number inserted must be one the proxy would serve on that route
// for that role anyway: the role's rules must let it reach the vendor, a key
// must be bound to it there, and the number must be within the output limit of
// every model of that vendor that the configuration prices, since the proxy
// serves calls to any of them.

import { absurd } from '@fwa/core';
import type { Count, EgressParameters, RoleDefinition, RoleName } from '@fwa/core';
import { pathAllowed } from './rules.ts';

// The external egress server exposes only these two fixed routes.
type ProviderName = 'anthropic' | 'openai';

/** Where each vendor answers, and the request field that bounds a call's output, which its API names. */
export interface EdgeTarget {
  readonly host: string;
  readonly path: string;
  readonly outputField: 'max_tokens' | 'max_output_tokens';
}

export const EDGE_TARGETS: { readonly [provider in ProviderName]: EdgeTarget } = {
  anthropic: { host: 'api.anthropic.com', path: '/v1/messages', outputField: 'max_tokens' },
  openai: { host: 'api.openai.com', path: '/v1/responses', outputField: 'max_output_tokens' },
};

const PROVIDERS: readonly ProviderName[] = ['anthropic', 'openai'];

/** For one route: refuse a call that sets no output limit, or insert this one before it is sent. */
export type MissingOutputLimit = { readonly kind: 'Refuse' } | { readonly kind: 'Insert'; readonly tokens: Count };

/** One role's setting, for each of the two routes. */
export interface RoleOutputLimits {
  readonly role: RoleName;
  readonly anthropic: MissingOutputLimit;
  readonly openai: MissingOutputLimit;
}

/** The call's own output limit field, as the edge read it from the body. */
export type GivenOutputLimit = { readonly kind: 'Absent' } | { readonly kind: 'Count'; readonly tokens: number } | { readonly kind: 'Malformed' };

export type OutputLimitDecision =
  | { readonly kind: 'Given'; readonly tokens: number }
  | { readonly kind: 'Insert'; readonly field: EdgeTarget['outputField']; readonly tokens: number }
  | { readonly kind: 'Refuse'; readonly reason: string };

/** What to do with a call's output limit on `provider`'s route, under the served role's setting. */
export function decideOutputLimit(setting: RoleOutputLimits, provider: ProviderName, given: GivenOutputLimit): OutputLimitDecision {
  const field = EDGE_TARGETS[provider].outputField;
  const required = `"${field}" is required here, a whole number of at least 1: without it what the call may cost has no bound, and the budget could not be held`;
  switch (given.kind) {
    case 'Count':
      return given.tokens >= 1 ? { kind: 'Given', tokens: given.tokens } : { kind: 'Refuse', reason: required };
    case 'Malformed':
      return { kind: 'Refuse', reason: required };
    case 'Absent': {
      const missing = setting[provider];
      return missing.kind === 'Insert' ? { kind: 'Insert', field, tokens: missing.tokens } : { kind: 'Refuse', reason: required };
    }
    default:
      return absurd(given);
  }
}

export type OutputLimitProblem =
  | { readonly kind: 'NoSetting'; readonly role: RoleName }
  | { readonly kind: 'UnknownRole'; readonly role: RoleName }
  | { readonly kind: 'DuplicateRole'; readonly role: RoleName }
  | { readonly kind: 'ZeroTokens'; readonly role: RoleName; readonly provider: ProviderName }
  /** No rule lets the role send to the vendor, or no key is bound to it there: the proxy refuses every call on the route. */
  | { readonly kind: 'RouteClosed'; readonly role: RoleName; readonly provider: ProviderName }
  /** The configuration prices no model of the vendor: the proxy refuses every call on the route. */
  | { readonly kind: 'NoModel'; readonly role: RoleName; readonly provider: ProviderName }
  | { readonly kind: 'OverModelLimit'; readonly role: RoleName; readonly provider: ProviderName; readonly tokens: number; readonly model: string; readonly limit: number };

/** The settings against the role catalogue and the egress parameters: one per role, and only numbers the proxy would serve. */
export function checkOutputLimits(settings: readonly RoleOutputLimits[], roles: readonly RoleDefinition[], egress: EgressParameters): readonly OutputLimitProblem[] {
  const problems: OutputLimitProblem[] = [];
  for (const role of roles) {
    if (!settings.some((setting) => setting.role === role.name)) problems.push({ kind: 'NoSetting', role: role.name });
  }
  settings.forEach((setting, index) => {
    if (settings.slice(0, index).some((earlier) => earlier.role === setting.role)) problems.push({ kind: 'DuplicateRole', role: setting.role });
    if (!roles.some((role) => role.name === setting.role)) {
      problems.push({ kind: 'UnknownRole', role: setting.role });
      return;
    }
    for (const provider of PROVIDERS) {
      const missing = setting[provider];
      if (missing.kind === 'Refuse') continue;
      const problem = insertProblem(setting.role, provider, missing.tokens, roles, egress);
      if (problem !== undefined) problems.push(problem);
    }
  });
  return problems;
}

function insertProblem(role: RoleName, provider: ProviderName, tokens: number, roles: readonly RoleDefinition[], egress: EgressParameters): OutputLimitProblem | undefined {
  if (tokens < 1) return { kind: 'ZeroTokens', role, provider };
  const target = EDGE_TARGETS[provider];
  const ruled = egress.rules.some((rule) => rule.roles.includes(role) && rule.host === target.host && rule.methods.includes('POST') && pathAllowed(target.path, rule.path));
  const keyed = egress.bindings.some((binding) => binding.roles.includes(role) && binding.hosts.some((host) => host === target.host));
  if (!ruled || !keyed) return { kind: 'RouteClosed', role, provider };
  const models = roles.map((candidate) => candidate.model).filter((model) => model.provider === provider);
  if (models.length === 0) return { kind: 'NoModel', role, provider };
  const smallest = models.reduce((least, model) => (model.maxOutputTokens < least.maxOutputTokens ? model : least));
  if (tokens > smallest.maxOutputTokens) return { kind: 'OverModelLimit', role, provider, tokens, model: smallest.model, limit: smallest.maxOutputTokens };
  return undefined;
}

export function describeOutputLimitProblem(problem: OutputLimitProblem): string {
  switch (problem.kind) {
    case 'NoSetting':
      return `role "${problem.role}" has no entry; every role needs one, saying for each route whether a call without an output limit is refused or given one`;
    case 'UnknownRole':
      return `role "${problem.role}" is not in the role catalogue`;
    case 'DuplicateRole':
      return `role "${problem.role}" has two entries`;
    case 'ZeroTokens':
      return `role "${problem.role}", ${problem.provider}: an inserted limit must be at least 1 token`;
    case 'RouteClosed':
      return `role "${problem.role}", ${problem.provider}: no egress rule lets the role POST to https://${EDGE_TARGETS[problem.provider].host}${EDGE_TARGETS[problem.provider].path} with a key bound to it there, so the proxy serves no call of it on this route; say "Refuse"`;
    case 'NoModel':
      return `role "${problem.role}", ${problem.provider}: the configuration prices no ${problem.provider} model, so the proxy serves no call on this route; say "Refuse"`;
    case 'OverModelLimit':
      return `role "${problem.role}", ${problem.provider}: ${problem.tokens} tokens is over the output limit of model "${problem.model}" (${problem.limit}), which the proxy also serves`;
    default:
      return absurd(problem);
  }
}
