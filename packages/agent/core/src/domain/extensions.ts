// What a skill or a wasm tool plugin may ask for (D21, 18.5): never more than
// the policy of the agent that loads it. The check is the same for both and is
// pure: the same parameters and needs always give the same answer.

import type { HostName, WorkspacePath } from '../base/brand.ts';
import { WorkspacePath as Path } from '../base/brand.ts';
import { pathWithinPrefix } from './egress.ts';
import type { EgressRule, HttpMethod } from './egress.ts';
import type { AgentParameters } from './params.ts';
import type { Denial, ExtensionNeed } from '../control/policy-types.ts';
import { programAccess, programMayWrite } from '../control/policy.ts';
import { err, none, ok, some } from '../base/result.ts';
import type { NonEmptyArray, Option, Result } from '../base/result.ts';

export interface PathNeed {
  readonly prefix: WorkspacePath;
  readonly access: 'Read' | 'ReadWrite';
}

export interface EgressNeed {
  readonly host: HostName;
  readonly methods: NonEmptyArray<HttpMethod>;
  /** Starts with `/`. The extension reaches this path or anything beneath it. */
  readonly pathPrefix: string;
}

/** Everything an extension declares in its manifest. Each list may be empty; none is implied. */
export interface ExtensionNeeds {
  readonly tools: readonly string[];
  readonly paths: readonly PathNeed[];
  readonly egress: readonly EgressNeed[];
}

function firstUncovered(parameters: AgentParameters, rules: readonly EgressRule[], needs: ExtensionNeeds): Option<ExtensionNeed> {
  const role = parameters.role;
  for (const tool of needs.tools) {
    const held = role.tools.some((name) => name === tool) && parameters.tools.some((descriptor) => descriptor.name === tool);
    if (!held) return some({ kind: 'Tool', tool });
  }
  // The same access a program started by this agent would get: its role's paths, narrowed to its task's write scope.
  const access = programAccess(parameters);
  for (const need of needs.paths) {
    const readable = access.readable.some((prefix) => Path.within(need.prefix, prefix));
    const writable = need.access === 'Read' || programMayWrite(access, need.prefix);
    if (!readable || !writable) return some({ kind: 'Path', prefix: need.prefix, access: need.access });
  }
  for (const need of needs.egress) {
    for (const method of need.methods) {
      const allowed = rules.some(
        (rule) => rule.roles.includes(role.name) && rule.host === need.host && rule.methods.includes(method) && rule.path.kind === 'Prefix' && pathWithinPrefix(need.pathPrefix, rule.path.prefix),
      );
      if (!allowed) return some({ kind: 'Egress', host: need.host, method, pathPrefix: need.pathPrefix });
    }
  }
  return none;
}

/**
 * Whether every declared need is covered by the loading agent's own policy.
 * The denial names the first need that is not, so the model knows which rule
 * is missing (O1, E11).
 */
export function needsWithinPolicy(parameters: AgentParameters, rules: readonly EgressRule[], extension: string, needs: ExtensionNeeds): Result<true, Denial> {
  const uncovered = firstUncovered(parameters, rules, needs);
  if (uncovered.kind === 'None') return ok(true);
  return err({ kind: 'ExtensionNeedsExceedPolicy', extension, role: parameters.role.name, need: uncovered.value });
}
