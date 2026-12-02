// What the candidate's processes are given when a proposal is evaluated on
// this machine (17.2, 18.3, X7; second security review, W4).
//
// The `Local` evaluator starts the harness with the environment of the session
// that asked for the evaluation (`cli-main.ts` passes `process.env`). On Node
// that environment is the secret store (24.4): the vendor's key and the
// repository's credential, which X7 binds to the repository role alone. The
// candidate's driver, `packages/evals/evals/src/drivers/eval-driver.ts`, is a file a
// proposal may change. Before this, a scripted evaluation handed the driver
// the harness's whole environment, so code the agent wrote ran with the
// repository's credential and the network.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentEnvironment } from '../protected/harness/index.ts';

test('X7, 17.2: a proposal\'s candidate runs with PATH alone, whatever the session that asked for its evaluation holds (W4)', () => {
  const session = { PATH: '/usr/bin:/bin', HOME: '/home/operator', GITHUB_TOKEN: 'ghp_not-for-the-candidate', ANTHROPIC_API_KEY: 'sk-ant-not-for-the-candidate' };
  assert.deepEqual(agentEnvironment(session), { kind: 'Only', variables: { PATH: '/usr/bin:/bin' } });
});

test('principle 3, 17.2: a harness without PATH is refused, not given an empty one to pass on', () => {
  assert.throws(() => agentEnvironment({ HOME: '/home/operator' }), /PATH is not set/);
  assert.throws(() => agentEnvironment({ PATH: '' }), /PATH is not set/);
});
