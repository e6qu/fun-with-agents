// The secrets an address carries in its fragment (7.3): read so that a base64
// key keeps its `+`, and taken out of the address while the rest stays as it was.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { secretsInFragment } from '../src/web/page/address-secrets.ts';

test('7.3: a secret in the address keeps its "+" and "/", and a percent-encoded one is decoded', () => {
  const read = secretsInFragment('secret.anthropic-key=sk+ab/cd==&secret.relay-token=a%2Bb%20c');
  assert.deepEqual(read.secrets, [
    { name: 'anthropic-key', value: 'sk+ab/cd==' },
    { name: 'relay-token', value: 'a+b c' },
  ]);
  assert.equal(read.rest, '');
});

test('7.3: the secrets are taken out of the fragment, the other parts stay as written, and an empty secret is dropped', () => {
  const read = secretsInFragment('main&secret.key=&view=a+b%20c&secret.other=x');
  assert.deepEqual(read.secrets, [{ name: 'other', value: 'x' }]);
  assert.equal(read.rest, 'main&view=a+b%20c');
  assert.deepEqual(secretsInFragment(''), { secrets: [], rest: '' });
});

test('7.3: a secret that is not percent-encoded text is refused, without its value in the message', () => {
  assert.throws(() => secretsInFragment('secret.key=ab%zz'), (error: unknown) => error instanceof Error && /not percent-encoded/.test(error.message) && !error.message.includes('ab%zz'));
});
