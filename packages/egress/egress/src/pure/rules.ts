// Rule matching (design 24.2, E2). Default deny: no matching rule, no request.

import { none, pathWithinPrefix, some } from '@fwa/core';
import type { EgressRule, HttpMethod, HttpsUrl, Option, RoleName, RulePath } from '@fwa/core';

// Defined in core, where an extension's declared needs are matched against the same rules (O1).
export { pathWithinPrefix };

/** True when a rule's path form allows `path`. An exact rule allows its one path and nothing beneath it. */
export function pathAllowed(path: string, allowed: RulePath): boolean {
  switch (allowed.kind) {
    case 'Prefix':
      return pathWithinPrefix(path, allowed.prefix);
    case 'Exact':
      return allowed.path.startsWith('/') && path === allowed.path;
  }
}

/**
 * The first rule, in configuration order, that allows the role, the exact host,
 * the method and the path. A rule must match completely.
 */
export function matchRule(
  rules: readonly EgressRule[],
  role: RoleName,
  method: HttpMethod,
  url: HttpsUrl,
): Option<EgressRule> {
  for (const rule of rules) {
    if (!rule.roles.includes(role)) continue;
    if (rule.host !== url.host) continue;
    if (!rule.methods.includes(method)) continue;
    if (!pathAllowed(url.path, rule.path)) continue;
    return some(rule);
  }
  return none;
}
