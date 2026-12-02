// Newline-delimited framing for the realm channel. Messages are split on the
// line-feed byte only: JSON text may legally contain other characters that
// some line readers treat as line ends.

import type { Readable } from 'node:stream';

export function onLines(stream: Readable, line: (text: string) => void, end: () => void): void {
  let pending: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => {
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
  });
  stream.on('end', end);
}
