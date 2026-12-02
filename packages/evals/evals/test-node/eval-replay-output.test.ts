// What the harness reads of a replay process (17.1, 17.2): all that reaches
// its output, until the output is closed, and not only what had been read by
// the moment the process was seen to exit. Node gives no order between a
// process's exit and the end of its output; here the order is forced: the
// process exits first, and the reply comes after, from a process it started.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { agentProcessReaching } from '@fwa/host-node/testing';
import { loadSuite, repositorySuite, runEvaluation } from '../protected/harness/index.ts';
import { evaluation, repository, suiteOf } from '../test/eval-support.ts';
import { tempDirectory } from '../test/support.ts';

test('17.2: a replay\'s reply that reaches its output after the replay process has exited is read, and its case is solved', async () => {
  const kase = loadSuite(repositorySuite(repository)).cases.find((found) => found.id === 'stopped-by-turn-bound-takes-next-message');
  assert.ok(kase !== undefined);
  const driver = join(repository, 'packages/evals/evals/src/drivers/replay-driver.ts');
  // It starts this revision's replay driver on the request, on the same output, and exits without waiting for it.
  const launcher = join(tempDirectory('replay-output'), 'exits-first.ts');
  writeFileSync(
    launcher,
    [
      "import { spawn } from 'node:child_process';",
      "import process from 'node:process';",
      `spawn(process.execPath, ['--no-warnings', ${JSON.stringify(driver)}, ...process.argv.slice(2)], { stdio: ['ignore', 'inherit', 'inherit'] });`,
      'process.exit(0);',
    ].join('\n'),
  );
  const options = evaluation(suiteOf([], {}, [kase]), {
    replayModule: launcher,
    selection: { sets: ['held-out'], layers: ['Regression'], arms: ['baseline'] },
    launch: (module, args, directory, configFile, connects) => (module === launcher ? { command: process.execPath, args: ['--no-warnings', module, ...args] } : agentProcessReaching(module, args, directory, configFile, connects)),
  });
  const end = await runEvaluation(options);
  assert.deepEqual(
    end.records.map((record) => (record.outcome.kind === 'Solved' ? 'Solved' : record.outcome.reasons.map((reason) => reason.detail).join('; '))),
    ['Solved'],
  );
});
