// The result log (17.2): one record per line, and only ever added to. This
// module is the only code that writes a result log, and appending a line is
// the only write it makes: there is no function here, or anywhere in the
// harness, that rewrites, truncates or deletes one.

import { appendFileSync, readFileSync } from 'node:fs';
import { parseResultLog, resultLine } from '../pure/index.ts';
import type { ResultRecord } from '../pure/index.ts';

/** Adds one record to the end of the log. The file is created if it is not there. */
export function appendResult(file: string, record: ResultRecord): void {
  // The append flag: the operating system puts the line at the end whatever else has the file open.
  appendFileSync(file, resultLine(record), { flag: 'a' });
}

/** Every record of a log, in order. A line that does not parse is an error that names the line and the place in it. */
export function readResults(file: string): readonly ResultRecord[] {
  const parsed = parseResultLog(readFileSync(file, 'utf8'));
  if (!parsed.ok) throw new Error(`${file}, line ${parsed.error.line}: does not parse at ${parsed.error.error.path}: expected ${parsed.error.error.expected}, found ${parsed.error.error.found}`);
  return parsed.value;
}
