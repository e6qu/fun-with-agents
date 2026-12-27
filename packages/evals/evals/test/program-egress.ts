// Both sandboxes use the real proxy with a scripted transport. The server
// deliberately reflects the injected credential in a header and the body.
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { HostName, RoleName, SecretId, none } from '@fwa/core';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { host, log, readFile, settled, tempDirectory, toolResults } from './support.ts';

export async function programEgress(image?: string, basic = true) {
  const secret = 'fixture-service-credential-49562082';
  const site = 'service.example';
  const id = basic ? 'service-password' : 'service-key';
  const role = 'lead';
  assert.ok(HostName.is(site) && SecretId.is(id) && RoleName.is(role));
  const get = JSON.stringify({ url: 'https://service.example/account' });
  const denied = JSON.stringify({ url: 'https://service.example/private' });
  const token = Buffer.from('reader:' + secret).toString('base64');
  const model = scriptedProvider('anthropic', [
    reply(image ? call('request', 'shell', { command: `fwa-fetch '${get}' > account && cat account` }) :
      call('request', 'run_code', { code: `return await tools.web_fetch(${get})` })),
    reply(image ? call('denied', 'shell', { command: `printf '%s' '${denied}' | fwa-fetch` }) :
      call('denied', 'run_code', { code: `return await tools.web_fetch(${denied})` })),
    reply(say('Done.')),
  ]);
  let calls = 0;
  let attached = false;
  const opened = await openNodeSession({
    host, directory: tempDirectory('program-egress'), session: 'main', environment: {},
    providers: [model.provider], telemetry: silentTelemetry, evaluation: none, notify: () => {},
    configText: exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' }),
    ...(image ? { executionEnvironment: { kind: 'Docker', image } as const } : {}),
    configureEgress: ({ egress, secrets }) => ({
      secrets: { ...secrets, names: [...secrets.names, { id, variable: 'SERVICE_PASSWORD' }] },
      egress: {
        ...egress,
        rules: [...egress.rules, { id: 'account', roles: [role], host: site, methods: ['GET'], path: { kind: 'Exact', path: '/account' } }],
        bindings: [...egress.bindings, { secret: id, roles: [role], hosts: [site],
          requests: { kind: 'Only', methods: ['GET'], paths: [{ kind: 'Exact', path: '/account' }] },
          attach: basic ? { kind: 'Basic', username: 'reader' } : { kind: 'Header', header: 'X-Api-Key', prefix: '' } }],
      },
    }),
    resolveSecret: async name => name === id ? secret : 'fixture-model-key-76543658',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      calls++;
      attached = request.url === 'https://service.example/account' && (basic ? request.headers.get('authorization') === 'Basic ' + token : request.headers.get('x-api-key') === secret);
      return new Response('account-ok ' + secret + ' ' + token, { headers: { 'x-reflected': secret, 'content-type': 'text/plain' } });
    },
  });
  try {
    opened.session.send('Read the account and check the denied route.', 'Next');
    await settled(opened);
    const output = toolResults(model.requests.at(-1)!.items).join('\n');
    const seen = JSON.stringify([model.requests, log(opened), opened.config, image ? await readFile(opened, '/workspace/account') : '']);
    assert.ok(!seen.includes(secret) && !seen.includes(token), 'credential reached an agent-visible surface');
    assert.match(output, /account-ok/);
    assert.match(output, /REDACTED:service-(password|key)/);
    assert.equal(calls, 1);
    assert.ok(attached);
    assert.ok(log(opened).filter(event => event.kind === 'egress_request').length >= 2);
  } finally { await opened.workspace.terminate(); }
}
