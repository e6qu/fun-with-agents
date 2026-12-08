// Minted credentials and scoped bindings in the configuration (24.3): what
// the configuration check refuses, and what the policy report says of them.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { policyReport } from '@fwa/runtime';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { DEFAULT_EXAMPLE, exampleConfig } from '../src/index.ts';

interface Raw {
  [key: string]: unknown;
}

const SCOPE = { kind: 'Only', methods: ['GET'], paths: [{ pathPrefix: '/repos/acme/app' }] };

/** The shipped configuration with a GitHub App's installation token bound for the lead and the implementer, and handed out to both. */
function withApp(change: (config: { egress: { rules: Raw[]; bindings: Raw[]; credentials: Raw[] }; secrets: { names: Raw[] } }) => void = () => undefined): string {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE)) as { egress: { rules: Raw[]; bindings: Raw[]; credentials: Raw[] }; secrets: { names: Raw[] } };
  config.secrets.names.push({ id: 'github-app-key', variable: 'FWA_GITHUB_APP_KEY' });
  config.egress.rules.push({ id: 'repository', roles: ['lead', 'implementer'], host: 'api.github.com', methods: ['GET'], pathPrefix: '/repos/acme/app' });
  config.egress.bindings.push({ secret: 'github-app', hosts: ['api.github.com'], requests: SCOPE, attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: ['lead', 'implementer'] });
  config.egress.credentials.push({
    kind: 'GitHubAppInstallation',
    id: 'github-app',
    apiHost: 'api.github.com',
    appId: '123456',
    installationId: '7890123',
    privateKey: 'github-app-key',
    repositories: ['app'],
    permissions: [{ name: 'contents', access: 'read' }],
    handOut: { kind: 'ToRoles', roles: ['lead', 'implementer'] },
  });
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

test('24.3: a credential bound and handed out is taken, and the policy report says what goes where', () => {
  const report = policyReport(parseSessionConfig(withApp())).join('\n');
  assert.match(report, /the token the proxy mints for credential "github-app", an installation token of GitHub App 123456 for app \(contents read\), is attached by the egress proxy to GET requests to api\.github\.com at \/repos\/acme\/app and beneath/);
  assert.match(report, /the token of credential "github-app" is handed out to it with credential_token, with at most an hour to live/);
  assert.match(report, /secret "model-key" is attached by the egress proxy to POST requests to api\.anthropic\.com at \/v1\/messages and beneath/);
});

test('24.3: a credential must be minted from a listed secret, and may not share an id with one', () => {
  assert.match(
    refusal(withApp((config) => config.secrets.names.splice(config.secrets.names.findIndex((name) => name['id'] === 'github-app-key'), 1))),
    /egress credential "github-app" is minted from secret "github-app-key", which the secret store does not list/,
  );
  assert.match(refusal(withApp((config) => config.secrets.names.push({ id: 'github-app', variable: 'FWA_OTHER' }))), /egress credential "github-app" has the id of a secret the store lists/);
  assert.match(refusal(withApp((config) => config.egress.bindings.push({ secret: 'github-app-key', hosts: ['uploads.example.com'], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'x-key', prefix: '' }, roles: ['lead'] }))), /secret github-app-key is what credential github-app is minted from, and is bound/);
});

test('24.3: no rule may let a role ask for a credential\'s token itself', () => {
  assert.match(
    refusal(withApp((config) => config.egress.rules.push({ id: 'whole-api', roles: ['lead'], host: 'api.github.com', methods: ['POST'], pathPrefix: '/' }))),
    /egress rule whole-api lets role lead ask for the token of credential github-app itself; only the proxy may/,
  );
});

test('L4: a role a parent can start with tools is handed out no token, and carries no secret to more requests, than its parent', () => {
  const handedToChild = withApp((config) => {
    const credential = config.egress.credentials[0];
    if (credential !== undefined) credential['handOut'] = { kind: 'ToRoles', roles: ['implementer'] };
  });
  assert.match(refusal(handedToChild), /the token of credential "github-app" is handed out to role "implementer" and not to role "lead", which may start "implementer" with tools \(L4\)/);

  const widerForChild = withApp((config) => {
    config.egress.bindings.pop();
    config.egress.bindings.push({ secret: 'github-app', hosts: ['api.github.com'], requests: { kind: 'Only', methods: ['GET'], paths: [{ pathPrefix: '/repos/acme/app/issues' }] }, attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: ['lead'] });
    config.egress.bindings.push({ secret: 'github-app', hosts: ['api.github.com'], requests: SCOPE, attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: ['implementer'] });
  });
  assert.match(refusal(widerForChild), /secret "github-app" is bound to more of the requests to api\.github\.com for role "implementer" than for role "lead", which may start "implementer" with tools \(L4\)/);
});
