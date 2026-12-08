// Newline-delimited framing for the realm channel. Messages are split on the
// line-feed byte only: JSON text may legally contain other characters that
// some line readers treat as line ends.

import type { Readable } from 'node:stream';

/**
 * Calls `line` for each line `stream` brings. What is returned takes bytes of
 * the same stream read some other way, such as a read of its file descriptor
 * while the thread is busy, and splits them with the rest, in order.
 */
export function onLines(stream: Readable, line: (text: string) => void, end: () => void): (chunk: Buffer) => void {
  let pending: Buffer[] = [];
  const split = (chunk: Buffer): void => {
    let start = 0;
    for (;;) {
      const at = chunk.indexOf(0x0a, start);
      if (at < 0) break;
      pending.push(chunk.subarray(start, at));
      line(Buffer.concat(pending).toString('utf8'));
      pending = [];
      start = at + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  };
  stream.on('data', split);
  stream.on('end', end);
  return split;
}
