// Protected paths (18.4, 30.1): the pattern matcher that the protected-path
// list, the agent-writable list and a project's `project.protectedPaths` all
// share, and the read-only zones of a workspace that the host enforces on
// every write a tool or a program makes.
//
// A pattern is a path relative to some root. `*` stands for any run of
// characters within one segment; a segment that is exactly `**` stands for any
// number of segments, none included. Nothing else is special.
//
// Pure, and importing nothing: CI loads this file from the base branch with no
// dependency installed (`scripts/check-protected-paths.ts`).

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
 * The places in `pattern` that matching it against all of `path` can leave
 * off at: an index into the pattern's segments, `pattern.length` when the
 * whole pattern was used. A `**` that is still taking segments counts as
 * left off at itself.
 */
function leftOffAt(pattern: readonly string[], path: readonly string[]): ReadonlySet<number> {
  let at = new Set<number>([0]);
  const closed = (positions: ReadonlySet<number>): Set<number> => {
    // A `**` may take no segment: the position after it is reached too.
    const out = new Set<number>(positions);
    for (const position of positions) {
      for (let next = position; pattern[next] === '**'; next += 1) out.add(next + 1);
    }
    return out;
  };
  at = closed(at);
  for (const segment of path) {
    const next = new Set<number>();
    for (const position of at) {
      const head = pattern[position];
      if (head === undefined) continue;
      if (head === '**') next.add(position);
      else if (segmentMatches(head, segment)) next.add(position + 1);
    }
    at = closed(next);
    if (at.size === 0) break;
  }
  return at;
}

/**
 * A path in the one form the matcher compares: no leading `./` or `/`, forward
 * slashes, no empty, `.` or `..` segment. A path that climbs out (`..`), or
 * names nothing, has no such form: it is `Unusable`, and every caller treats it
 * as protected.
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

/** Whether `pattern` matches exactly these segments. */
export function patternMatchesSegments(pattern: string, segments: readonly string[]): boolean {
  return segmentsMatch(pattern.split('/'), 0, segments, 0);
}

export function matchesPattern(pattern: string, path: string): boolean {
  const parsed = repositoryPath(path);
  if (parsed.kind === 'Unusable') return false;
  return patternMatchesSegments(pattern, parsed.segments);
}

/** Whether `pattern` matches some path strictly beneath the directory `segments` (none: the root). */
export function patternMatchesBeneath(pattern: string, segments: readonly string[]): boolean {
  const split = pattern.split('/');
  for (const position of leftOffAt(split, segments)) {
    // Any segment of a pattern matches some name, so what is left of it matches some path beneath.
    if (position < split.length) return true;
  }
  return false;
}

/** Whether `pattern` matches every path strictly beneath the directory `segments`: what is left of it is `**` alone. */
export function patternCoversBeneath(pattern: string, segments: readonly string[]): boolean {
  const split = pattern.split('/');
  for (const position of leftOffAt(split, segments)) {
    if (position < split.length && split.slice(position).every((segment) => segment === '**')) return true;
  }
  return false;
}

/** Why a pattern cannot be used, or nothing when it can: it is relative, and has no empty, `.` or `..` segment. */
export function patternProblem(pattern: string): string | undefined {
  if (pattern === '') return 'it is empty';
  if (pattern.startsWith('/')) return 'it starts with "/"; a pattern is relative to the root it is given for';
  if (pattern.includes('\\')) return 'it holds a backslash; segments are separated by "/"';
  for (const segment of pattern.split('/')) {
    if (segment === '') return 'it has an empty segment';
    if (segment === '.' || segment === '..') return `it has a "${segment}" segment`;
    if (segment.includes('**') && segment !== '**') return `"${segment}": "**" stands alone as a segment`;
  }
  return undefined;
}

// --- the agent-writable list (18.4) ------------------------------------------------------

/**
 * Whether the agent may write a repository path: a pattern of `writable`
 * covers it and no pattern of `denied` does. Deny beats allow, and a path on
 * neither list is not writable: a new path needs the owner until it is classified.
 */
export function agentMayWrite(writable: readonly string[], denied: readonly string[], segments: readonly string[]): boolean {
  if (denied.some((pattern) => patternMatchesSegments(pattern, segments))) return false;
  return writable.some((pattern) => patternMatchesSegments(pattern, segments));
}

/**
 * What the agent may do to a repository path. `Write`: anything. `CreateOnly`:
 * add a file where none is, and never change, rename, remove or chmod one that
 * is there. `None`: nothing. A pattern of `denied` beats both lists, and
 * `writable` beats `createOnly`, so a package whose whole tree is writable keeps
 * its tests writable too.
 */
export type AgentAccess = 'Write' | 'CreateOnly' | 'None';

export function agentAccess(writable: readonly string[], createOnly: readonly string[], denied: readonly string[], segments: readonly string[]): AgentAccess {
  if (denied.some((pattern) => patternMatchesSegments(pattern, segments))) return 'None';
  if (writable.some((pattern) => patternMatchesSegments(pattern, segments))) return 'Write';
  return createOnly.some((pattern) => patternMatchesSegments(pattern, segments)) ? 'CreateOnly' : 'None';
}

/** Whether the agent may write everything that can lie beneath the directory `segments`. */
export function agentMayWriteBeneath(writable: readonly string[], denied: readonly string[], segments: readonly string[]): boolean {
  if (denied.some((pattern) => patternMatchesBeneath(pattern, segments))) return false;
  return writable.some((pattern) => patternCoversBeneath(pattern, segments));
}
