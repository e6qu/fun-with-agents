// What the test runner (test-runner.ts) answers, parsed here: the runner is
// in the sandbox, so its report is parsed like any other output of it.

import { boolean, fields, integer, list, oneOf, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

export interface TestOutcome {
  readonly name: string;
  readonly outcome: 'Passed' | 'Failed' | 'Skipped';
  readonly message: string;
}

export interface TestFileReport {
  readonly path: string;
  /** False when the file, or a module it imports, could not be loaded; `problem` says why. */
  readonly loaded: boolean;
  readonly problem: string;
  readonly tests: readonly TestOutcome[];
}

export interface TestReport {
  readonly revision: number;
  readonly files: readonly TestFileReport[];
}

export const testReportCodec: Codec<TestReport> = fields<TestReport>({
  revision: integer,
  files: list(
    fields<TestFileReport>({
      path: string,
      loaded: boolean,
      problem: string,
      tests: list(fields<TestOutcome>({ name: string, outcome: oneOf(['Passed', 'Failed', 'Skipped']), message: string })),
    }),
  ),
});

/**
 * Writes the report as lines a person or a model reads, and says whether the
 * run failed: a test failed, a file did not load, or no test ran at all.
 */
export function writeTestReport(report: TestReport, out: { readonly write: (text: string) => void }): boolean {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let unloaded = 0;
  for (const file of report.files) {
    out.write(`${file.path}\n`);
    if (!file.loaded) {
      unloaded += 1;
      out.write(`  not loaded: ${file.problem}\n`);
    }
    for (const test of file.tests) {
      if (test.outcome === 'Passed') passed += 1;
      else if (test.outcome === 'Skipped') skipped += 1;
      else failed += 1;
      out.write(test.outcome === 'Failed' ? `  FAIL ${test.name}: ${test.message}\n` : `  ${test.outcome === 'Passed' ? 'ok' : 'skipped'} ${test.name}\n`);
    }
  }
  out.write(`${String(passed)} passed, ${String(failed)} failed, ${String(skipped)} skipped, in ${String(report.files.length)} files${unloaded > 0 ? `; ${String(unloaded)} could not be loaded` : ''}\n`);
  return failed > 0 || unloaded > 0 || passed === 0;
}
