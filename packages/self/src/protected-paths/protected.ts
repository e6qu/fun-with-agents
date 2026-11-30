// The matcher for the protected-path list (18.4). Pure: a list and a path in,
// the entries that cover the path out.

import type { ProtectedEntry } from './protected-paths.ts';

/** Matches one segment against a segment pattern in which `*` is any run of characters. */
function segmentMatches(pattern: string, segment: string): boolean {
  const parts = pattern.split('*');
  const first = parts[0];
  if (first === undefined) return false;
  if (parts.length === 1) return pattern === segment;
  if (!segment.startsWith(first)) return false;
  let at = first.length;
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined) return false;
    if (index === parts.length - 1) {
      // The last literal must end the segment, after everything already matched.
      return segment.length - part.length >= at && segment.endsWith(part);
    }
    const found = segment.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return true;
}

function segmentsMatch(pattern: readonly string[], p: number, path: readonly string[], s: number): boolean {
  const head = pattern[p];
  if (head === undefined) return s === path.length;
  if (head === '**') {
    for (let skip = s; skip <= path.length; skip += 1) {
      if (segmentsMatch(pattern, p + 1, path, skip)) return true;
    }
    return false;
  }
  const segment = path[s];
  if (segment === undefined) return false;
  return segmentMatches(head, segment) && segmentsMatch(pattern, p + 1, path, s + 1);
}

/**
 * A repository path in the one form the matcher compares: no leading `./` or
 * `/`, forward slashes, no empty, `.` or `..` segment. A path that climbs out
 * (`..`) has no such form: it is `Unusable`, and the caller treats it as protected.
 */
export type RepositoryPath = { readonly kind: 'Path'; readonly segments: readonly string[] } | { readonly kind: 'Unusable'; readonly path: string };

export function repositoryPath(path: string): RepositoryPath {
  const segments: string[] = [];
  for (const segment of path.split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return { kind: 'Unusable', path };
    segments.push(segment);
  }
  return segments.length === 0 ? { kind: 'Unusable', path } : { kind: 'Path', segments };
}

export function matchesPattern(pattern: string, path: string): boolean {
  const parsed = repositoryPath(path);
  if (parsed.kind === 'Unusable') return false;
  return segmentsMatch(pattern.split('/'), 0, parsed.segments, 0);
}

export type Protection =
  | { readonly kind: 'Unprotected' }
  /** `entries` are every entry that covers the path. `agent` is `Refused` when any of them refuses. */
  | { readonly kind: 'Protected'; readonly path: string; readonly agent: 'NeedsOwner' | 'Refused'; readonly covers: readonly string[] };

/** What the list says about one path. A path that cannot be normalised is protected and refused: nothing is assumed about it. */
export function protectionOf(list: readonly ProtectedEntry[], path: string): Protection {
  const parsed = repositoryPath(path);
  if (parsed.kind === 'Unusable') return { kind: 'Protected', path, agent: 'Refused', covers: ['a path that is not inside the repository'] };
  const entries = list.filter((entry) => segmentsMatch(entry.pattern.split('/'), 0, parsed.segments, 0));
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
