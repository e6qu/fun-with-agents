// Why a call was refused. Every denial names what was missing (O1, E11).

import type { ActorId, HookName, HostName, RoleName, WorkspacePath } from '../base/brand.ts';
import type { EgressDenial, HttpMethod } from '../domain/egress.ts';
import type { NonEmptyArray } from '../base/result.ts';
import { describeProtectedChange } from './protected-zones.ts';
import type { ProtectedRule, ProtectedZone } from './protected-zones.ts';

/** One thing a skill or a tool plugin says it needs (D21, 18.5). */
export type ExtensionNeed =
  | { readonly kind: 'Tool'; readonly tool: string }
  | { readonly kind: 'Path'; readonly prefix: WorkspacePath; readonly access: 'Read' | 'ReadWrite' }
  | { readonly kind: 'Egress'; readonly host: HostName; readonly method: HttpMethod; readonly pathPrefix: string };

export function describeExtensionNeed(need: ExtensionNeed): string {
  switch (need.kind) {
    case 'Tool':
      return `the tool "${need.tool}"`;
    case 'Path':
      return `to ${need.access === 'Read' ? 'read' : 'read and write'} ${need.prefix}`;
    case 'Egress':
      return `to ${need.method} https://${need.host}${need.pathPrefix}`;
  }
}

export type Denial =
  | { readonly kind: 'ToolNotInManifest'; readonly tool: string }
  | { readonly kind: 'ToolNotAllowed'; readonly tool: string; readonly role: RoleName }
  | { readonly kind: 'PathNotAllowed'; readonly path: WorkspacePath; readonly access: 'Read' | 'Write'; readonly role: RoleName }
  | { readonly kind: 'OutsideWriteScope'; readonly path: WorkspacePath }
  | { readonly kind: 'ReadOnlyMount'; readonly path: WorkspacePath }
  /** The path is in a read-only zone: a project's protected paths, or the proposal checkout outside the agent-writable list (18.4, 30.1). */
  | { readonly kind: 'ProtectedPath'; readonly path: WorkspacePath; readonly zone: ProtectedZone['kind']; readonly rule: ProtectedRule }
  | { readonly kind: 'HookDenied'; readonly hook: HookName; readonly reason: string }
  | { readonly kind: 'Egress'; readonly denial: EgressDenial }
  | { readonly kind: 'RoleNotInCatalogue'; readonly role: string }
  | { readonly kind: 'WouldWidenAuthority'; readonly detail: string }
  | { readonly kind: 'NotFromCode'; readonly tool: string }
  | { readonly kind: 'UnknownChild'; readonly child: ActorId }
  | { readonly kind: 'NotSupported'; readonly feature: string }
  /** A skill or tool plugin declares a need its loading agent's own policy does not cover (D21). */
  | { readonly kind: 'ExtensionNeedsExceedPolicy'; readonly extension: string; readonly role: RoleName; readonly need: ExtensionNeed }
  /** A skill in use this turn lists its `allowed-tools`, and this tool is not among what every such skill allows (30.2). */
  | { readonly kind: 'ToolNotAllowedBySkill'; readonly tool: string; readonly skills: NonEmptyArray<string> };

export function describeDenial(denial: Denial): string {
  switch (denial.kind) {
    case 'ToolNotInManifest':
      return `denied: tool "${denial.tool}" is not in this host's manifest`;
    case 'ToolNotAllowed':
      return `denied: no policy rule allows tool "${denial.tool}" for role "${denial.role}"`;
    case 'PathNotAllowed':
      return `denied: no policy rule allows role "${denial.role}" to ${denial.access === 'Read' ? 'read' : 'write'} ${denial.path}`;
    case 'OutsideWriteScope':
      return `denied: ${denial.path} is outside this task's write scope`;
    case 'ReadOnlyMount':
      return `denied: ${denial.path} is on a read-only mount`;
    case 'ProtectedPath':
      return `denied: ${describeProtectedChange(denial)}`;
    case 'HookDenied':
      return `denied by hook "${denial.hook}": ${denial.reason}`;
    case 'Egress':
      // A hook's refusal is the deployment's rule, not the proxy's (26.3): say which.
      return denial.denial.kind === 'HookDenied' ? `denied: ${describeEgressDenial(denial.denial)}` : `denied by the egress proxy: ${describeEgressDenial(denial.denial)}`;
    case 'RoleNotInCatalogue':
      return `denied: role "${denial.role}" is not in the role catalogue`;
    case 'WouldWidenAuthority':
      return `denied: ${denial.detail}`;
    case 'NotFromCode':
      return `denied: tool "${denial.tool}" cannot be called from code`;
    case 'UnknownChild':
      return `denied: "${denial.child}" is not a child of this agent`;
    case 'NotSupported':
      return `denied: ${denial.feature} is not supported in this build`;
    case 'ExtensionNeedsExceedPolicy':
      return `denied: "${denial.extension}" needs ${describeExtensionNeed(denial.need)}, which no policy rule allows role "${denial.role}"`;
    case 'ToolNotAllowedBySkill':
      return `denied: tool "${denial.tool}" is not in the allowed-tools of ${denial.skills.length === 1 ? 'skill' : 'skills'} ${denial.skills.map((skill) => `"${skill}"`).join(', ')}, in use until this turn ends`;
  }
}

export function describeEgressDenial(denial: EgressDenial): string {
  switch (denial.kind) {
    case 'NoRule':
      return `no egress rule allows role "${denial.role}" to ${denial.method} https://${denial.host}${denial.path}`;
    case 'NotHttps':
      return `only HTTPS is allowed (${denial.url})`;
    case 'MalformedUrl':
      return `malformed URL (${denial.detail})`;
    case 'SecretInRequest':
      return `the request to ${denial.host} carries the value of secret "${denial.secret}", which no request may carry there: the proxy attaches secrets, callers never send them`;
    case 'SecretUnavailable':
      return `secret "${denial.secret}" is bound in configuration but could not be read from the secret store, or its value is empty or holds a line break, a NUL or a character a header cannot carry`;
    case 'CredentialUnavailable':
      return `the token of credential "${denial.secret}" could not be obtained: ${denial.detail}`;
    case 'PartialResponse':
      return 'the upstream answered with part of a resource (206) to a request that carried a secret; only whole responses are taken';
    case 'BudgetExceeded':
      return `the ${denial.scope === 'Session' ? 'session' : 'role'} egress budget for ${denial.budget.toLowerCase()} is exhausted`;
    case 'TooManyRedirects':
      return `more than ${denial.limit} redirects`;
    case 'ResponseTooLarge':
      return `the response exceeds ${denial.limit} bytes`;
    case 'HookDenied':
      return `the egress hook "${denial.hook}" refused ${denial.method} https://${denial.host}${denial.path}: ${denial.reason}`;
  }
}
