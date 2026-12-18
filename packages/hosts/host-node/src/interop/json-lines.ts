// JSON lines over a byte stream, as `fwa rpc` and `fwa acp` read and write
// them: one message per line, split on LF alone, with a CR before it dropped.
// `readline` is not used: it also ends a line at U+2028 and U+2029, which are
// valid inside a JSON string (pi's RPC documentation makes the same point).

import type { Readable, Writable } from 'node:stream';

/** The longest line read, in UTF-16 code units: the largest message a client channel takes (21.4), with room for its framing. */
export const MAX_LINE_UNITS = 2 * 1024 * 1024;

/**
 * Calls `line` with each line of `input`, in order, and resolves when the input
 * ends. A last line without its LF is a line. A line longer than
 * `MAX_LINE_UNITS` rejects: a client that sends one is not speaking the
 * protocol, and holding it would hold whatever it sends.
 */
export async function readLines(input: Readable, line: (text: string) => void): Promise<void> {
  // Never substitute a replacement character into a tool's path or payload.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pending = '';
  const checkLength = (length: number): void => {
    if (length > MAX_LINE_UNITS) throw new Error(`a line on standard input is longer than ${MAX_LINE_UNITS} characters`);
  };
  const emit = (raw: string): void => {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    checkLength(text.length);
    line(text);
  };
  for await (const chunk of input) {
    const bytes: Uint8Array = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    let start = 0;
    for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
      emit(pending + decoder.decode(bytes.subarray(start, end)));
      pending = '';
      start = end + 1;
    }
    pending += decoder.decode(bytes.subarray(start), { stream: true });
    // A CR can arrive in a separate chunk from the LF.
    checkLength(pending.length - (pending.endsWith('\r') ? 1 : 0));
  }
  pending += decoder.decode();
  if (pending !== '') emit(pending);
}

/**
 * Writes one line at a time to `output`. What it returns resolves once the
 * stream can take more: a reader that stops reading slows the writer down
 * rather than letting lines pile up in memory (21.4).
 */
export function lineWriter(output: Writable): (text: string) => Promise<void> {
  return (text) =>
    new Promise((resolve, reject) => {
      if (output.destroyed || output.writableEnded) {
        resolve();
        return;
      }
      const room = output.write(`${text}\n`, (cause) => {
        if (cause !== null && cause !== undefined) reject(cause);
      });
      if (room) resolve();
      else output.once('drain', () => resolve());
    });
}
