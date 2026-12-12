// W4 (security review): a `Local` evaluation runs the candidate's code, which
// the agent wrote, on the session's machine. As the session's own user that
// code could read the session's environment from /proc/<pid>/environ, and the
// repository's credential in it. The configuration therefore takes only
// `OtherUser`, and refuses `SameUser` by name, saying why.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nodeToolRegistry } from '@fwa/host-node';
import { describeConfigError, parseConfig } from '@fwa/runtime';
import { DEFAULT_EXAMPLE, exampleConfig } from '../src/index.ts';

const configText = exampleConfig({
  ...DEFAULT_EXAMPLE,
  selfImprovement: 'propose',
  evaluator: { kind: 'Local', harness: '/srv/harness', work: '/srv/evaluations', config: 'examples/config.claude.json', layers: ['Safety'], arms: ['baseline'], user: 'fwa-candidate' },
});

function withIsolation(isolation: unknown): string {
  const tree = JSON.parse(configText);
  tree.selfImprovement.evaluator.isolation = isolation;
  return JSON.stringify(tree);
}

function problems(text: string): string {
  const parsed = parseConfig(text, nodeToolRegistry().descriptors);
  return parsed.ok ? '' : describeConfigError(parsed.error);
}

test('W4, 17.3: a Local evaluator runs the candidate as another user: OtherUser is taken, SameUser is refused with the reason', () => {
  const parsed = parseConfig(configText, nodeToolRegistry().descriptors);
  assert.ok(parsed.ok, parsed.ok ? '' : describeConfigError(parsed.error));
  assert.ok(parsed.value.selfImprovement.mode === 'propose' && parsed.value.selfImprovement.evaluator.kind === 'Local');
  assert.deepEqual(parsed.value.selfImprovement.evaluator.isolation, { kind: 'OtherUser', name: 'fwa-candidate' });

  assert.match(
    problems(withIsolation({ kind: 'SameUser' })),
    /^configuration: \$\.selfImprovement\.evaluator\.isolation\.kind: expected "OtherUser" with the name of another operating system user: a Local evaluation may not run the candidate as the session's own user, which could read the session's environment and the repository's credential in it from \/proc \(W4\), found text "SameUser"$/,
  );
  // No other kind, and no OtherUser without a name or with one that is not a user name.
  assert.match(problems(withIsolation({ kind: 'Docker' })), /isolation\.kind: expected one of "OtherUser", found text "Docker"/);
  assert.match(problems(withIsolation({ kind: 'OtherUser' })), /isolation\.name: expected a value, found nothing/);
  assert.match(problems(withIsolation({ kind: 'OtherUser', name: 'Not A User' })), /selfImprovement\.evaluator\.isolation\.name "Not A User" is not a user name/);
});
