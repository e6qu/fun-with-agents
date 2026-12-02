// Unified diffs and patches that `git apply` accepts (30.1): what `fwa diff`
// shows, `fwa export --patch` writes and the `diff` tool gives the agent. Pure:
// what needs a host (SHA-1 of a git blob, zlib's deflate) is computed by the
// caller and passed in.

import { utf8Decode, utf8Encode } from '../base/bytes.ts';
import type { Option } from '../base/result.ts';

/** Lines of context around each change, as `git diff` gives. */
export const CONTEXT_LINES = 3;

/**
 * Beyond this many lines added and removed, a file's diff is one hunk that
 * removes every old line and adds every new one: still a correct patch, and
 * the cost of finding a shorter one stays bounded.
 */
export const MAX_EDIT_DISTANCE = 1000;

/** One file's change, ready to be written as part of a patch. */
export type PatchFile =
  | { readonly kind: 'Text'; readonly path: string; readonly before: string | undefined; readonly after: string | undefined }
  | {
      readonly kind: 'Binary';
      readonly path: string;
      readonly change: 'Added' | 'Modified' | 'Removed';
      /** The git blob ids (SHA-1, hex) of the old and new content; forty zeros for a side that does not exist. */
      readonly beforeId: string;
      readonly afterId: string;
      /** The new content's size and its zlib deflate (git's "literal" hunk). Empty content for a removed file. */
      readonly size: number;
      readonly deflated: Uint8Array;
    };

export const MISSING_BLOB = '0000000000000000000000000000000000000000';

/** Text as git counts it: valid UTF-8 with no NUL byte. Anything else goes in a patch as binary. */
export function textOf(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : undefined;
}

type Edit = { readonly kind: 'Same' | 'Remove' | 'Add'; readonly line: string };

/** Each line with its newline, so a last line without one differs from the same line with one. */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Myers' O(ND) diff, from the front: the shortest edit script, or undefined beyond `limit` edits. */
function myers(a: readonly string[], b: readonly string[], limit: number): Edit[] | undefined {
  const n = a.length;
  const m = b.length;
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  const at = (array: Int32Array, k: number): number => array[offset + k] ?? 0;
  let found = -1;
  for (let d = 0; d <= limit && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && at(v, k - 1) < at(v, k + 1)) ? at(v, k + 1) : at(v, k - 1) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return undefined;
  const edits: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d--) {
    const before = trace[d];
    if (before === undefined) throw new Error('diff: the trace is shorter than the script');
    const k = x - y;
    const previousK = k === -d || (k !== d && at(before, k - 1) < at(before, k + 1)) ? k + 1 : k - 1;
    const previousX = at(before, previousK);
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      edits.push({ kind: 'Same', line: a[x - 1] ?? '' });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === previousX) edits.push({ kind: 'Add', line: b[y - 1] ?? '' });
      else edits.push({ kind: 'Remove', line: a[x - 1] ?? '' });
    }
    x = previousX;
    y = previousY;
  }
  return edits.reverse();
}

function lineEdits(before: string, after: string): Edit[] {
  const a = splitLines(before);
  const b = splitLines(after);
  // The common head and tail cost nothing to find and need not enter the search.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const middleA = a.slice(head, a.length - tail);
  const middleB = b.slice(head, b.length - tail);
  const middle = myers(middleA, middleB, MAX_EDIT_DISTANCE) ?? [
    ...middleA.map((line): Edit => ({ kind: 'Remove', line })),
    ...middleB.map((line): Edit => ({ kind: 'Add', line })),
  ];
  return [
    ...a.slice(0, head).map((line): Edit => ({ kind: 'Same', line })),
    ...middle,
    ...a.slice(a.length - tail).map((line): Edit => ({ kind: 'Same', line })),
  ];
}

function range(before: number, count: number): string {
  if (count === 0) return `${before},0`;
  if (count === 1) return `${before + 1}`;
  return `${before + 1},${count}`;
}

function hunkLine(prefix: string, line: string): string {
  return line.endsWith('\n') ? `${prefix}${line}` : `${prefix}${line}\n\\ No newline at end of file\n`;
}

/** The hunks of a unified diff of two texts; empty when they are equal. */
export function unifiedHunks(before: string, after: string): string {
  const edits = lineEdits(before, after);
  const oldBefore: number[] = [];
  const newBefore: number[] = [];
  let olds = 0;
  let news = 0;
  for (const edit of edits) {
    oldBefore.push(olds);
    newBefore.push(news);
    if (edit.kind !== 'Add') olds++;
    if (edit.kind !== 'Remove') news++;
  }
  const changed = edits.flatMap((edit, index) => (edit.kind === 'Same' ? [] : [index]));
  let out = '';
  let next = 0;
  while (next < changed.length) {
    const first = changed[next] ?? 0;
    let last = first;
    next++;
    while (next < changed.length && (changed[next] ?? 0) - last <= 2 * CONTEXT_LINES) {
      last = changed[next] ?? last;
      next++;
    }
    const from = Math.max(0, first - CONTEXT_LINES);
    const to = Math.min(edits.length, last + 1 + CONTEXT_LINES);
    const lines = edits.slice(from, to);
    const oldCount = lines.filter((edit) => edit.kind !== 'Add').length;
    const newCount = lines.filter((edit) => edit.kind !== 'Remove').length;
    out += `@@ -${range(oldBefore[from] ?? 0, oldCount)} +${range(newBefore[from] ?? 0, newCount)} @@\n`;
    for (const edit of lines) out += hunkLine(edit.kind === 'Same' ? ' ' : edit.kind === 'Remove' ? '-' : '+', edit.line);
  }
  return out;
}

/** A path as git writes it in a patch: quoted, with C escapes, when it has a byte git would quote. */
export function quotePath(prefix: string, path: string): string {
  const whole = `${prefix}${path}`;
  if (!/["\\\u0000-\u001f\u007f-￿]/.test(whole)) return whole;
  let out = '"';
  for (const byte of utf8Encode(whole)) {
    if (byte === 0x22) out += '\\"';
    else if (byte === 0x5c) out += '\\\\';
    else if (byte === 0x09) out += '\\t';
    else if (byte === 0x0a) out += '\\n';
    else if (byte < 0x20 || byte >= 0x7f) out += `\\${byte.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(byte);
  }
  return `${out}"`;
}

const BASE85 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~';

/** Git's base85 lines: each up to 52 bytes, led by a letter for its length. */
export function base85Lines(data: Uint8Array): string {
  let out = '';
  for (let start = 0; start < data.length; start += 52) {
    const chunk = data.subarray(start, Math.min(data.length, start + 52));
    out += chunk.length <= 26 ? String.fromCharCode(0x41 + chunk.length - 1) : String.fromCharCode(0x61 + chunk.length - 27);
    for (let group = 0; group < chunk.length; group += 4) {
      let value = 0;
      for (let index = 0; index < 4; index++) value = value * 256 + (chunk[group + index] ?? 0);
      let digits = '';
      for (let index = 0; index < 5; index++) {
        digits = (BASE85[value % 85] ?? '') + digits;
        value = Math.floor(value / 85);
      }
      out += digits;
    }
    out += '\n';
  }
  return out;
}

/** One file's part of a patch: `diff --git`, its headers, and its hunks or binary data. */
export function filePatch(file: PatchFile): string {
  const a = quotePath('a/', file.path);
  const b = quotePath('b/', file.path);
  let out = `diff --git ${a} ${b}\n`;
  if (file.kind === 'Binary') {
    if (file.change === 'Added') out += 'new file mode 100644\n';
    if (file.change === 'Removed') out += 'deleted file mode 100644\n';
    out += `index ${file.beforeId}..${file.afterId}${file.change === 'Modified' ? ' 100644' : ''}\n`;
    return `${out}GIT binary patch\nliteral ${file.size}\n${base85Lines(file.deflated)}\n`;
  }
  if (file.before === undefined) out += 'new file mode 100644\n';
  if (file.after === undefined) out += 'deleted file mode 100644\n';
  const hunks = unifiedHunks(file.before ?? '', file.after ?? '');
  if (hunks === '') return out;
  out += `--- ${file.before === undefined ? '/dev/null' : a}\n`;
  out += `+++ ${file.after === undefined ? '/dev/null' : b}\n`;
  return out + hunks;
}

/** A patch of many files, in the order given. */
export function formatPatch(files: readonly PatchFile[]): string {
  return files.map(filePatch).join('');
}

// --- what changed between two layers, as `fwa diff`, the turn diffs and the `diff` tool show it ---

/** One changed file, by its path under the working directory, with both sides' content. */
export interface FilePair {
  readonly path: string;
  readonly change: 'Added' | 'Modified' | 'Removed';
  readonly before: Option<Uint8Array>;
  readonly after: Option<Uint8Array>;
}

/** Lines added and removed in one file, as `git diff --stat` counts them; `Binary` for a file that is not text. */
export type LineCounts = { readonly kind: 'Text'; readonly added: number; readonly removed: number } | { readonly kind: 'Binary' };

/** One file's part of a unified diff, and the lines it adds and removes, from one comparison of the two sides. */
export function fileDiff(pair: FilePair): { readonly text: string; readonly counts: LineCounts } {
  const before = pair.before.kind === 'Some' ? textOf(pair.before.value) : '';
  const after = pair.after.kind === 'Some' ? textOf(pair.after.value) : '';
  const a = pair.before.kind === 'Some' ? `a/${pair.path}` : '/dev/null';
  const b = pair.after.kind === 'Some' ? `b/${pair.path}` : '/dev/null';
  // A binary file is named, as `git diff` names one without `--binary`.
  if (before === undefined || after === undefined) return { text: `diff --git a/${pair.path} b/${pair.path}\nBinary files ${a} and ${b} differ\n`, counts: { kind: 'Binary' } };
  const hunks = unifiedHunks(before, after);
  let added = 0;
  let removed = 0;
  for (const line of hunks.split('\n')) {
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { text: `diff --git a/${pair.path} b/${pair.path}\n--- ${a}\n+++ ${b}\n${hunks}`, counts: { kind: 'Text', added, removed } };
}

/** One file's part of a unified diff; a binary file is named, not shown. */
export function unifiedFile(pair: FilePair): string {
  return fileDiff(pair).text;
}

export function lineCounts(pair: FilePair): LineCounts {
  return fileDiff(pair).counts;
}

/** One file's line of `git diff --stat`. */
export function statLine(path: string, counts: LineCounts): string {
  if (counts.kind === 'Binary') return ` ${path} | Bin\n`;
  return ` ${path} | ${counts.added + counts.removed} ${'+'.repeat(Math.min(counts.added, 40))}${'-'.repeat(Math.min(counts.removed, 40))}\n`;
}

/** The last line of `git diff --stat`. */
export function statSummary(files: number, added: number, removed: number): string {
  return ` ${files} file${files === 1 ? '' : 's'} changed, ${added} insertion${added === 1 ? '' : 's'}(+), ${removed} deletion${removed === 1 ? '' : 's'}(-)\n`;
}
