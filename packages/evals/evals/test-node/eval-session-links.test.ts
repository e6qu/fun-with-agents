// A run's session is made by the agent's own code, as a user that owns it
// (17.2, X12). The harness grades a copy of it with its own rights, so a
// symbolic link in it would have the harness read, and write, what the link
// names: here an earlier run's graded copy, which solved the task. Such a run
// is failed, and nothing is read through the link.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { count, runEvaluation } from '../protected/harness/index.ts';
import { call, reply, say } from '../src/index.ts';
import { COMPLETED, evaluation, repository, scriptedRun, sessionTask, statement, suiteOf } from '../test/eval-support.ts';
import { tempDirectory } from '../test/support.ts';

const hello = sessionTask('dev', statement('write-hello', { prompts: ['Write the word hello, and a newline, to /workspace/hello.txt.'] }), { kind: 'FileEquals', name: 'content', path: '/workspace/hello.txt', content: 'hello\n' }, COMPLETED);
const helloRun = scriptedRun([reply(call('c1', 'write_file', { path: 'hello.txt', content: 'hello\n' })), reply(say('Written.'))]);

test('17.2, X12: a run whose session is, or holds, a symbolic link is failed, and is not graded through the link', async () => {
  const realDriver = join(repository, 'packages/evals/evals/src/drivers/eval-driver.ts');
  // The first run is the agent's own; the second makes its session a link to the first run's graded copy, and the third
  // makes a session whose log is such a link.
  const driver = join(tempDirectory('session-links'), 'links.ts');
  writeFileSync(
    driver,
    [
      "import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';",
      "import { basename, dirname, join } from 'node:path';",
      "import process from 'node:process';",
      "const request = JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8'));",
      "const run = basename(dirname(request.directory));",
      "const solved = join(dirname(dirname(dirname(request.directory))), 'graded', 'write-hello-baseline-1');",
      "if (run.endsWith('-2')) symlinkSync(solved, request.directory);",
      "else if (run.endsWith('-3')) { mkdirSync(request.directory); symlinkSync(join(solved, 'session.sqlite'), join(request.directory, 'session.sqlite')); }",
      `else await import(${JSON.stringify(realDriver)});`,
    ].join('\n'),
  );
  const options = evaluation(suiteOf([hello], { 'write-hello': [helloRun] }), { driverModule: driver, runs: count(3) });
  const end = await runEvaluation(options);
  assert.equal(end.kind, 'Finished');
  const outcomes = end.records.map((record) => (record.outcome.kind === 'Solved' ? 'Solved' : record.outcome.reasons.map((reason) => `${reason.kind}: ${reason.detail}`).join('; ')));
  assert.equal(outcomes[0], 'Solved');
  assert.match(outcomes[1] ?? '', /^RunFailed: the session is not a plain directory of files: \. is a symbolic link/);
  assert.match(outcomes[2] ?? '', /^RunFailed: the session is not a plain directory of files: session\.sqlite is a symbolic link/);
  assert.equal(end.records[1]?.spend, 0);
});
