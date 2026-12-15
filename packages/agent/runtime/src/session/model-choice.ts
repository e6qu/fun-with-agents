// Which models the user may switch the main agent to (9.3). The configuration
// is the list: a model is one of the choices when a role names it, for a
// provider this host has an adapter for, whose address the main agent's role
// may reach under its egress rules with a matching key for remote calls
// and no binding for local calls. Nothing else is read, so a switch can
// name no model, provider or key the configuration does not already hold, and
// reaches no host the role's rules do not allow.

import { err, isLocalSource, modelEndpoint, ok } from '@fwa/core';
import type { EgressRule, ModelRef, NonEmptyArray, ProviderName, Result, RoleDefinition, RoleName, SecretBinding } from '@fwa/core';
import { bindingCovers, pathAllowed } from '@fwa/egress';

function sameModel(a: ModelRef, b: ModelRef): boolean {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.baseUrl === b.baseUrl &&
    a.maxOutputTokens === b.maxOutputTokens &&
    a.effort === b.effort &&
    a.pricing.inputPerMillion === b.pricing.inputPerMillion &&
    a.pricing.outputPerMillion === b.pricing.outputPerMillion &&
    a.pricing.cacheReadPerMillion === b.pricing.cacheReadPerMillion &&
    a.pricing.cacheWritePerMillion === b.pricing.cacheWritePerMillion
  );
}

/** A model the roles name that the main agent may not be switched to, and why. */
export interface ModelNotOffered {
  readonly model: ModelRef;
  readonly reason: string;
}

/** The models a switch may name, and those the roles name that it may not. */
export interface ModelOffer {
  readonly choices: readonly ModelRef[];
  readonly notOffered: readonly ModelNotOffered[];
}

/** What decides the offer: the roles, the adapters this host has, and the main agent's role, its egress rules and its secret bindings. */
export interface OfferLimits {
  readonly adapters: readonly ProviderName[];
  readonly role: RoleName;
  readonly rules: readonly EgressRule[];
  readonly bindings: readonly SecretBinding[];
}

/** Whether `role`'s rules let it send a model call to `provider`'s one address, as the egress proxy decides it (E2). */
export function roleReachesProvider(rules: readonly EgressRule[], role: RoleName, provider: ProviderName, baseUrl?: string): boolean {
  const resolved = modelEndpoint(provider, baseUrl);
  if (!resolved.ok) return false;
  const target = resolved.value;
  return rules.some((rule) => rule.roles.includes(role) && rule.host === target.host && rule.methods.includes('POST') && pathAllowed(target.path, rule.path));
}

/**
 * The secrets bound to `role` at `provider`'s address: the egress proxy attaches
 * these to a model call there (24.3). None means the call would go without a
 * key, and the vendor would refuse it.
 */
export function keysForProvider(bindings: readonly SecretBinding[], role: RoleName, provider: ProviderName, baseUrl?: string): readonly SecretBinding['secret'][] {
  const resolved = modelEndpoint(provider, baseUrl);
  if (!resolved.ok) return [];
  const { host, path } = resolved.value;
  return bindings.filter((binding) => bindingCovers(binding, role, 'POST', { host, path, query: '' })).map((binding) => binding.secret);
}

/** The distinct models the roles name, in the order the roles name them, split by whether the main agent may be switched to each. */
export function modelOffer(roles: NonEmptyArray<RoleDefinition>, limits: OfferLimits): ModelOffer {
  const choices: ModelRef[] = [];
  const notOffered: ModelNotOffered[] = [];
  for (const role of roles) {
    const model = role.model;
    if (choices.some((known) => sameModel(known, model)) || notOffered.some((known) => sameModel(known.model, model))) continue;
    const endpoint = modelEndpoint(model.provider, model.baseUrl);
    if (!endpoint.ok) {
      notOffered.push({ model, reason: endpoint.error.expected });
      continue;
    }
    const target = endpoint.value;
    if (!limits.adapters.includes(model.provider)) notOffered.push({ model, reason: `this host has no adapter for provider ${model.provider}` });
    else if (!roleReachesProvider(limits.rules, limits.role, model.provider, model.baseUrl)) {
      notOffered.push({ model, reason: `no egress rule lets role "${limits.role}" send to ${model.provider} (POST https://${target.host}${target.path})` });
    } else {
      const bound = keysForProvider(limits.bindings, limits.role, model.provider, model.baseUrl).length > 0;
      if (isLocalSource(model.provider) && bound) {
        notOffered.push({ model, reason: `a local model request to ${target.host} cannot carry a bound secret` });
      } else if (!isLocalSource(model.provider) && !bound) {
        notOffered.push({ model, reason: `no secret is bound to role "${limits.role}" at ${target.host}, so a call to ${model.provider} would carry no key` });
      } else choices.push(model);
    }
  }
  return { choices, notOffered };
}

/** `provider/model`. */
export function qualifiedName(model: ModelRef): string {
  return `${model.provider}/${model.model}`;
}

/** What a choice is called: its bare model name, or `provider/model` when another provider among the choices has a model of that name. */
export function modelChoiceName(choices: readonly ModelRef[], model: ModelRef): string {
  return choices.some((other) => other.provider !== model.provider && other.model === model.model) ? qualifiedName(model) : model.model;
}

function named(model: ModelRef, name: string): boolean {
  return model.model === name || qualifiedName(model) === name;
}

/**
 * The model named `name` among the choices, by its bare name or as
 * `provider/model`. Refused when no choice has the name (with the reason when
 * the roles name it and it is not offered), and when it names more than one:
 * which was meant would be a guess.
 */
export function chooseModel(offer: ModelOffer, name: string): Result<ModelRef, string> {
  const matching = offer.choices.filter((choice) => named(choice, name));
  const [only, ...more] = matching;
  if (only === undefined) {
    const barred = offer.notOffered.find((entry) => named(entry.model, name));
    if (barred !== undefined) return err(`model "${name}" is not offered: ${barred.reason}`);
    const names = [...new Set(offer.choices.map((choice) => modelChoiceName(offer.choices, choice)))];
    return err(`the configuration names no model "${name}" that can be chosen; it offers ${names.length === 0 ? 'none' : names.map((known) => `"${known}"`).join(', ')}`);
  }
  if (more.some((other) => other.provider !== only.provider)) {
    const providers = [...new Set(matching.map((choice) => choice.provider))];
    return err(`model "${name}" is named for ${providers.join(' and ')}: say which, as ${providers.map((provider) => `"${provider}/${name}"`).join(' or ')}`);
  }
  if (more.length > 0) return err(`the configuration's roles name model "${name}" with ${matching.length} different settings (output tokens, effort or pricing), so which one is meant is not clear`);
  return ok(only);
}
