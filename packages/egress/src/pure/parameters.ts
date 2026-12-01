// Checks on `EgressParameters` that the types cannot express. Configuration is
// parsed elsewhere; these are the assumptions the proxy's code rests on, and a
// proxy is not created from parameters that break one.

import { absurd } from '@fwa/core';
import type { EgressParameters, HostName, RoleName, SecretId } from '@fwa/core';
import { roleBudget } from './budget.ts';
import { CONNECTION_HEADERS, isHeaderName, isHeaderValue, sameHeaderName } from './headers.ts';
import { attachmentHeader } from './secrets.ts';
import { normalisePath } from './url.ts';

export type EgressParameterProblem =
  | { readonly kind: 'DuplicateRuleId'; readonly id: string }
  /** The prefix, or the exact path, is not in the normal form of `normalisePath`, so it could never match as written. */
  | { readonly kind: 'PathPrefixNotNormalised'; readonly rule: string; readonly pathPrefix: string }
  /** A rule names a role that has no budget, so the role could never send. */
  | { readonly kind: 'RoleWithoutBudget'; readonly rule: string; readonly role: RoleName }
  | { readonly kind: 'DuplicateRoleBudget'; readonly role: RoleName }
  /** Two bindings attach to the same host for the same role. */
  | {
      readonly kind: 'AmbiguousBinding';
      readonly host: HostName;
      readonly role: RoleName;
      readonly first: SecretId;
      readonly second: SecretId;
    }
  | { readonly kind: 'MalformedAttachment'; readonly secret: SecretId; readonly detail: string };

export function checkEgressParameters(parameters: EgressParameters): readonly EgressParameterProblem[] {
  const problems: EgressParameterProblem[] = [];

  const ruleIds: string[] = [];
  for (const rule of parameters.rules) {
    if (ruleIds.includes(rule.id)) problems.push({ kind: 'DuplicateRuleId', id: rule.id });
    ruleIds.push(rule.id);
    const written = rule.path.kind === 'Prefix' ? rule.path.prefix : rule.path.path;
    const normal = normalisePath(written);
    if (!normal.ok || normal.value !== written) {
      problems.push({ kind: 'PathPrefixNotNormalised', rule: rule.id, pathPrefix: written });
    }
    for (const role of rule.roles) {
      if (roleBudget(parameters.budgets, role).kind === 'None') problems.push({ kind: 'RoleWithoutBudget', rule: rule.id, role });
    }
  }

  const budgetRoles: RoleName[] = [];
  for (const entry of parameters.budgets.perRole) {
    if (budgetRoles.includes(entry.role)) problems.push({ kind: 'DuplicateRoleBudget', role: entry.role });
    budgetRoles.push(entry.role);
  }

  parameters.bindings.forEach((binding, index) => {
    for (const earlier of parameters.bindings.slice(0, index)) {
      for (const host of binding.hosts) {
        for (const role of binding.roles) {
          if (earlier.hosts.includes(host) && earlier.roles.includes(role)) {
            problems.push({ kind: 'AmbiguousBinding', host, role, first: earlier.secret, second: binding.secret });
          }
        }
      }
    }
    const header = attachmentHeader(binding.attach);
    if (!isHeaderName(header)) {
      problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: 'the header name is not a token' });
    } else if (CONNECTION_HEADERS.some((name) => sameHeaderName(name, header))) {
      problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: 'the header belongs to the connection' });
    }
    if (binding.attach.kind !== 'Basic' && !isHeaderValue(binding.attach.prefix)) {
      problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: 'the prefix is not a one-line header value' });
    }
    if (binding.attach.kind === 'HeaderAndFixed') {
      const names = [header, ...binding.attach.fixed.map((fixed) => fixed.name)];
      for (const fixed of binding.attach.fixed) {
        if (!isHeaderName(fixed.name) || CONNECTION_HEADERS.some((name) => sameHeaderName(name, fixed.name))) {
          problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: `the fixed header "${fixed.name}" is not a token, or belongs to the connection` });
        } else if (!isHeaderValue(fixed.value)) {
          problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: `the value of the fixed header "${fixed.name}" is not a one-line header value` });
        }
        if (names.filter((name) => sameHeaderName(name, fixed.name)).length > 1) {
          problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: `the header "${fixed.name}" is written twice` });
        }
      }
    }
    if (binding.attach.kind === 'Basic' && (binding.attach.username.includes(':') || !isHeaderValue(binding.attach.username))) {
      problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: 'the username contains a colon or a line break' });
    }
  });

  return problems;
}

export function describeParameterProblem(problem: EgressParameterProblem): string {
  switch (problem.kind) {
    case 'DuplicateRuleId':
      return `two egress rules have the id ${problem.id}`;
    case 'PathPrefixNotNormalised':
      return `egress rule ${problem.rule}: the path prefix ${problem.pathPrefix} is not a normalised path`;
    case 'RoleWithoutBudget':
      return `egress rule ${problem.rule}: role ${problem.role} has no egress budget`;
    case 'DuplicateRoleBudget':
      return `role ${problem.role} has two egress budgets`;
    case 'AmbiguousBinding':
      return `secrets ${problem.first} and ${problem.second} are both bound to ${problem.host} for role ${problem.role}`;
    case 'MalformedAttachment':
      return `binding of secret ${problem.secret}: ${problem.detail}`;
    default:
      return absurd(problem);
  }
}
