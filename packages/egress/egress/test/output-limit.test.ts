// The setting for a model call through `fwa egress serve` that sets no output
// limit (29.3): what is decided for a call, and which settings a configuration
// may hold. A limit is inserted only where the proxy would serve the call
// anyway, and never above what a model of the vendor may write.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ModelName } from '@fwa/core';
import type { ProviderName, RoleDefinition, RoleName } from '@fwa/core';
import { checkOutputLimits, decideOutputLimit, describeOutputLimitProblem } from '../src/index.ts';
import type { MissingOutputLimit, RoleOutputLimits } from '../src/index.ts';
import { CODER, count, host, MODEL, microUsd, parameters, REVIEWER, role, rule } from './support.ts';

const REFUSE: MissingOutputLimit = { kind: 'Refuse' };
const insert = (tokens: number): MissingOutputLimit => ({ kind: 'Insert', tokens: count(tokens) });

function definition(name: RoleName, provider: ProviderName, model: string, maxOutputTokens: number): RoleDefinition {
  const parsed = ModelName.parse(model);
  if (!parsed.ok) throw new Error('not a model name');
  const price = microUsd(1_000_000);
  return {
    name,
    tier: 'lead',
    instructions: '',
    tools: [],
    paths: [],
    model: { provider, model: parsed.value, maxOutputTokens: count(maxOutputTokens), effort: 'high', pricing: { inputPerMillion: price, outputPerMillion: price, cacheReadPerMillion: price, cacheWritePerMillion: price } },
  };
}

/** The coder may reach both vendors with a key; the reviewer has neither rule nor key. */
const EGRESS = parameters({
  rules: [rule('anthropic', 'api.anthropic.com', ['POST'], '/v1/messages'), rule('openai', 'api.openai.com', ['POST'], '/v1/responses')],
  bindings: [{ secret: MODEL, hosts: [host('api.anthropic.com'), host('api.openai.com')], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'x-api-key', prefix: '' }, roles: [CODER] }],
});

const ROLES = [definition(CODER, 'anthropic', 'claude-test', 16000), definition(REVIEWER, 'openai', 'gpt-test', 8000)];

test('29.3: a call without a limit is given the route\'s inserted one or refused, and a limit the call sets is kept or, if it is not a whole number of at least 1, refused', () => {
  const setting: RoleOutputLimits = { role: CODER, anthropic: REFUSE, openai: insert(4000) };
  assert.deepEqual(decideOutputLimit(setting, 'openai', { kind: 'Absent' }), { kind: 'Insert', field: 'max_output_tokens', tokens: 4000 });
  assert.equal(decideOutputLimit(setting, 'anthropic', { kind: 'Absent' }).kind, 'Refuse');
  assert.deepEqual(decideOutputLimit(setting, 'openai', { kind: 'Count', tokens: 10 }), { kind: 'Given', tokens: 10 });
  assert.equal(decideOutputLimit(setting, 'openai', { kind: 'Count', tokens: 0 }).kind, 'Refuse');
  const malformed = decideOutputLimit(setting, 'openai', { kind: 'Malformed' });
  assert.ok(malformed.kind === 'Refuse' && malformed.reason.startsWith('"max_output_tokens" is required here'));
});

test('29.3: every role has one setting, and a number is inserted only on a route the role reaches with a key, within the smallest output limit of that vendor\'s models', () => {
  const coder: RoleOutputLimits = { role: CODER, anthropic: insert(16000), openai: insert(8000) };
  const reviewer: RoleOutputLimits = { role: REVIEWER, anthropic: REFUSE, openai: REFUSE };
  const good = [coder, reviewer];
  assert.deepEqual(checkOutputLimits(good, ROLES, EGRESS), []);

  const said = (settings: readonly RoleOutputLimits[]): string[] => checkOutputLimits(settings, ROLES, EGRESS).map(describeOutputLimitProblem);
  assert.deepEqual(said([coder]), ['role "reviewer" has no entry; every role needs one, saying for each route whether a call without an output limit is refused or given one']);
  assert.deepEqual(said([...good, { role: role('nobody'), anthropic: REFUSE, openai: REFUSE }]), ['role "nobody" is not in the role catalogue']);
  assert.deepEqual(said([...good, { role: REVIEWER, anthropic: REFUSE, openai: REFUSE }]), ['role "reviewer" has two entries']);
  assert.deepEqual(said([{ role: CODER, anthropic: insert(0), openai: insert(8001) }, reviewer]), [
    'role "coder", anthropic: an inserted limit must be at least 1 token',
    'role "coder", openai: 8001 tokens is over the output limit of model "gpt-test" (8000), which the proxy also serves',
  ]);
  assert.match(said([coder, { role: REVIEWER, anthropic: insert(100), openai: REFUSE }]).join('\n'), /role "reviewer", anthropic: no egress rule lets the role POST to https:\/\/api\.anthropic\.com\/v1\/messages with a key bound to it there/);
  // No OpenAI model in the catalogue: the proxy prices no call on that route.
  const anthropicOnly = [definition(CODER, 'anthropic', 'claude-test', 16000), definition(REVIEWER, 'anthropic', 'claude-test', 16000)];
  assert.deepEqual(checkOutputLimits(good, anthropicOnly, EGRESS).map((problem) => problem.kind), ['NoModel']);
});
