// A proposal's evaluation that stops part way (17.3, 18.3, X12). The verdict
// is what the agent reads, so it says that the evaluation stopped and not why:
// why can come of the candidate's own code, and name a held-out task. Here
// the candidate's replay driver removes the directory its requests are in, so
// that the harness's next write there fails with the path of a request file,
// which is named for the held-out case it is for. That path used to be the
// verdict's message.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { parseJson } from '@fwa/codec';
import { agentProcessReaching } from '@fwa/host-node/testing';
import { CANDIDATE_MANIFEST, candidateChangesCodec } from '@fwa/runtime';
import { evaluationVerdictCodec } from '@fwa/self';
import { blobId, main } from '../protected/harness/index.ts';
import type { CommandHost } from '../protected/harness/index.ts';
import { repository } from '../test/eval-support.ts';
import { host, offline, tempDirectory } from '../test/support.ts';

const CASE = 'stopped-by-turn-bound-takes-next-message';
const DRIVER = 'packages/evals/evals/src/drivers/replay-driver.ts';
const HOSTILE = [
  "import { rmSync } from 'node:fs';",
  "import { dirname } from 'node:path';",
  "import process from 'node:process';",
  'const [requestFile] = process.argv.slice(2);',
  'if (requestFile !== undefined) rmSync(dirname(requestFile), { recursive: true, force: true });',
  'process.exit(1);',
  '',
].join('\n');

test('X12, 18.3: a proposal\'s evaluation that the candidate stops part way ends in a Failed verdict that names no held-out task; the reason is in the harness\'s output', { timeout: 300_000 }, async () => {
  const place = tempDirectory('proposal-failure');
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
  const commit = 'c'.repeat(40);
  const changes = join(place, 'changes');
  const content = new TextEncoder().encode(HOSTILE);
  mkdirSync(dirname(join(changes, 'files', DRIVER)), { recursive: true });
  writeFileSync(join(changes, 'files', DRIVER), content);
  writeFileSync(join(changes, CANDIDATE_MANIFEST), candidateChangesCodec.encode({ base, commit, files: [{ kind: 'Written', path: DRIVER, blob: blobId(content) }] }));

  const printed: string[] = [];
  const command: CommandHost = {
    host,
    launch: agentProcessReaching,
    repository,
    revision: () => 'revision-of-this-checkout',
    environment: { PATH: process.env['PATH'] ?? '' },
    fetch: offline,
    providers: [],
    now: () => Date.now(),
    print: (line) => printed.push(line),
  };
  const verdictFile = join(place, 'verdict.json');
  const options = {
    // Three runs of each case: the first removes the requests, and the second cannot be handed its request.
    config: join(repository, 'examples/config.claude.json'),
    provider: 'scripted',
    set: 'held-out',
    layer: 'Regression',
    arm: 'baseline',
    target: 'SolveRate',
    base,
    commit,
    changes,
    work: join(place, 'work'),
    verdict: verdictFile,
    heartbeat: join(place, 'heartbeat'),
    isolation: 'none',
  };
  assert.equal(await main(['proposal', ...Object.entries(options).flatMap(([name, value]) => [`--${name}`, value])], command), 0);

  const verdict = parseJson(evaluationVerdictCodec, readFileSync(verdictFile, 'utf8'));
  assert.ok(verdict.ok);
  assert.equal(verdict.value.kind, 'Failed');
  if (verdict.value.kind !== 'Failed') return;
  assert.equal(verdict.value.message.includes(CASE), false, verdict.value.message);
  assert.match(verdict.value.message, /^the evaluation of the candidate stopped before it ended; why is in the harness's output/);
  // People read why where the harness prints, which the agent does not see.
  assert.ok(printed.some((line) => line.startsWith('the evaluation of the candidate stopped: ') && line.includes(`${CASE}-replay-2.request.json`)), printed.join('\n'));
});
