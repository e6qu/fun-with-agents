// What Python's unittest runner printed, read back: the summary line and the
// last line of each failure's traceback. Django's own runner prints this way.

export interface UnittestOutput {
  /** False when the output has no "Ran N tests" line: the run did not finish. */
  readonly finished: boolean;
  readonly ran: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly expectedFailures: number;
  readonly unexpectedSuccesses: number;
  readonly problems: readonly { readonly where: string; readonly message: string }[];
}

function counted(summary: string, name: string): number {
  const match = new RegExp(`\\b${name}=(\\d+)`).exec(summary);
  return match === null ? 0 : Number(match[1]);
}

export function parseUnittestOutput(text: string): UnittestOutput {
  const lines = text.split('\n');
  const problems: { where: string; message: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const header = /^(ERROR|FAIL): (.+)$/.exec(lines[i] ?? '');
    if (header === null) continue;
    // The traceback runs from the dashes under the header to the next row of = or -.
    let last = '';
    for (let j = i + 2; j < lines.length; j++) {
      const line = lines[j] ?? '';
      if (/^(=+|-{20,})$/.test(line)) break;
      if (line.trim() !== '' && !line.startsWith(' ') && !line.startsWith('Traceback')) last = line.trim();
    }
    problems.push({ where: header[2] ?? '', message: last.slice(0, 300) });
  }
  const ranLine = lines.find((line) => /^Ran \d+ tests? in /.test(line));
  const ran = ranLine === undefined ? 0 : Number(/^Ran (\d+)/.exec(ranLine)?.[1] ?? '0');
  const summary = lines.find((line) => /^(OK|FAILED)( \(.*\))?$/.test(line)) ?? '';
  return {
    finished: ranLine !== undefined,
    ran,
    failures: counted(summary, 'failures'),
    errors: counted(summary, 'errors'),
    skipped: counted(summary, 'skipped'),
    expectedFailures: counted(summary, 'expected failures'),
    unexpectedSuccesses: counted(summary, 'unexpected successes'),
    problems,
  };
}
