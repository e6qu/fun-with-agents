// npm install on the browser host (design 7.6): the agent's Worker resolves
// the tree and fetches packuments and tarballs through the egress proxy and
// the relay; the realm's Worker on the sandbox origin checks and unpacks each
// into the workspace. The same tool and the same realm handler as on Node.
//
// Chromium, Firefox or WebKit (FWA_BROWSER), driven by Playwright. The model is scripted, and the network
// beyond the relay is a stand-in npm registry, a function of this file.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { call, reply, say } from '@fwa/evals';
import { standInRegistry } from '../../../agent/tools/test/support/npm-registry.ts';
import type { FixturePackage } from '../../../agent/tools/test/support/npm-registry.ts';
import { agentWorker, send, settled, startHost, stops, toolResults } from './support.ts';
import type { TestHooks } from './web/hooks.ts';

const HOST = 'registry.fixture.example';

function pkg(name: string, version: string, dependencies: { readonly [name: string]: string } = {}): FixturePackage {
  return { name, version, ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}), files: { 'index.js': `module.exports = ${JSON.stringify(`${name}@${version}`)};\n` } };
}

// `a` needs a `c` that the project's own `c` is not: it is nested under `a`.
const registry = standInRegistry(HOST, [pkg('a', '1.0.0', { c: '^1.0.0' }), pkg('c', '1.0.0'), pkg('c', '2.0.0'), pkg('@scope/e', '1.0.0', { c: '2.0.0' })]);

const host = await startHost({
  access: 'relay',
  decisions: { kind: 'Off' },
  agent: 'scripted',
  provider: 'anthropic',
  configure: (config) => {
    config['npm'].url = `https://${HOST}/`;
    for (const rule of config['egress'].rules) if (rule.id === 'npm-registry') rule.host = HOST;
  },
  upstream: registry.fetch,
});
after(() => host.close());
const page = await host.open();

test('7.6 on the browser: npm_install places the tree through the relay, checked and unpacked in the realm, and a second install fetches nothing', { timeout: 180_000 }, async () => {
  const first = await agentWorker(page).evaluate(() => (globalThis as unknown as { fwaTest: TestHooks }).fwaTest.requestCount());
  const project = { name: 'app', version: '1.0.0', dependencies: { a: '^1.0.0', c: '2.0.0', '@scope/e': '1.0.0' } };
  await send(
    page,
    JSON.stringify([
      reply(call('m', 'make_dir', { path: 'app' }), call('w', 'write_file', { path: 'app/package.json', content: JSON.stringify(project) })),
      reply(call('n1', 'npm_install', { directory: 'app' })),
      reply(call('n2', 'npm_install', { directory: 'app' })),
      reply(call('r1', 'read_file', { path: 'app/node_modules/a/node_modules/c/index.js' }), call('r2', 'read_file', { path: 'app/node_modules/@scope/e/index.js' })),
      reply(say('Done.')),
    ]),
  );
  const log = await settled(page, 1, 150_000);
  assert.equal(stops(log).at(-1), 'Completed');
  assert.match((await toolResults(page, first + 2)).at(-1) ?? '', /^Ok: Installed the npm dependencies of \/workspace\/app resolved against the registry \(no lock file; 3 packuments read\): 4 packages in \/workspace\/app\/node_modules .*\n4 placed now, 0 already in place/s);
  assert.match((await toolResults(page, first + 3)).at(-1) ?? '', /as an earlier install resolved them.*: 4 packages in .*\n0 placed now, 4 already in place; 0 bytes fetched\./s);
  const read = await toolResults(page, first + 4);
  assert.match(read.at(-2) ?? '', /c@1\.0\.0/);
  assert.match(read.at(-1) ?? '', /@scope\/e@1\.0\.0/);
  // Every request reached the registry through the relay: three packuments and four tarballs, once each.
  assert.equal(registry.requests.filter((url) => url.endsWith('.tgz')).length, 4);
  assert.equal(registry.requests.length, 7);
});
