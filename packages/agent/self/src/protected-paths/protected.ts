// The protected-path list and the agent-writable list read together (18.4).
// Pure: the lists and a path in, what they say of it out. The matcher itself
// is the core's, shared with the read-only zones the host enforces.

import { agentAccess, matchesPattern, protectsSegments, repositoryPath } from '@fwa/core';
import type { AgentAccess, RepositoryPath } from '@fwa/core';
import type { ProtectedEntry } from './protected-paths.ts';
import type { WritableEntry } from './agent-writable.ts';

export { matchesPattern, repositoryPath };
export type { AgentAccess, RepositoryPath };

/** One path a change touches, and how: a file added where none was, changed, or removed (a rename is both). */
export interface PathChange {
  readonly path: string;
  readonly change: 'Added' | 'Modified' | 'Removed';
}

function patternsOf(writable: readonly WritableEntry[], effect: WritableEntry['effect']): readonly string[] {
  return writable.filter((entry) => entry.effect === effect).map((entry) => entry.pattern);
}

export type Protection =
  | { readonly kind: 'Unprotected' }
  /** `entries` are every entry that covers the path. `agent` is `Refused` when any of them refuses. */
  | { readonly kind: 'Protected'; readonly path: string; readonly agent: 'NeedsOwner' | 'Refused'; readonly covers: readonly string[] };

/**
 * What the list says about one path, its entries matched in any letter case. A
 * path that cannot be normalised is protected and refused: nothing is assumed about it.
 */
export function protectionOf(list: readonly ProtectedEntry[], path: string): Protection {
  const parsed = repositoryPath(path);
  if (parsed.kind === 'Unusable') return { kind: 'Protected', path, agent: 'Refused', covers: ['a path that is not inside the repository'] };
  const entries = list.filter((entry) => protectsSegments(entry.pattern, parsed.segments));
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
 * What the agent may do to a repository path (18.4, X12): `Write` when a
 * `Write` entry of `writable` covers it, `CreateOnly` when only a `CreateOnly`
 * entry does, and `None` when no entry does or an entry of `denied` does. Deny
 * beats allow; a path that cannot be normalised is `None`.
 */
export function agentAccessOf(writable: readonly WritableEntry[], denied: readonly ProtectedEntry[], path: string): AgentAccess {
  const parsed = repositoryPath(path);
  if (parsed.kind === 'Unusable') return 'None';
  return agentAccess(
    patternsOf(writable, 'Write'),
    patternsOf(writable, 'CreateOnly'),
    denied.map((entry) => entry.pattern),
    parsed.segments,
  );
}

/** Whether the agent may make any change to a repository path: add, change, rename or remove it. */
export function isAgentWritable(writable: readonly WritableEntry[], denied: readonly ProtectedEntry[], path: string): boolean {
  return agentAccessOf(writable, denied, path) === 'Write';
}

/** Why the agent may not make one change: protected entries cover the path, no writable entry does, or it may only add files there. */
export interface NotWritable {
  readonly path: string;
  /** What the protected entries that cover it protect; empty when only the writable list leaves it out. */
  readonly covers: readonly string[];
  /** The agent may add a file there, and this change changes or removes one that is there. */
  readonly addOnly: boolean;
}

/** The changes among `changes` the agent may not make, in the order given. */
export function notAgentWritable(writable: readonly WritableEntry[], denied: readonly ProtectedEntry[], changes: readonly PathChange[]): readonly NotWritable[] {
  const out: NotWritable[] = [];
  for (const { path, change } of changes) {
    const access = agentAccessOf(writable, denied, path);
    if (access === 'Write' || (access === 'CreateOnly' && change === 'Added')) continue;
    const found = protectionOf(denied, path);
    out.push({ path, covers: found.kind === 'Protected' ? found.covers : [], addOnly: access === 'CreateOnly' });
  }
  return out;
}

/** What a `NotWritable` says, for a person or the agent to read. */
export function describeNotWritable(outside: NotWritable): string {
  if (outside.addOnly) return 'a file that is there already, where the agent may only add files';
  return outside.covers.length === 0 ? 'on no entry of the agent-writable list' : outside.covers.join(', ');
}

/** The two lists' patterns, as the read-only zone of a proposal checkout takes them. */
export function checkoutLists(
  writable: readonly WritableEntry[],
  denied: readonly ProtectedEntry[],
): { readonly writable: readonly string[]; readonly createOnly: readonly string[]; readonly denied: readonly string[] } {
  return { writable: patternsOf(writable, 'Write'), createOnly: patternsOf(writable, 'CreateOnly'), denied: denied.map((entry) => entry.pattern) };
}
