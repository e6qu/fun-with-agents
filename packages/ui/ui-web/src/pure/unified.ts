// A unified diff, as the session writes one for a turn or a layer (`fwa diff`,
// `fwa turns <n>`), read back into files and lines for showing (design 32.3).
// Only what is shown is read: the file's path, a note for a file named but not
// shown (a binary file), and its lines. A hunk's header is kept as a line, so
// that a reader sees where a hunk starts.

import type { DiffLine } from './diff.ts';

export interface UnifiedFile {
  readonly path: string;
  /** Set when the file's change is named but not shown line by line. */
  readonly note: string;
  readonly lines: readonly DiffLine[];
}

function pathOf(side: string): string {
  const path = side.trim();
  if (path.startsWith('a/') || path.startsWith('b/')) return path.slice(2);
  return path;
}

export function parseUnified(diff: string): readonly UnifiedFile[] {
  const files: { path: string; note: string; lines: DiffLine[] }[] = [];
  const lines = diff.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  let current: { path: string; note: string; lines: DiffLine[] } | undefined;
  let inHunk = false;
  // The lines the open hunk still holds, from its header's counts: until they are read, a line
  // starting "--- " is a removed line ("-- " in the file), not the next file's header.
  let left: { old: number; new: number } | undefined;
  const start = (path: string): void => {
    current = { path, note: '', lines: [] };
    files.push(current);
    inHunk = false;
    left = undefined;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.startsWith('diff --git ')) {
      const sides = line.slice('diff --git '.length);
      const at = sides.lastIndexOf(' b/');
      start(at < 0 ? sides : sides.slice(at + 3));
      continue;
    }
    const hunkOpen = left !== undefined && (left.old > 0 || left.new > 0);
    if (!hunkOpen && line.startsWith('--- ') && (lines[index + 1] ?? '').startsWith('+++ ')) {
      const before = pathOf(line.slice(4));
      const after = pathOf((lines[index + 1] ?? '').slice(4));
      const path = after === '/dev/null' ? before : after;
      if (current === undefined || inHunk || current.path !== path) start(path);
      index += 1;
      continue;
    }
    if (current === undefined) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
      // "@@ -a,b +c,d @@", a count left out being 1; a header without counts leaves the hunk's end unknown.
      const counts = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      left = counts === null ? undefined : { old: Number(counts[1] ?? '1'), new: Number(counts[2] ?? '1') };
      current.lines.push({ kind: 'Same', text: line });
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) current.note = 'A binary file: its change is not shown.';
      continue;
    }
    if (line.startsWith('+')) {
      current.lines.push({ kind: 'Added', text: line.slice(1) });
      if (left !== undefined) left.new -= 1;
    } else if (line.startsWith('-')) {
      current.lines.push({ kind: 'Removed', text: line.slice(1) });
      if (left !== undefined) left.old -= 1;
    } else if (line.startsWith(' ')) {
      current.lines.push({ kind: 'Same', text: line.slice(1) });
      if (left !== undefined) {
        left.old -= 1;
        left.new -= 1;
      }
    }
    // "\ No newline at end of file", and anything else in a hunk, is not a line of the file.
  }
  return files;
}

/**
 * Main's changes, turn by turn (32.3): main was forked from no layer, so its
 * changes are the diffs of its kept turns, each the turn's net change. A file
 * changed in one turn shows that turn's lines; one changed in several shows
 * each turn's lines under a line that names the turn.
 */
export function turnsChanges(turns: readonly { readonly turn: number; readonly diff: string }[]): readonly UnifiedFile[] {
  const byPath = new Map<string, { turn: number; file: UnifiedFile }[]>();
  for (const { turn, diff } of [...turns].sort((a, b) => a.turn - b.turn)) {
    for (const file of parseUnified(diff)) byPath.set(file.path, [...(byPath.get(file.path) ?? []), { turn, file }]);
  }
  return [...byPath.entries()].map(([path, changes]) => {
    if (changes.length === 1 && changes[0] !== undefined) return changes[0].file;
    const note = changes.find((change) => change.file.note !== '')?.file.note ?? '';
    return { path, note, lines: changes.flatMap(({ turn, file }) => [{ kind: 'Same' as const, text: `Turn ${turn}` }, ...file.lines]) };
  });
}
