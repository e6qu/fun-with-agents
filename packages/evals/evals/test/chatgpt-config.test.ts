// A ChatGPT sign-in in the configuration (24.3, 24.4): the shipped example is
// taken, and what the configuration check refuses of a sign-in and its file.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { policyReport } from '@fwa/runtime';
import { parseSessionConfig } from '@fwa/host-node/assemble';

interface Raw {
  [key: string]: unknown;
}

type Shape = { egress: { credentials: Raw[]; bindings: Raw[] }; secrets: { names: Raw[]; signIns: Raw[] } };

const EXAMPLE = new URL('../../../../examples/config.chatgpt.json', import.meta.url);

function changed(change: (config: Shape) => void): string {
  const config = JSON.parse(readFileSync(EXAMPLE, 'utf8')) as Shape;
  change(config);
  return JSON.stringify(config);
}

function refusal(text: string): string {
  try {
    parseSessionConfig(text);
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
  assert.fail('the configuration was taken');
}

test('24.4: the ChatGPT example is taken: the model\'s token is minted from the sign-in, and no API key is listed', () => {
  const config = parseSessionConfig(readFileSync(EXAMPLE, 'utf8'));
  assert.deepEqual(config.secrets.names.map((entry) => entry.id), []);
  assert.deepEqual(config.secrets.signIns.map((entry) => entry.id), ['chatgpt-sign-in']);
  const report = policyReport(config).join('\n');
  assert.match(report, /the token the proxy mints for credential "chatgpt", an OpenAI API token billed to the ChatGPT plan signed in as client "client-id-printed-by-fwa-login-chatgpt", is attached by the egress proxy to POST requests to api\.openai\.com at \/v1\/responses/);
});

test('24.4: a sign-in is kept only as a sign-in, used only by a ChatGPT sign-in, at an absolute path', () => {
  // The refresh token is replaced as it is used: a variable of the environment cannot keep the replacement.
  assert.match(
    refusal(changed((config) => {
      config.secrets.signIns = [];
      config.secrets.names.push({ id: 'chatgpt-sign-in', variable: 'FWA_CHATGPT_REFRESH' });
    })),
    /egress credential "chatgpt" is a ChatGPT sign-in, so secret "chatgpt-sign-in" must be one of secrets\.signIns/,
  );
  assert.match(refusal(changed((config) => config.secrets.signIns.push({ id: 'spare', file: '/home/you/spare.json' }))), /secrets\.signIns: "spare" is the sign-in of no ChatGptSignIn credential/);
  assert.match(refusal(changed((config) => (config.secrets.signIns = [{ id: 'chatgpt-sign-in', file: 'chatgpt.json' }]))), /the file of "chatgpt-sign-in" must be an absolute path/);
  assert.match(
    refusal(changed((config) => {
      config.secrets.signIns.push({ id: 'chatgpt-sign-in', file: '/home/you/other.json' });
    })),
    /secret "chatgpt-sign-in" is listed twice in the secret store/,
  );
  assert.match(refusal(changed((config) => (config.egress.credentials = config.egress.credentials.map((credential) => ({ ...credential, handOut: { kind: 'ToRoles', roles: ['lead'] } }))))), /handOut must be Never/);
  assert.match(
    refusal(changed((config) => {
      config.egress.credentials.push({ kind: 'OAuthClientCredentials', id: 'other', tokenUrl: 'https://auth.example.com/token', clientId: 'c', clientSecret: 'chatgpt-sign-in', clientAuthentication: 'Basic', scopes: [], unstatedLifetimeMs: 60_000, handOut: { kind: 'Never' } });
      config.egress.bindings.push({ secret: 'other', hosts: ['docs.example.com'], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: ['lead'] });
    })),
    /secret "chatgpt-sign-in", which is a sign-in; only a ChatGptSignIn credential uses one/,
  );
});
