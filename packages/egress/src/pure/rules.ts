// Rule matching (design 24.2, E2). Default deny: no matching rule, no request.

import { none, some } from '@fwa/core';
import type { EgressRule, HttpMethod, HttpsUrl, Option, RoleName, RulePath } from '@fwa/core';

/**
 * True when `path` is `prefix` itself or lies beneath it. `/repos/x` covers
 * `/repos/x` and `/repos/x/y` and does not cover `/repos/xy`. A prefix ending
 * in `/` covers only what lies beneath it. Both sides are in the normal form of
 * `normalisePath`; the comparison is exact and case-sensitive.
 */
export function pathWithinPrefix(path: string, prefix: string): boolean {
  if (!prefix.startsWith('/')) return false;
  if (prefix.endsWith('/')) return path.startsWith(prefix);
  return path === prefix || path.startsWith(`${prefix}/`);
}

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
