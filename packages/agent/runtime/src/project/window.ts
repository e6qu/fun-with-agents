// A large modified file can contain millions of unchanged lines. Compare
// bytes first, then give the line diff only the changed span and context.
// Boundaries are always immediately after LF, at byte zero or at EOF.
import { LinePages, REVIEW_PIECE_BYTES } from './line-pages.ts';
import { CONTEXT_LINES, MAX_EDIT_DISTANCE, diffChanges, renderChanges, textDiffHeader, err, ok, replacementDiff, reviewDiff } from '@fwa/core';
import type { DiffFile, FileReview, Result } from '@fwa/core';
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

/** Counts from one end, retaining only enough offsets for hunk context. */
class Edge {
  lines = 0;
  private readonly offsets = [0];

  add(distance: number): void {
    this.offsets[++this.lines % (CONTEXT_LINES + 1)] = distance;
  }

  get bytes(): number {
    return this.offsets[this.lines % (CONTEXT_LINES + 1)] ?? 0;
  }

  get skipped(): number {
    return Math.max(0, this.lines - CONTEXT_LINES);
  }

  get skipBytes(): number {
    return this.offsets[this.skipped % (CONTEXT_LINES + 1)] ?? 0;
  }
}

// Match from EOF without consuming a line already matched at the front.
// The preceding LF belongs to the previous line, even across piece boundaries.
async function suffix(project: Pick<Project, 'readPiece' | 'readSpan'>, a: ExportVersion, b: ExportVersion, head: Edge): Promise<Result<Edge, string>> {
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

async function prefix(project: Pick<Project, 'readPiece' | 'readSpan'>, file: ExportVersion, start: number, end: number, limit: number): Promise<Result<string, string>> {
  if (!limit || start === end) return ok('');
  const scan = new TextScan();
  let valid = true;
  const read = await project.readSpan(file, start, end, bytes => {
    valid = scan.push(bytes, limit);
    return valid && scan.text.length < limit;
  });
  if (!read.ok) return read;
  if (!valid || (scan.text.length < limit && !scan.finish())) return err('workspace changed during diff, retry the comparison');
  return ok(scan.text);
}

export async function windowDiff(project: Pick<Project, 'readPiece' | 'readSpan'>, file: DiffFile, a: ExportVersion, b: ExportVersion, limit: number): Promise<Result<FileReview, string>> {
  const leftPages = new LinePages(project, a);
  const rightPages = new LinePages(project, b);
  const head = new Edge();
  const old = new TextScan();
  const current = new TextScan();
  const empty = ok(new Uint8Array(0));
  const binary = () => ok(reviewDiff(file, undefined, undefined, false, limit));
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
  if (matching) return ok(reviewDiff(file, '', '', true, limit));
  const end = await suffix(project, a, b, head);
  if (!end.ok) return end;
  const tail = end.value;
  const removed = old.lines - head.lines - tail.lines;
  const added = current.lines - head.lines - tail.lines;

  // These cases have exactly the script the core renderer would produce:
  // one side empty, two unequal single lines, or even the lower bound on
  // edit distance exceeds the Myers cap. Stats need no further reads.
  if (!added || !removed || (added === 1 && removed === 1) || Math.abs(added - removed) > MAX_EDIT_DISTANCE) {
    const context = await prefix(project, a, head.skipBytes, head.bytes, limit);
    if (!context.ok) return context;
    const before = await prefix(project, a, head.bytes, a.size - tail.bytes, limit);
    if (!before.ok) return before;
    const after = await prefix(project, b, head.bytes, b.size - tail.bytes, limit);
    if (!after.ok) return after;
    const last = await prefix(project, a, a.size - tail.bytes, a.size - tail.skipBytes, limit);
    if (!last.ok) return last;
    return ok(replacementDiff(file, head.skipped,
      { prefix: context.value, lines: head.lines - head.skipped },
      { prefix: before.value, lines: removed }, { prefix: after.value, lines: added },
      { prefix: last.value, lines: tail.lines - tail.skipped }, limit));
  }

  const search = diffChanges(head.lines, removed, added);
  let step = search.next();
  while (!step.done) {
    const { x, y, max } = step.value;
    const same = await leftPages.match(rightPages, x, y, max);
    if (!same.ok) return same;
    step = search.next(same.value);
  }
  const render = renderChanges(textDiffHeader(file), step.value, old.lines, limit);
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
