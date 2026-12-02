// Glob matching over paths relative to a base directory.
//
//   *        any run of characters within one path segment (may be empty)
//   **       as a whole segment: zero or more segments
//   ?        exactly one character within a segment
//   [a-z]    one character from a set; [!a-z] or [^a-z] one character not in it
//   {a,b}    either alternative; alternatives may nest and may contain `/`
//   \x       the character x, literally
//
// A leading dot is not special. Matching is by code point.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';

export interface GlobError {
  readonly detail: string;
}

interface CharRange {
  readonly from: number;
  readonly to: number;
}

type Part =
  | { readonly kind: 'Char'; readonly char: string }
  | { readonly kind: 'AnyChar' }
  | { readonly kind: 'AnyRun' }
  | { readonly kind: 'Class'; readonly negated: boolean; readonly ranges: readonly CharRange[] };

type Segment = { readonly kind: 'AnyDepth' } | { readonly kind: 'Name'; readonly parts: readonly Part[] };

export interface Glob {
  /** One list of segments per brace alternative. */
  readonly alternatives: readonly (readonly Segment[])[];
}

const MAX_ALTERNATIVES = 256;

/** Index of the `]` closing the class that opens at `open`, or -1. */
function classEnd(chars: readonly string[], open: number): number {
  let i = open + 1;
  if (chars[i] === '!' || chars[i] === '^') i++;
  if (chars[i] === ']') i++;
  for (; i < chars.length; i++) {
    if (chars[i] === '\\') i++;
    else if (chars[i] === ']') return i;
  }
  return -1;
}

interface BraceGroup {
  readonly open: number;
  readonly close: number;
  readonly alternatives: readonly string[];
}

type BraceScan = { readonly kind: 'NoBrace' } | { readonly kind: 'Group'; readonly group: BraceGroup };

function firstBraceGroup(chars: readonly string[]): Result<BraceScan, GlobError> {
  let open = -1;
  let depth = 0;
  let pieceStart = 0;
  const alternatives: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\\') {
      i++;
    } else if (ch === '[') {
      const end = classEnd(chars, i);
      if (end < 0) return err({ detail: 'unclosed [' });
      i = end;
    } else if (ch === '{') {
      if (depth === 0) {
        open = i;
        pieceStart = i + 1;
      }
      depth++;
    } else if (ch === ',' && depth === 1) {
      alternatives.push(chars.slice(pieceStart, i).join(''));
      pieceStart = i + 1;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) {
        alternatives.push(chars.slice(pieceStart, i).join(''));
        return ok({ kind: 'Group', group: { open, close: i, alternatives } });
      }
    }
  }
  if (depth > 0) return err({ detail: 'unclosed {' });
  return ok({ kind: 'NoBrace' });
}

function expandBraces(pattern: string): Result<readonly string[], GlobError> {
  const done: string[] = [];
  const pending: string[] = [pattern];
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === undefined) break;
    const chars = Array.from(next);
    const scan = firstBraceGroup(chars);
    if (!scan.ok) return scan;
    if (scan.value.kind === 'NoBrace') {
      done.push(next);
    } else {
      const { open, close, alternatives } = scan.value.group;
      const prefix = chars.slice(0, open).join('');
      const suffix = chars.slice(close + 1).join('');
      // Pushed in reverse so that alternatives come out in the order written.
      for (const alternative of [...alternatives].reverse()) pending.push(`${prefix}${alternative}${suffix}`);
    }
    if (done.length + pending.length > MAX_ALTERNATIVES) {
      return err({ detail: `more than ${MAX_ALTERNATIVES} brace alternatives` });
    }
  }
  return ok(done);
}

function codePoint(char: string): number {
  return char.codePointAt(0) ?? 0;
}

function parseClass(chars: readonly string[], open: number, close: number): Part {
  let i = open + 1;
  const negated = chars[i] === '!' || chars[i] === '^';
  if (negated) i++;
  const members: string[] = [];
  const literal: boolean[] = [];
  for (; i < close; i++) {
    const ch = chars[i];
    if (ch === undefined) break;
    if (ch === '\\' && i + 1 < close) {
      i++;
      members.push(chars[i] ?? '\\');
      literal.push(true);
    } else {
      members.push(ch);
      literal.push(false);
    }
  }
  const ranges: CharRange[] = [];
  for (let k = 0; k < members.length; k++) {
    const from = codePoint(members[k] ?? '');
    const dash = members[k + 1] === '-' && literal[k + 1] === false;
    const upper = members[k + 2];
    if (dash && upper !== undefined) {
      ranges.push({ from, to: codePoint(upper) });
      k += 2;
    } else {
      ranges.push({ from, to: from });
    }
  }
  return { kind: 'Class', negated, ranges };
}

function parseSegment(chars: readonly string[]): Result<Segment, GlobError> {
  if (chars.length === 0) return err({ detail: 'empty path segment' });
  const text = chars.join('');
  if (text === '**') return ok({ kind: 'AnyDepth' });
  if (text === '.' || text === '..') return err({ detail: `"${text}" is not allowed as a path segment` });
  const parts: Part[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === undefined) break;
    if (ch === '\\') {
      const escaped = chars[i + 1];
      if (escaped === undefined) return err({ detail: 'trailing \\' });
      parts.push({ kind: 'Char', char: escaped });
      i++;
    } else if (ch === '*') {
      if (parts[parts.length - 1]?.kind !== 'AnyRun') parts.push({ kind: 'AnyRun' });
    } else if (ch === '?') {
      parts.push({ kind: 'AnyChar' });
    } else if (ch === '[') {
      const end = classEnd(chars, i);
      if (end < 0) return err({ detail: 'unclosed [' });
      parts.push(parseClass(chars, i, end));
      i = end;
    } else {
      parts.push({ kind: 'Char', char: ch });
    }
  }
  return ok({ kind: 'Name', parts });
}

function parseAlternative(pattern: string): Result<readonly Segment[], GlobError> {
  const chars = Array.from(pattern);
  const segments: Segment[] = [];
  let start = 0;
  for (let i = 0; i <= chars.length; i++) {
    const ch = chars[i];
    if (ch === '\\' && i + 1 < chars.length) {
      i++;
      continue;
    }
    if (ch === '[') {
      const end = classEnd(chars, i);
      if (end < 0) return err({ detail: 'unclosed [' });
      if (chars.slice(i, end).includes('/')) return err({ detail: '/ inside [...]' });
      i = end;
      continue;
    }
    if (ch === '/' || i === chars.length) {
      const segment = parseSegment(chars.slice(start, i));
      if (!segment.ok) return segment;
      segments.push(segment.value);
      start = i + 1;
    }
  }
  return ok(segments);
}

export function parseGlob(pattern: string): Result<Glob, GlobError> {
  if (pattern === '') return err({ detail: 'empty pattern' });
  const expanded = expandBraces(pattern);
  if (!expanded.ok) return expanded;
  const alternatives: (readonly Segment[])[] = [];
  for (const text of expanded.value) {
    const parsed = parseAlternative(text);
    if (!parsed.ok) return parsed;
    alternatives.push(parsed.value);
  }
  return ok({ alternatives });
}

function partMatches(part: Part, char: string): boolean {
  switch (part.kind) {
    case 'Char':
      return part.char === char;
    case 'AnyChar':
      return true;
    case 'AnyRun':
      return true;
    case 'Class': {
      const code = codePoint(char);
      const inside = part.ranges.some((range) => code >= range.from && code <= range.to);
      return inside !== part.negated;
    }
  }
}

function nameMatches(parts: readonly Part[], name: string): boolean {
  const chars = Array.from(name);
  let p = 0;
  let c = 0;
  let starPart = -1;
  let starChar = 0;
  while (c < chars.length) {
    const part = parts[p];
    const char = chars[c] ?? '';
    if (part !== undefined && part.kind === 'AnyRun') {
      starPart = p;
      starChar = c;
      p++;
    } else if (part !== undefined && partMatches(part, char)) {
      p++;
      c++;
    } else if (starPart >= 0) {
      p = starPart + 1;
      starChar++;
      c = starChar;
    } else {
      return false;
    }
  }
  while (parts[p]?.kind === 'AnyRun') p++;
  return p === parts.length;
}

/**
 * Where a match stands after some leading segments of a path: for each
 * alternative, the segment positions that could come next. Walking a tree
 * carries one of these per directory, so whole subtrees are skipped.
 */
export interface GlobProgress {
  readonly positions: readonly (readonly number[])[];
}

function close(segments: readonly Segment[], positions: readonly number[]): readonly number[] {
  const seen = new Set<number>();
  const stack = [...positions];
  while (stack.length > 0) {
    const position = stack.pop();
    if (position === undefined || seen.has(position)) continue;
    seen.add(position);
    // `**` may stand for no segment at all.
    if (segments[position]?.kind === 'AnyDepth') stack.push(position + 1);
  }
  return [...seen].sort((a, b) => a - b);
}

export function globStart(glob: Glob): GlobProgress {
  return { positions: glob.alternatives.map((segments) => close(segments, [0])) };
}

/** Advances past one path segment. */
export function globStep(glob: Glob, progress: GlobProgress, name: string): GlobProgress {
  const positions = glob.alternatives.map((segments, index) => {
    const next: number[] = [];
    for (const position of progress.positions[index] ?? []) {
      const segment = segments[position];
      if (segment === undefined) continue;
      if (segment.kind === 'AnyDepth') next.push(position);
      else if (nameMatches(segment.parts, name)) next.push(position + 1);
    }
    return close(segments, next);
  });
  return { positions };
}

/** True when the segments consumed so far are a complete match. */
export function globAccepts(glob: Glob, progress: GlobProgress): boolean {
  return glob.alternatives.some((segments, index) => (progress.positions[index] ?? []).includes(segments.length));
}

/** True when some longer path could still match, so a directory is worth descending into. */
export function globCanDescend(glob: Glob, progress: GlobProgress): boolean {
  return glob.alternatives.some((segments, index) =>
    (progress.positions[index] ?? []).some((position) => position < segments.length),
  );
}

/** Matches a relative path such as `src/a/b.ts`. The empty path is the base itself. */
export function matchGlob(glob: Glob, relative: string): boolean {
  let progress = globStart(glob);
  if (relative !== '') {
    for (const name of relative.split('/')) progress = globStep(glob, progress, name);
  }
  return globAccepts(glob, progress);
}
