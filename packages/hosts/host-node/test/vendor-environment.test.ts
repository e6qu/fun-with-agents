// C1.3: the variables the vendors' SDKs read that no option of theirs overrides
// are removed from the Node command line's environment before any client is made.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { removeVendorHeaderVariables } from '../src/cli/vendor-environment.ts';

test('C1.3: custom headers for the vendors\' SDKs are removed from the environment, and only they', () => {
  const environment: { [name: string]: string | undefined } = {
    ANTHROPIC_CUSTOM_HEADERS: 'x-sent: outside the bindings',
    OPENAI_CUSTOM_HEADERS: 'x-also: outside',
    ANTHROPIC_API_KEY: 'kept: the configuration names it',
    PATH: '/bin',
  };
  assert.deepEqual(removeVendorHeaderVariables(environment), ['ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_CUSTOM_HEADERS']);
  assert.deepEqual(environment, { ANTHROPIC_API_KEY: 'kept: the configuration names it', PATH: '/bin' });
  assert.deepEqual(removeVendorHeaderVariables(environment), []);
});
