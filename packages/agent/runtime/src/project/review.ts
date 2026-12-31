// Review one planned COW change at a time. Large text edits trim
// matching lines before the line comparison.
import { REVIEW_PIECE_BYTES } from './line-pages.ts';
import { TextScan, windowDiff } from './window.ts';
import { client } from '@fwa/codec';
import { concatBytes, none, ok, oneSidedDiff, reviewDiff, some } from '@fwa/core';
import type { DiffFile, FilePair, FileReview, Option, Result } from '@fwa/core';
import type { ExportFile, ExportVersion, Project } from './project.ts';

// A bounded request includes one extra code unit to detect overflow.
// Avoid ending the API result halfway through a UTF-16 surrogate pair.
export function diffPreview(text: string): { diff: string; complete: boolean } {
  const end = client.MAX_TURN_DIFF_CHARS;
  if (text.length <= end) return { diff: text, complete: true };
  const last = text.charCodeAt(end - 1);
  return { diff: text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end), complete: false };
}

export function descriptor(file: ExportFile): DiffFile {
  return {
    path: file.path, change: !file.before ? 'Added' : !file.after ? 'Removed' : 'Modified',
    beforeExecutable: Boolean(file.before && file.before.mode & 0o111),
    afterExecutable: Boolean(file.after && file.after.mode & 0o111),
  };
}

function unchanged(a: ExportVersion | undefined, b: ExportVersion | undefined): boolean {
  return a?.hash === b?.hash && a?.size === b?.size && a?.mode === b?.mode;
}

export function sameVersions(original: readonly ExportFile[], current: readonly ExportFile[]): boolean {
  return original.length === current.length && current.every((file, i) => {
    const expected = original[i];
    return expected !== undefined && expected.path === file.path &&
      unchanged(expected.before, file.before) && unchanged(expected.after, file.after);
  });
}

interface TextBody {
  readonly text: string;
  readonly lines: number;
}

async function body(project: Project, version: ExportVersion, limit: number): Promise<Result<TextBody | undefined, string>> {
  const scan = new TextScan();
  let valid = true;
  const read = await project.readVersion(version, bytes => {
    valid = scan.push(bytes, limit);
    return valid;
  }, 'diff');
  if (!read.ok) return read;
  return ok(valid && scan.finish() ? { text: scan.text, lines: scan.lines } : undefined);
}

export async function reviewFile(project: Project, file: ExportFile, limit: number): Promise<Result<FileReview, string>> {
  const meta = descriptor(file);
  const { before, after } = file;
  if (before && after) {
    if (before.hash === after.hash && before.size === after.size) return ok(reviewDiff(meta, '', '', true, limit));
    if (before.size + after.size > REVIEW_PIECE_BYTES) return windowDiff(project, meta, before, after, limit);
    const a = await body(project, before, Infinity);
    if (!a.ok) return a;
    if (!a.value) return ok(reviewDiff(meta, undefined, undefined, false, limit));
    const b = await body(project, after, Infinity);
    if (!b.ok) return b;
    return ok(reviewDiff(meta, a.value.text, b.value?.text, a.value.text === b.value?.text, limit));
  }
  const version = before ?? after;
  if (!version) throw new Error('a change needs at least one file version');
  const loaded = await body(project, version, limit);
  if (!loaded.ok) return loaded;
  return ok(loaded.value ? oneSidedDiff(meta, loaded.value.text, loaded.value.lines, limit)
    : reviewDiff(meta, undefined, undefined, false, limit));
}

// The Git patch encoder and explicit pair visitors request complete bytes.
export async function readPair(project: Project, file: ExportFile, operation: 'diff' | 'export'): Promise<Result<FilePair, string>> {
  async function read(version: ExportVersion | undefined): Promise<Result<Option<Uint8Array>, string>> {
    if (!version) return ok(none);
    const pieces: Uint8Array[] = [];
    const loaded = await project.readVersion(version, piece => {
      pieces.push(piece);
      return true;
    }, operation);
    return loaded.ok ? ok(some(pieces.length === 1 && pieces[0] ? pieces[0] : concatBytes(pieces))) : loaded;
  }
  const before = await read(file.before);
  if (!before.ok) return before;
  const after = await read(file.after);
  if (!after.ok) return after;
  return ok({ ...descriptor(file), before: before.value, after: after.value });
}
