// Sparse line index for the checked workspace reader. Keep one cumulative
// LF count per transfer, plus byte and line offsets for a few active pages.
// All positions refer to the same planned COW version.
import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import type { ExportVersion, Project } from './project.ts';

export const REVIEW_PIECE_BYTES = 256 * 1024;
const CACHE_PAGES = 3;

interface Page {
  readonly bytes: Uint8Array;
  /** Byte just after each LF, relative to the start of this page. */
  readonly starts: Uint32Array;
}

const changed = 'workspace changed during diff, retry the comparison';

export class LinePages {
  private readonly project: Pick<Project, 'readPiece'>;
  private readonly version: ExportVersion;
  private readonly ends: number[] = [];
  private readonly cache = new Map<number, Page>();

  constructor(project: Pick<Project, 'readPiece'>, version: ExportVersion) {
    this.project = project;
    this.version = version;
  }

  /** Called once per non-empty page in the forward validation pass. */
  record(newlines: number): void {
    this.ends.push(newlines);
  }

  private async page(number: number): Promise<Result<Page, string>> {
    const cached = this.cache.get(number);
    if (cached) {
      this.cache.delete(number);
      this.cache.set(number, cached);
      return ok(cached);
    }
    const offset = number * REVIEW_PIECE_BYTES;
    const length = Math.min(REVIEW_PIECE_BYTES, this.version.size - offset);
    const read = await this.project.readPiece(this.version, offset, length);
    if (!read.ok) return read;
    const bytes = read.value;
    const starts = new Uint32Array((this.ends[number] ?? 0) - (this.ends[number - 1] ?? 0));
    let n = 0;
    for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) starts[n++] = i + 1;
    if (n !== starts.length) return err(changed);
    if (this.cache.size === CACHE_PAGES) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    const page = { bytes, starts };
    this.cache.set(number, page);
    return ok(page);
  }

  /** The line after a final unterminated line starts at EOF. Repeated
   * cumulative counts are normal for a line crossing a page boundary. */
  private async offset(line: number): Promise<Result<number, string>> {
    if (!line) return ok(0);
    let lo = 0;
    let hi = this.ends.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((this.ends[mid] ?? 0) < line) lo = mid + 1;
      else hi = mid;
    }
    if (lo === this.ends.length) return ok(this.version.size);
    const page = await this.page(lo);
    if (!page.ok) return page;
    const start = page.value.starts[line - (this.ends[lo - 1] ?? 0) - 1];
    return start === undefined ? err(changed) : ok(lo * REVIEW_PIECE_BYTES + start);
  }

  private async from(offset: number): Promise<Result<Uint8Array, string>> {
    const page = await this.page(Math.floor(offset / REVIEW_PIECE_BYTES));
    return page.ok ? ok(page.value.bytes.subarray(offset % REVIEW_PIECE_BYTES)) : page;
  }

  /** Compare exact bytes inside already validated UTF-8. A matching
   * fragment without LF counts only if it ends both files. */
  async match(other: LinePages, x: number, y: number, max: number): Promise<Result<number, string>> {
    const left = await this.offset(x);
    if (!left.ok) return left;
    const right = await other.offset(y);
    if (!right.ok) return right;
    let i = left.value;
    let j = right.value;
    let same = 0;
    let last = 10;
    while (i < this.version.size && j < other.version.size) {
      const a = await this.from(i);
      if (!a.ok) return a;
      const b = await other.from(j);
      if (!b.ok) return b;
      const n = Math.min(a.value.length, b.value.length);
      for (let k = 0; k < n; k++) {
        const byte = a.value[k];
        if (byte !== b.value[k]) return ok(same);
        if (byte === 10 && ++same === max) return ok(same);
      }
      last = a.value[n - 1] ?? last;
      i += n;
      j += n;
    }
    if (last !== 10 && i === this.version.size && j === other.version.size) same++;
    return ok(same);
  }

  /** Visit borrowed slices synchronously. A single line can span pages. */
  async visit(start: number, lines: number, consume: (bytes: Uint8Array, last: boolean) => boolean): Promise<Result<null, string>> {
    const first = await this.offset(start);
    if (!first.ok) return first;
    const end = await this.offset(start + lines);
    if (!end.ok) return end;
    for (let at = first.value; at < end.value;) {
      const read = await this.from(at);
      if (!read.ok) return read;
      const bytes = read.value.subarray(0, end.value - at);
      at += bytes.length;
      if (!consume(bytes, at === end.value)) break;
    }
    return ok(null);
  }

  /** Decode only the lines the renderer requested, up to its remaining
   * UTF-16 budget. An embedded BOM is part of the text. */
  async text(start: number, lines: number, limit: number): Promise<Result<string, string>> {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let text = '';
    let valid = true;
    const result = await this.visit(start, lines, (bytes, last) => {
      try {
        text += decoder.decode(bytes, { stream: !last }).slice(0, limit - text.length);
      } catch {
        valid = false;
      }
      return valid && text.length < limit;
    });
    if (!result.ok) return result;
    if (!valid) return err(changed);
    return ok(text);
  }
}
