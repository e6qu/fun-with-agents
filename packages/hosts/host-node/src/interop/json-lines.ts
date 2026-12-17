// JSON lines over a byte stream, as `fwa rpc` and `fwa acp` read and write
// them: one message per line, split on LF alone, with a CR before it dropped.
// `readline` is not used: it also ends a line at U+2028 and U+2029, which are
// valid inside a JSON string (pi's RPC documentation makes the same point).

import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

/** The longest line read, in UTF-16 code units: the largest message a client channel takes (21.4), with room for its framing. */
export const MAX_LINE_UNITS = 2 * 1024 * 1024;

/**
 * Calls `line` with each line of `input`, in order, and resolves when the input
 * ends. A last line without its LF is a line. A line longer than
 * `MAX_LINE_UNITS` rejects: a client that sends one is not speaking the
 * protocol, and holding it would hold whatever it sends.
 */
export async function readLines(input: Readable, line: (text: string) => void): Promise<void> {
  const decoder = new StringDecoder('utf8');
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
    pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    for (;;) {
      const end = pending.indexOf('\n');
      if (end < 0) break;
      emit(pending.slice(0, end));
      pending = pending.slice(end + 1);
    }
    // A CR can arrive in a separate chunk from the LF.
    checkLength(pending.length - (pending.endsWith('\r') ? 1 : 0));
  }
  pending += decoder.end();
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
