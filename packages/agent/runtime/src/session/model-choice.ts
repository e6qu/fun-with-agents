// Which models the user may switch the main agent to (9.3). The configuration
// is the list: a model is one of the choices when a role names it, for the
// provider the agent uses now. Nothing else is read, so a switch can name no
// model, provider or key the configuration does not already hold.

import { err, ok } from '@fwa/core';
import type { ModelRef, NonEmptyArray, ProviderName, Result, RoleDefinition } from '@fwa/core';

function sameModel(a: ModelRef, b: ModelRef): boolean {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.maxOutputTokens === b.maxOutputTokens &&
    a.effort === b.effort &&
    a.pricing.inputPerMillion === b.pricing.inputPerMillion &&
    a.pricing.outputPerMillion === b.pricing.outputPerMillion &&
    a.pricing.cacheReadPerMillion === b.pricing.cacheReadPerMillion &&
    a.pricing.cacheWritePerMillion === b.pricing.cacheWritePerMillion
  );
}

/** The distinct models the roles name for `provider`, in the order the roles name them. */
export function modelChoicesOf(roles: NonEmptyArray<RoleDefinition>, provider: ProviderName): readonly ModelRef[] {
  const choices: ModelRef[] = [];
  for (const role of roles) {
    if (role.model.provider === provider && !choices.some((known) => sameModel(known, role.model))) choices.push(role.model);
  }
  return choices;
}

/**
 * The model named `name` among the choices. Refused when no role names it for
 * the provider, and when roles name it with different settings: which one was
 * meant would be a guess.
 */
export function chooseModel(choices: readonly ModelRef[], provider: ProviderName, name: string): Result<ModelRef, string> {
  const named = choices.filter((choice) => choice.model === name);
  const [only, ...more] = named;
  if (only === undefined) {
    const names = [...new Set(choices.map((choice) => choice.model))];
    return err(`the configuration names no model "${name}" for provider ${provider}; it names ${names.map((known) => `"${known}"`).join(', ')}`);
  }
  if (more.length > 0) return err(`the configuration's roles name model "${name}" with ${named.length} different settings (output tokens, effort or pricing), so which one is meant is not clear`);
  return ok(only);
}
