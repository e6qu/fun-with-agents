// Line ranges over file content that arrives chunk by chunk. A line ends at a
// line feed; a last line without one still counts. Lines are numbered from 1.

export interface LineScan {
  /** Line feeds seen so far. */
  readonly feeds: number;
  /** True when bytes followed the last line feed, or no line feed was seen in a non-empty input. */
  readonly open: boolean;
  /** The selected bytes, as views into the chunks that were scanned. */
  readonly parts: readonly Uint8Array[];
}

export const lineScanStart: LineScan = { feeds: 0, open: false, parts: [] };

/** Scans one chunk, keeping the bytes of lines `from` up to but excluding `from + count`. */
export function scanLines(scan: LineScan, chunk: Uint8Array, from: number, count: number): LineScan {
  if (chunk.length === 0) return scan;
  const until = from + count;
  const parts = [...scan.parts];
  let line = scan.feeds + 1;
  let position = 0;
  // Start of the selected bytes in this chunk, when the chunk opens inside the range.
  let selected = line >= from && line < until ? 0 : -1;
  while (position < chunk.length) {
    const feed = chunk.indexOf(10, position);
    if (feed < 0) break;
    line++;
    position = feed + 1;
    if (selected >= 0 && line >= until) {
      parts.push(chunk.subarray(selected, position));
      selected = -1;
    } else if (selected < 0 && line >= from && line < until) {
      selected = position;
    }
  }
  if (selected >= 0 && selected < chunk.length) parts.push(chunk.subarray(selected));
  return { feeds: line - 1, open: position < chunk.length, parts };
}

export function lineTotal(scan: LineScan): number {
  return scan.feeds + (scan.open ? 1 : 0);
}
