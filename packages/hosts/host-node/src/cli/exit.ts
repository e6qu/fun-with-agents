// The CLI can own active handles after its command finishes, so it exits
// explicitly. On pipes a write can still be queued then, even if it returned
// true. Wait for a write behind the last output on each stream before exit.
import process from 'node:process';
import type { Writable } from 'node:stream';

function flushed(stream: Writable): Promise<void> {
  if (!stream.writable || !stream.writableLength) return Promise.resolve();
  return new Promise((resolve, reject) => {
    stream.write('', (error) => error ? reject(error) : resolve());
  });
}

export function exitWith(running: Promise<number>): void {
  void running.catch((cause: unknown) => {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    return 1;
  }).then(async (code) => {
    await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
    process.exit(code);
  }).catch(() => process.exit(1));
}
