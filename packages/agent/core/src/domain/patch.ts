// A multi-file unified diff (PJ4): parsed at the tool's boundary into the
// typed form below, and applied by the workspace in one transaction. Both the
// parser and the hunk applier are pure, so the realm and the tests run the
// same code.

import type { WorkspacePath } from '../base/brand.ts';
import { err, ok } from '../base/result.ts';
import type { NonEmptyArray, Result } from '../base/result.ts';

export type HunkLineKind = 'Context' | 'Remove' | 'Add';

/** One line of a hunk. `newline` is false only for a last line marked "\ No newline at end of file". */
export interface HunkLine {
  readonly kind: HunkLineKind;
  readonly text: string;
  readonly newline: boolean;
}

export interface Hunk {
  /** 1-based, as the `@@ -oldStart,oldCount +newStart,newCount @@` header says. */
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: NonEmptyArray<HunkLine>;
}

/** What a patch does to one file. Every path appears once in a patch. */
export type FilePatch =
  | { readonly kind: 'Create'; readonly path: WorkspacePath; readonly hunks: readonly Hunk[] }
  | { readonly kind: 'Delete'; readonly path: WorkspacePath; readonly hunks: readonly Hunk[] }
  | { readonly kind: 'Modify'; readonly path: WorkspacePath; readonly hunks: NonEmptyArray<Hunk> }
  | { readonly kind: 'Rename'; readonly from: WorkspacePath; readonly to: WorkspacePath; readonly hunks: readonly Hunk[] };

/** Every path a file patch changes: the paths it reads before changing come first. */
export function patchPaths(patch: FilePatch): readonly WorkspacePath[] {
  return patch.kind === 'Rename' ? [patch.from, patch.to] : [patch.path];
}

/** Paths that must hold a file before the patch: the ones read before write covers (PJ5). */
export function patchExistingPaths(patch: FilePatch): readonly WorkspacePath[] {
  switch (patch.kind) {
    case 'Create':
      return [];
    case 'Delete':
    case 'Modify':
      return [patch.path];
    case 'Rename':
      return [patch.from];
  }
}

// --- parsing ---------------------------------------------------------------------------------

const DEV_NULL = '/dev/null';
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface Pending {
  oldPath: string | undefined;
  newPath: string | undefined;
  renameFrom: string | undefined;
  renameTo: string | undefined;
  hunks: Hunk[];
}

function emptyPending(): Pending {
  return { oldPath: undefined, newPath: undefined, renameFrom: undefined, renameTo: undefined, hunks: [] };
}

/** The path a `---` or `+++` line names: up to a tab (some tools add a timestamp after one). */
function headerPath(rest: string): string {
  const tab = rest.indexOf('\t');
  const path = (tab < 0 ? rest : rest.slice(0, tab)).trim();
  return path.startsWith('"') && path.endsWith('"') && path.length >= 2 ? path.slice(1, -1) : path;
}

/** git writes `a/` before old paths and `b/` before new ones; they are not part of the path. */
function strip(path: string, prefix: 'a/' | 'b/'): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * Parses a unified diff of one or more files, as `diff -u` or `git diff`
 * writes it. `resolve` turns a path as written into a workspace path. The
 * error says where the text stopped making sense.
 */
export function parseUnifiedDiff(text: string, resolve: (path: string) => Result<WorkspacePath, string>): Result<NonEmptyArray<FilePatch>, string> {
  const lines = text.split('\n');
  // A diff ends with a newline; the empty piece after it is not a line.
  if (lines[lines.length - 1] === '') lines.pop();
  const patches: FilePatch[] = [];
  let pending = emptyPending();
  let started = false;

  const finish = (): Result<null, string> => {
    if (!started) return ok(null);
    const made = toFilePatch(pending, resolve);
    if (!made.ok) return made;
    patches.push(made.value);
    pending = emptyPending();
    started = false;
    return ok(null);
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    const at = `line ${index + 1}`;
    if (line.startsWith('diff --git ')) {
      const done = finish();
      if (!done.ok) return done;
      started = true;
      index++;
      continue;
    }
    if (line.startsWith('--- ') && (lines[index + 1] ?? '').startsWith('+++ ')) {
      // A `---` line after hunks of the same file begins the next file.
      // So does one after a rename that names other paths: a rename with no changes has no `---` line of its own.
      const oldPath = strip(headerPath(line.slice(4)), 'a/');
      const otherRename = pending.renameFrom !== undefined && pending.renameFrom !== oldPath;
      if (started && (pending.hunks.length > 0 || pending.oldPath !== undefined || otherRename)) {
        const done = finish();
        if (!done.ok) return done;
      }
      started = true;
      pending.oldPath = headerPath(line.slice(4));
      pending.newPath = headerPath((lines[index + 1] ?? '').slice(4));
      index += 2;
      continue;
    }
    if (line.startsWith('rename from ')) {
      pending.renameFrom = line.slice('rename from '.length);
      index++;
      continue;
    }
    if (line.startsWith('rename to ')) {
      pending.renameTo = line.slice('rename to '.length);
      index++;
      continue;
    }
    if (line.startsWith('@@')) {
      if (!started || pending.oldPath === undefined) return err(`${at}: a hunk comes before the "---" and "+++" lines that name its file`);
      const hunk = parseHunk(lines, index);
      if (!hunk.ok) return hunk;
      pending.hunks.push(hunk.value.hunk);
      index = hunk.value.next;
      continue;
    }
    // Everything else between files is commentary git and other tools write: index lines, modes, similarity.
    if (started && pending.hunks.length > 0 && !isHeaderLine(line)) {
      return err(`${at}: "${line.slice(0, 60)}" is neither part of a hunk nor a file header (a hunk's line counts may be wrong)`);
    }
    index++;
  }
  const done = finish();
  if (!done.ok) return done;
  const [first, ...rest] = patches;
  if (first === undefined) return err('the patch names no file: expected "--- " and "+++ " lines followed by hunks');
  const seen = new Set<string>();
  for (const patch of patches) {
    for (const path of patchPaths(patch)) {
      if (seen.has(path)) return err(`${path} appears more than once in the patch; give each file one entry`);
      seen.add(path);
    }
  }
  return ok([first, ...rest]);
}

function isHeaderLine(line: string): boolean {
  return (
    line === '' ||
    line.startsWith('index ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('old mode ') ||
    line.startsWith('new mode ') ||
    line.startsWith('similarity index ') ||
    line.startsWith('dissimilarity index ') ||
    line.startsWith('Only in ') ||
    line.startsWith('Binary files ')
  );
}

function parseHunk(lines: readonly string[], start: number): Result<{ readonly hunk: Hunk; readonly next: number }, string> {
  const header = lines[start] ?? '';
  const match = HUNK_HEADER.exec(header);
  if (match === null) return err(`line ${start + 1}: "${header.slice(0, 60)}" is not a hunk header like "@@ -1,3 +1,4 @@"`);
  const oldStart = Number(match[1]);
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newStart = Number(match[3]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);
  const body: HunkLine[] = [];
  let olds = 0;
  let news = 0;
  let index = start + 1;
  while (olds < oldCount || news < newCount) {
    const line = lines[index];
    if (line === undefined) {
      return err(`line ${start + 1}: the hunk "${header}" ends early: it promises ${oldCount} old and ${newCount} new lines, and has ${olds} and ${news}`);
    }
    // An empty line stands for an empty context line: some editors drop the space.
    const marker = line === '' ? ' ' : line[0];
    const textOf = line.slice(1);
    if (marker === ' ') {
      body.push({ kind: 'Context', text: textOf, newline: true });
      olds++;
      news++;
    } else if (marker === '-') {
      body.push({ kind: 'Remove', text: textOf, newline: true });
      olds++;
    } else if (marker === '+') {
      body.push({ kind: 'Add', text: textOf, newline: true });
      news++;
    } else if (marker === '\\') {
      markNoNewline(body);
    } else {
      return err(`line ${index + 1}: "${line.slice(0, 60)}" inside the hunk "${header}" starts with none of " ", "-", "+" or "\\"`);
    }
    index++;
  }
  // The marker for the last line follows the counted lines.
  while ((lines[index] ?? '').startsWith('\\')) {
    markNoNewline(body);
    index++;
  }
  const [first, ...rest] = body;
  if (first === undefined) return err(`line ${start + 1}: the hunk "${header}" has no lines`);
  return ok({ hunk: { oldStart, oldCount, newStart, newCount, lines: [first, ...rest] }, next: index });
}

function markNoNewline(body: HunkLine[]): void {
  const last = body[body.length - 1];
  if (last !== undefined) body[body.length - 1] = { ...last, newline: false };
}

function toFilePatch(pending: Pending, resolve: (path: string) => Result<WorkspacePath, string>): Result<FilePatch, string> {
  const oldText = pending.renameFrom ?? (pending.oldPath === undefined ? undefined : pending.oldPath === DEV_NULL ? DEV_NULL : strip(pending.oldPath, 'a/'));
  const newText = pending.renameTo ?? (pending.newPath === undefined ? undefined : pending.newPath === DEV_NULL ? DEV_NULL : strip(pending.newPath, 'b/'));
  if (oldText === undefined || newText === undefined) return err('a file entry has no "---" and "+++" lines (only renames may leave them out)');
  if (oldText === DEV_NULL && newText === DEV_NULL) return err('a file entry has /dev/null on both sides');
  const named = (path: string): Result<WorkspacePath, string> => resolve(path);
  if (oldText === DEV_NULL) {
    const path = named(newText);
    return path.ok ? ok({ kind: 'Create', path: path.value, hunks: pending.hunks }) : path;
  }
  if (newText === DEV_NULL) {
    const path = named(oldText);
    return path.ok ? ok({ kind: 'Delete', path: path.value, hunks: pending.hunks }) : path;
  }
  const from = named(oldText);
  if (!from.ok) return from;
  const to = named(newText);
  if (!to.ok) return to;
  if (from.value !== to.value) return ok({ kind: 'Rename', from: from.value, to: to.value, hunks: pending.hunks });
  const [first, ...rest] = pending.hunks;
  if (first === undefined) return err(`the entry for ${from.value} has no hunks: it changes nothing`);
  return ok({ kind: 'Modify', path: from.value, hunks: [first, ...rest] });
}

// --- applying --------------------------------------------------------------------------------

export interface HunkFailure {
  /** 1-based, in the order the file's entry lists its hunks. */
  readonly hunk: number;
  readonly detail: string;
}

/** Splits text into lines that keep their terminator, so that "no newline at end of file" is exact. */
function splitKeeping(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf('\n', from);
    if (at < 0) break;
    out.push(text.slice(from, at + 1));
    from = at + 1;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

function lineText(line: HunkLine): string {
  return line.newline ? `${line.text}\n` : line.text;
}

function matchesAt(file: readonly string[], at: number, old: readonly string[]): boolean {
  if (at < 0 || at + old.length > file.length) return false;
  for (let i = 0; i < old.length; i++) if (file[at + i] !== old[i]) return false;
  return true;
}

/**
 * Applies a file's hunks in order. A hunk applies where its old lines are
 * found exactly, at the line its header names or, if the file has moved, at
 * the nearest place after the previous hunk; one whose lines are found
 * nowhere fails the whole file, and the failure names it.
 */
export function applyHunks(text: string, hunks: readonly Hunk[]): Result<string, HunkFailure> {
  const file = splitKeeping(text);
  const out: string[] = [];
  let cursor = 0;
  // How far the hunks so far have moved lines: the next hunk's header is read with it.
  let shift = 0;
  for (let index = 0; index < hunks.length; index++) {
    const hunk = hunks[index];
    if (hunk === undefined) continue;
    const old = hunk.lines.filter((line) => line.kind !== 'Add').map(lineText);
    const added = hunk.lines.filter((line) => line.kind !== 'Remove').map(lineText);
    // A hunk with no old lines inserts after line `oldStart` (0 means at the top).
    const expected = (old.length === 0 ? hunk.oldStart : hunk.oldStart - 1) + shift;
    let at = -1;
    if (matchesAt(file, expected, old) && expected >= cursor) {
      at = expected;
    } else {
      for (let distance = 1; distance <= file.length; distance++) {
        if (expected - distance >= cursor && matchesAt(file, expected - distance, old)) {
          at = expected - distance;
          break;
        }
        if (expected + distance <= file.length && matchesAt(file, expected + distance, old)) {
          at = expected + distance;
          break;
        }
        if (expected - distance < cursor && expected + distance > file.length) break;
      }
    }
    if (at < 0) {
      const first = old[0];
      const why = first === undefined ? 'the place it inserts at is past the end of the file' : `its old lines (starting "${first.replace(/\n$/, '').slice(0, 60)}") are not in the file`;
      return err({ hunk: index + 1, detail: `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@: ${why}` });
    }
    for (let i = cursor; i < at; i++) out.push(file[i] ?? '');
    out.push(...added);
    cursor = at + old.length;
    // Lines are searched for in the original file, so the offset where this hunk was found carries to the next.
    shift = at - (old.length === 0 ? hunk.oldStart : hunk.oldStart - 1);
  }
  for (let i = cursor; i < file.length; i++) out.push(file[i] ?? '');
  // A line that lost its newline in the middle of the file would join the next one: the hunks were inconsistent.
  for (let i = 0; i < out.length - 1; i++) {
    if (!(out[i] ?? '').endsWith('\n')) return err({ hunk: hunks.length, detail: 'the hunks leave a line without a newline in the middle of the file' });
  }
  return ok(out.join(''));
}
