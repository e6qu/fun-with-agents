// Why a call was refused. Every denial names what was missing (O1, E11).

import type { ActorId, HookName, RoleName, WorkspacePath } from './brand.ts';
import type { EgressDenial } from './egress.ts';

export type Denial =
  | { readonly kind: 'ToolNotInManifest'; readonly tool: string }
  | { readonly kind: 'ToolNotAllowed'; readonly tool: string; readonly role: RoleName }
  | { readonly kind: 'PathNotAllowed'; readonly path: WorkspacePath; readonly access: 'Read' | 'Write'; readonly role: RoleName }
  | { readonly kind: 'OutsideWriteScope'; readonly path: WorkspacePath }
  | { readonly kind: 'ReadOnlyMount'; readonly path: WorkspacePath }
  | { readonly kind: 'HookDenied'; readonly hook: HookName; readonly reason: string }
  | { readonly kind: 'Egress'; readonly denial: EgressDenial }
  | { readonly kind: 'RoleNotInCatalogue'; readonly role: string }
  | { readonly kind: 'WouldWidenAuthority'; readonly detail: string }
  | { readonly kind: 'NotFromCode'; readonly tool: string }
  | { readonly kind: 'UnknownChild'; readonly child: ActorId }
  | { readonly kind: 'NotSupported'; readonly feature: string };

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
    case 'HookDenied':
      return `denied by hook "${denial.hook}": ${denial.reason}`;
    case 'Egress':
      return `denied by the egress proxy: ${describeEgressDenial(denial.denial)}`;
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
      return `the request carries secret "${denial.secret}", which is not bound to ${denial.host}`;
    case 'SecretUnavailable':
      return `secret "${denial.secret}" is bound in configuration but could not be read from the secret store`;
    case 'BudgetExceeded':
      return `the ${denial.scope === 'Session' ? 'session' : 'role'} egress budget for ${denial.budget.toLowerCase()} is exhausted`;
    case 'TooManyRedirects':
      return `more than ${denial.limit} redirects`;
    case 'ResponseTooLarge':
      return `the response exceeds ${denial.limit} bytes`;
  }
}
