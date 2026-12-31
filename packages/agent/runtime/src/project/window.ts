// A large modified file can contain millions of unchanged lines. Compare
// bytes first, then give the line diff only the changed span and context.
// Boundaries are always immediately after LF, at byte zero or at EOF.
import { LinePages, REVIEW_PIECE_BYTES } from './line-pages.ts';
import { MAX_EDIT_DISTANCE, diffChanges, gitFileHeader, hunkParts, renderChanges, textDiffHeader, ok, reviewDiff } from '@fwa/core';
import type { DiffChange, DiffFile, FileReview, Result } from '@fwa/core';
import type { ExportVersion, Project } from './project.ts';

/** Fatal decoding preserves a BOM and rejects unfinished UTF-8 at EOF.
 * A NUL anywhere, including outside a displayed prefix, means binary. */
export class TextScan {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  private last = 10;
  private breaks = 0;
  text = '';

  get newlines(): number {
    return this.breaks;
  }

  get lines(): number {
    return this.breaks + Number(this.last !== 10);
  }

  push(bytes: Uint8Array, limit: number): boolean {
    if (bytes.includes(0)) return false;
    let part: string;
    try {
      part = this.decoder.decode(bytes, { stream: true });
    } catch {
      return false;
    }
    if (this.text.length < limit) this.text += part.slice(0, limit - this.text.length);
    for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) this.breaks++;
    this.last = bytes[bytes.length - 1] ?? this.last;
    return true;
  }

  finish(): boolean {
    try {
      this.decoder.decode();
      return true;
    } catch {
      return false;
    }
  }
}

class Edge {
  lines = 0;
  bytes = 0;

  add(distance: number): void {
    this.lines++;
    this.bytes = distance;
  }
}

type Reader = Pick<Project, 'readPiece'>;

// Match from EOF without consuming a line already matched at the front.
// The preceding LF belongs to the previous line, even across piece boundaries.
async function suffix(project: Reader, a: ExportVersion, b: ExportVersion, head: Edge): Promise<Result<Edge, string>> {
  const edge = new Edge();
  const max = Math.min(a.size, b.size) - head.bytes;
  for (let distance = 0; distance < max;) {
    const length = Math.min(REVIEW_PIECE_BYTES, max - distance);
    const left = await project.readPiece(a, a.size - distance - length, length);
    if (!left.ok) return left;
    const right = await project.readPiece(b, b.size - distance - length, length);
    if (!right.ok) return right;
    for (let i = length - 1; i >= 0; i--, distance++) {
      if (left.value[i] !== right.value[i]) return ok(edge);
      if (left.value[i] === 10 && distance > 0) edge.add(distance);
    }
  }
  // An insertion or deletion may leave the entire shorter remainder
  // matched. It must start at a line boundary in the longer file too.
  if (max > 0 && a.size !== b.size) {
    const longer = a.size > b.size ? a : b;
    const previous = await project.readPiece(longer, longer.size - max - 1, 1);
    if (!previous.ok) return previous;
    if (previous.value[0] === 10) edge.add(max);
  }
  return ok(edge);
}

type Plan =
  | { kind: 'Binary' | 'Identical' }
  | { kind: 'Text'; leftPages: LinePages; rightPages: LinePages; oldLines: number; changes: readonly DiffChange[] };

async function plan(project: Reader, a: ExportVersion, b: ExportVersion): Promise<Result<Plan, string>> {
  const leftPages = new LinePages(project, a);
  const rightPages = new LinePages(project, b);
  const head = new Edge();
  const old = new TextScan();
  const current = new TextScan();
  const empty = ok(new Uint8Array(0));
  const binary = () => ok({ kind: 'Binary' } as const);
  let matching = true;
  for (let offset = 0; offset < Math.max(a.size, b.size); offset += REVIEW_PIECE_BYTES) {
    const load = (version: ExportVersion) => offset >= version.size ? empty
      : project.readPiece(version, offset, Math.min(REVIEW_PIECE_BYTES, version.size - offset));
    const left = await load(a);
    if (!left.ok) return left;
    if (!old.push(left.value, 0)) return binary();
    const right = await load(b);
    if (!right.ok) return right;
    if (!current.push(right.value, 0)) return binary();
    if (left.value.length) leftPages.record(old.newlines);
    if (right.value.length) rightPages.record(current.newlines);
    if (matching) {
      const length = Math.min(left.value.length, right.value.length);
      let i = 0;
      while (i < length && left.value[i] === right.value[i]) {
        if (left.value[i] === 10) head.add(offset + i + 1);
        i++;
      }
      matching = i === length && left.value.length === right.value.length;
    }
  }
  if (!old.finish() || !current.finish()) return binary();
  if (matching) return ok({ kind: 'Identical' });
  const end = await suffix(project, a, b, head);
  if (!end.ok) return end;
  const tail = end.value;
  const removed = old.lines - head.lines - tail.lines;
  const added = current.lines - head.lines - tail.lines;

  const layout = (changes: readonly DiffChange[]) => ok({ kind: 'Text' as const, leftPages, rightPages, oldLines: old.lines, changes });
  // These changes are always one replacement in the core renderer.
  if (!added || !removed || (added === 1 && removed === 1) || Math.abs(added - removed) > MAX_EDIT_DISTANCE) {
    return layout([{ x: head.lines, y: head.lines, added, removed }]);
  }

  const search = diffChanges(head.lines, removed, added);
  let step = search.next();
  while (!step.done) {
    const { x, y, max } = step.value;
    const same = await leftPages.match(rightPages, x, y, max);
    if (!same.ok) return same;
    step = search.next(same.value);
  }
  return layout(step.value);
}

export async function windowDiff(project: Reader, file: DiffFile, a: ExportVersion, b: ExportVersion, limit: number): Promise<Result<FileReview, string>> {
  const planned = await plan(project, a, b);
  if (!planned.ok) return planned;
  if (planned.value.kind !== 'Text') return ok(reviewDiff(file, undefined, undefined, planned.value.kind === 'Identical', limit));
  const { changes, oldLines, leftPages, rightPages } = planned.value;
  const render = renderChanges(textDiffHeader(file), changes, oldLines, limit);
  let part = render.next();
  while (!part.done) {
    const run = part.value;
    const page = run.added ? rightPages : leftPages;
    const value = await page.text(run.start, run.lines, run.limit);
    if (!value.ok) return value;
    part = render.next(value.value);
  }
  return ok(part.value);
}

/** Write only to private staging. The owner checks the entire plan
 * again before publishing. Binary Git literals need the host compressor. */
export async function streamFile(project: Reader, file: DiffFile, before: ExportVersion | undefined, after: ExportVersion | undefined,
  format: 'Git' | 'Review', write: (piece: Uint8Array) => void): Promise<Result<'Done' | 'Binary', string>> {
  const existing = before ?? after;
  if (!existing) throw new Error('a change needs at least one file version');
  const encode = new TextEncoder();
  const emit = (text: string) => write(encode.encode(text));
  // An absent side has no pages. The descriptor preserves its distinction
  // from an empty file for the mode lines and /dev/null headers.
  const empty = { ...existing, size: 0 };
  const identical = before && after && before.hash === after.hash && before.size === after.size;
  const result = identical ? ok({ kind: 'Identical' } as const) : await plan(project, before ?? empty, after ?? empty);
  if (!result.ok) return result;
  const value = result.value;
  if (value.kind === 'Binary') {
    if (format === 'Git') return ok('Binary');
    emit(reviewDiff(file, undefined, undefined, false, Infinity).text);
    return ok('Done');
  }
  if (format === 'Git') emit(gitFileHeader(file, value.kind === 'Text'));
  else if (value.kind === 'Identical' && before && after) emit(reviewDiff(file, '', '', true, Infinity).text);
  else emit(textDiffHeader(file));
  if (value.kind !== 'Text') return ok('Done');

  for (const part of hunkParts(value.changes, value.oldLines)) {
    if (typeof part === 'string') {
      emit(part);
      continue;
    }
    const pages = part.sign === '+' ? value.rightPages : value.leftPages;
    const sign = part.sign.charCodeAt(0);
    let atStart = true;
    const sent = await pages.visit(part.start, part.lines, bytes => {
      // Preserve the original UTF-8 bytes even across split code points.
      const out = new Uint8Array(bytes.length * 2);
      let used = 0;
      for (const byte of bytes) {
        if (atStart) out[used++] = sign;
        out[used++] = byte;
        atStart = byte === 10;
      }
      write(out.subarray(0, used));
      return true;
    });
    if (!sent.ok) return sent;
    if (!atStart) emit('\n\\ No newline at end of file\n');
  }
  return ok('Done');
}
