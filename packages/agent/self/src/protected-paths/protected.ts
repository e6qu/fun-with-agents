// The protected-path list and the agent-writable list read together (18.4).
// Pure: the lists and a path in, what they say of it out. The matcher itself
// is the core's, shared with the read-only zones the host enforces.

import { agentMayWrite, matchesPattern, patternMatchesSegments, repositoryPath } from '@fwa/core';
import type { RepositoryPath } from '@fwa/core';
import type { ProtectedEntry } from './protected-paths.ts';
import type { WritableEntry } from './agent-writable.ts';

export { matchesPattern, repositoryPath };
export type { RepositoryPath };

export type Protection =
  | { readonly kind: 'Unprotected' }
  /** `entries` are every entry that covers the path. `agent` is `Refused` when any of them refuses. */
  | { readonly kind: 'Protected'; readonly path: string; readonly agent: 'NeedsOwner' | 'Refused'; readonly covers: readonly string[] };

/** What the list says about one path. A path that cannot be normalised is protected and refused: nothing is assumed about it. */
export function protectionOf(list: readonly ProtectedEntry[], path: string): Protection {
  const parsed = repositoryPath(path);
  if (parsed.kind === 'Unusable') return { kind: 'Protected', path, agent: 'Refused', covers: ['a path that is not inside the repository'] };
  const entries = list.filter((entry) => patternMatchesSegments(entry.pattern, parsed.segments));
  if (entries.length === 0) return { kind: 'Unprotected' };
  const covers: string[] = [];
  for (const entry of entries) {
    if (!covers.includes(entry.covers)) covers.push(entry.covers);
  }
  return { kind: 'Protected', path, agent: entries.some((entry) => entry.agent === 'Refused') ? 'Refused' : 'NeedsOwner', covers };
}

export interface ProtectedTouch {
  readonly path: string;
  readonly agent: 'NeedsOwner' | 'Refused';
  readonly covers: readonly string[];
}

/** The protected paths among `paths`, in the order given. */
export function protectedAmong(list: readonly ProtectedEntry[], paths: readonly string[]): readonly ProtectedTouch[] {
  const out: ProtectedTouch[] = [];
  for (const path of paths) {
    const found = protectionOf(list, path);
    if (found.kind === 'Protected') out.push({ path: found.path, agent: found.agent, covers: found.covers });
  }
  return out;
}

/**
 * Whether the agent may write a repository path (18.4, X12): an entry of
 * `writable` covers it and no entry of `denied` does. Deny beats allow; a path
 * neither covers, or one that cannot be normalised, is not writable.
 */
export function isAgentWritable(writable: readonly WritableEntry[], denied: readonly ProtectedEntry[], path: string): boolean {
  const parsed = repositoryPath(path);
  if (parsed.kind === 'Unusable') return false;
  return agentMayWrite(
    writable.map((entry) => entry.pattern),
    denied.map((entry) => entry.pattern),
    parsed.segments,
  );
}

/** Why the agent may not write one path: protected entries cover it, or no writable entry does. */
export interface NotWritable {
  readonly path: string;
  /** What the protected entries that cover it protect; empty when only the writable list leaves it out. */
  readonly covers: readonly string[];
}

/** The paths among `paths` the agent may not write, in the order given. */
export function notAgentWritable(writable: readonly WritableEntry[], denied: readonly ProtectedEntry[], paths: readonly string[]): readonly NotWritable[] {
  const out: NotWritable[] = [];
  for (const path of paths) {
    if (isAgentWritable(writable, denied, path)) continue;
    const found = protectionOf(denied, path);
    out.push({ path, covers: found.kind === 'Protected' ? found.covers : [] });
  }
  return out;
}

/** The two lists' patterns, as the read-only zone of a proposal checkout takes them. */
export function checkoutLists(writable: readonly WritableEntry[], denied: readonly ProtectedEntry[]): { readonly writable: readonly string[]; readonly denied: readonly string[] } {
  return { writable: writable.map((entry) => entry.pattern), denied: denied.map((entry) => entry.pattern) };
}
