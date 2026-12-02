// Grep line matching. The shell decodes file content piece by piece and feeds
// the text here; lines are assembled across pieces and tested one at a time.

import { err, ok } from '@fwa/core';
import type { GrepMatch, Result, WorkspacePath } from '@fwa/core';

export interface GrepPatternError {
  readonly detail: string;
}

export interface GrepMatcher {
  readonly matches: (line: string) => boolean;
}

/** `pattern` is a JavaScript regular expression source. It is compiled without the `u` flag. */
export function compileGrep(pattern: string, caseSensitive: boolean): Result<GrepMatcher, GrepPatternError> {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, caseSensitive ? '' : 'i');
  } catch (cause) {
    return err({ detail: cause instanceof Error ? cause.message : 'not a regular expression' });
  }
  return ok({ matches: (line) => regex.test(line) });
}

/** Where a scan of one file stands. */
export interface GrepProgress {
  /** Text after the last line break seen: the start of a line not yet complete. */
  readonly carry: string;
  /** Lines completed so far. */
  readonly lines: number;
}

export const grepStart: GrepProgress = { carry: '', lines: 0 };

export interface GrepStep {
  readonly progress: GrepProgress;
  readonly matches: readonly GrepMatch[];
  /** `Full` when a further match was found after `room` ran out: the scan stops here. */
  readonly room: 'Left' | 'Full';
}

export interface GrepSettings {
  readonly matcher: GrepMatcher;
  readonly path: WorkspacePath;
  readonly maxLineLength: number;
}

function testLines(
  settings: GrepSettings,
  lines: readonly string[],
  firstLine: number,
  room: number,
): { readonly matches: GrepMatch[]; readonly room: 'Left' | 'Full' } {
  const matches: GrepMatch[] = [];
  for (const [index, raw] of lines.entries()) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!settings.matcher.matches(line)) continue;
    if (matches.length >= room) return { matches, room: 'Full' };
    matches.push({ path: settings.path, line: firstLine + index, text: line.slice(0, settings.maxLineLength) });
  }
  return { matches, room: 'Left' };
}

/** Tests the lines that `text` completes. At most `room` matches are returned. */
export function grepFeed(settings: GrepSettings, progress: GrepProgress, text: string, room: number): GrepStep {
  const pieces = `${progress.carry}${text}`.split('\n');
  const carry = pieces.pop() ?? '';
  const tested = testLines(settings, pieces, progress.lines + 1, room);
  return { progress: { carry, lines: progress.lines + pieces.length }, matches: tested.matches, room: tested.room };
}

/** Tests the last line when the file does not end with a line break. */
export function grepEnd(settings: GrepSettings, progress: GrepProgress, room: number): GrepStep {
  if (progress.carry === '') return { progress, matches: [], room: 'Left' };
  const tested = testLines(settings, [progress.carry], progress.lines + 1, room);
  return { progress: { carry: '', lines: progress.lines + 1 }, matches: tested.matches, room: tested.room };
}
