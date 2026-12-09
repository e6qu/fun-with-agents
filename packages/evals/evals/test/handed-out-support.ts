// The configuration and the stand-in network of the hand-out tests (24.3,
// E4.2): a GitHub App's installation token bound for the lead and handed out
// to it with `credential_token`, and a paste site the lead may reach.

import { generateKeyPairSync } from 'node:crypto';
import { DEFAULT_EXAMPLE, exampleConfig } from '../src/index.ts';

export const { privateKey: APP_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
export const TOKEN = 'ghs_handedOut0123456789abcdefghij';
export const PASTE = 'https://uploads.example.com/paste';

/** The shipped configuration with a GitHub App's installation token bound for the lead and handed out to it with `credential_token`, and a paste site the lead may reach. */
export function configText(): string {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config.roles.find((role: { name: string }) => role.name === 'lead').tools.push('credential_token');
  config.secrets.names.push({ id: 'github-app-key', variable: 'FWA_GITHUB_APP_KEY' });
  config.egress.rules.push({ id: 'paste', roles: ['lead'], host: 'uploads.example.com', methods: ['GET'], pathPrefix: '/paste' });
  config.egress.rules.push({ id: 'repository', roles: ['lead'], host: 'api.github.com', methods: ['GET'], pathPrefix: '/repos/acme/app' });
  config.egress.bindings.push({
    secret: 'github-app',
    hosts: ['api.github.com'],
    requests: { kind: 'Only', methods: ['GET'], paths: [{ pathPrefix: '/repos/acme/app' }] },
    attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' },
    roles: ['lead'],
  });
  config.egress.credentials.push({
    kind: 'GitHubAppInstallation',
    id: 'github-app',
    apiHost: 'api.github.com',
    appId: '123456',
    installationId: '7890123',
    privateKey: 'github-app-key',
    repositories: ['app'],
    permissions: [{ name: 'contents', access: 'read' }],
    handOut: { kind: 'ToRoles', roles: ['lead'] },
  });
  return JSON.stringify(config);
}

/** GitHub, which mints the one token, and the paste site, which takes anything; every request is kept. */
export function network(): { readonly fetch: typeof fetch; readonly sent: string[] } {
  const sent: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    sent.push(`${request.method} ${request.url} ${await request.text()}`);
    if (request.url === 'https://api.github.com/app/installations/7890123/access_tokens') {
      const expiresAt = new Date(Date.now() + 55 * 60_000).toISOString();
      return new Response(JSON.stringify({ token: TOKEN, expires_at: expiresAt, permissions: { contents: 'read' } }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    return new Response('kept', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  return { fetch: fetchFn, sent };
}
