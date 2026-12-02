// The heartbeat of a proposal's evaluation (17.3, 18.3). The Local evaluator
// starts the harness again when its heartbeat file is older than a minute, so
// the harness must touch it while it builds the two checkouts too, however
// long their installs take. Here the package manager is a stand-in that takes
// three heartbeats' time and, while it runs, measures how old the heartbeat
// file gets; then it fails, which ends the evaluation.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { parseJson } from '@fwa/codec';
import { agentProcessReaching } from '@fwa/host-node/testing';
import { CANDIDATE_MANIFEST, candidateChangesCodec } from '@fwa/runtime';
import { evaluationVerdictCodec } from '@fwa/self';
import { HEARTBEAT_MS, main } from '../protected/harness/index.ts';
import type { CommandHost } from '../protected/harness/index.ts';
import { repository } from '../test/eval-support.ts';
import { host, offline, tempDirectory } from '../test/support.ts';

test('17.3, 18.3: a proposal\'s evaluation touches its heartbeat while the checkouts are installed, however long that takes', { timeout: 120_000 }, async () => {
  const place = tempDirectory('proposal-heartbeat');
  const heartbeat = join(place, 'heartbeat');
  const ages = join(place, 'ages');
  const watcher = join(place, 'watch.mjs');
  writeFileSync(
    watcher,
    [
      "import { appendFileSync, statSync } from 'node:fs';",
      `const until = Date.now() + ${String(3 * HEARTBEAT_MS)};`,
      'let oldest = 0;',
      'while (Date.now() < until) {',
      `  oldest = Math.max(oldest, Date.now() - statSync(${JSON.stringify(heartbeat)}).mtimeMs);`,
      '  await new Promise((resolve) => setTimeout(resolve, 100));',
      '}',
      `appendFileSync(${JSON.stringify(ages)}, \`\${String(Math.round(oldest))}\\n\`);`,
      "process.stderr.write('the stand-in installs nothing');",
      'process.exit(1);',
    ].join('\n'),
  );
  const bin = join(place, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(watcher)}\n`);
  chmodSync(join(bin, 'pnpm'), 0o755);
  // The harness runs the package manager it finds on its PATH.
  process.env['PATH'] = `${bin}:${process.env['PATH'] ?? ''}`;

  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
  const commit = 'c'.repeat(40);
  const changes = join(place, 'changes');
  mkdirSync(changes);
  writeFileSync(join(changes, CANDIDATE_MANIFEST), candidateChangesCodec.encode({ base, commit, files: [] }));
  const command: CommandHost = {
    host,
    launch: agentProcessReaching,
    repository,
    revision: () => 'revision-of-this-checkout',
    environment: { PATH: process.env['PATH'] },
    fetch: offline,
    providers: [],
    now: () => Date.now(),
    print: () => undefined,
  };
  const verdictFile = join(place, 'verdict.json');
  const options = {
    config: join(repository, 'examples/config.claude.json'),
    provider: 'scripted',
    set: 'dev',
    layer: 'Tasks',
    arm: 'baseline',
    target: 'SolveRate',
    base,
    commit,
    changes,
    work: join(place, 'work'),
    verdict: verdictFile,
    heartbeat,
    isolation: 'none',
  };
  assert.equal(await main(['proposal', ...Object.entries(options).flatMap(([name, value]) => [`--${name}`, value])], command), 0);

  const verdict = parseJson(evaluationVerdictCodec, readFileSync(verdictFile, 'utf8'));
  assert.ok(verdict.ok);
  assert.equal(verdict.value.kind === 'Failed' && verdict.value.message.includes('the stand-in installs nothing'), true, JSON.stringify(verdict.value));
  const [oldest] = readFileSync(ages, 'utf8').trim().split('\n').map(Number);
  assert.ok(oldest !== undefined && oldest < 2 * HEARTBEAT_MS, `the heartbeat was ${String(oldest)} ms old while the install ran`);
});
