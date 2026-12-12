// On Deno a vendor SDK reads environment variables the launcher does not grant
// (ANTHROPIC_LOG and others), and an ungranted read throws, which would stop
// every real model call from a Deno session; a scripted model does not show it.
// The agent's entry makes an ungranted variable read as unset. Run by Deno only.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { denoHost } from '../src/index.ts';
import { repoRoot } from '../test/support.ts';

test('on Deno, with only the environment permission the launcher grants, the Anthropic SDK makes a model call', () => {
  const fixture = fileURLToPath(new URL('./fixtures/sdk-call.ts', import.meta.url));
  const run = spawnSync(
    denoHost().binary,
    ['run', '--no-prompt', '--no-remote', '--node-modules-dir=manual', `--allow-read=${repoRoot}`, '--allow-env=NODE_V8_COVERAGE,ANTHROPIC_API_KEY', fixture],
    { env: { ANTHROPIC_LOG: 'debug', PATH: process.env['PATH'] ?? '', NO_COLOR: '1' }, encoding: 'utf8', timeout: 120_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answered: .*Hello\./m, run.stdout + run.stderr);
});
