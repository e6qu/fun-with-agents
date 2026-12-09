// A deployment of the Cloudflare host, before anything is built: the options a
// deployment is refused for, and the Wrangler configuration each Worker is
// given. That Wrangler accepts what the build writes is the dry run in
// `test-workerd/deploy.test.ts`.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { none } from '@fwa/core';
import { DEFAULT_EXAMPLE, exampleConfig } from '@fwa/evals';
import { checkDeployment, wranglerConfigs, writeDeployment } from '../src/bundle/deploy.ts';
import type { DeploymentOptions } from '../src/bundle/deploy.ts';
import type { WorkerModule } from '../src/bundle/build.ts';
import { cloudflareConfig } from '../test-workerd/support/host.ts';

const root = mkdtempSync(join(tmpdir(), 'fwa-deploy-'));
after(() => rmSync(root, { recursive: true, force: true }));

let outs = 0;
function options(changed: Partial<DeploymentOptions>): DeploymentOptions {
  outs += 1;
  return {
    out: join(root, `out-${outs}`),
    agentName: 'fwa-agent',
    egressName: 'fwa-egress',
    address: { kind: 'WorkersDev' },
    configText: cloudflareConfig(),
    wheels: join(root, 'no-wheels-needed-before-the-build'),
    followQueue: 1000,
    maxRequestBytes: 4_000_000,
    maxConcurrent: 8,
    commit: none,
    ...changed,
  };
}

test('the egress Worker\'s secrets are its own token and the configuration\'s secrets, by the names its bindings read', () => {
  assert.deepEqual(checkDeployment(options({})), ['EGRESS_TOKEN', 'ANTHROPIC_API_KEY']);
});

test('a deployment is refused before anything is built or written: names, address, limits, and a configuration the host would refuse', async () => {
  const refusals: readonly [Partial<DeploymentOptions>, RegExp][] = [
    [{ agentName: 'Fwa-Agent' }, /the agent's Worker's name "Fwa-Agent" is not a Worker name/],
    [{ agentName: '-agent' }, /is not a Worker name/],
    [{ agentName: 'a'.repeat(64) }, /is not a Worker name/],
    [{ egressName: 'egress_worker' }, /the egress Worker's name "egress_worker" is not a Worker name/],
    [{ egressName: 'fwa-agent' }, /the two Workers need names of their own/],
    [{ address: { kind: 'CustomDomain', hostname: 'https://agents.example.com' } }, /"https:\/\/agents.example.com" is not a hostname/],
    [{ address: { kind: 'CustomDomain', hostname: 'localhost' } }, /"localhost" is not a hostname/],
    [{ followQueue: 0 }, /how many frames may wait for one follower/],
    [{ maxRequestBytes: 1.5 }, /the largest call the egress Worker reads/],
    [{ maxConcurrent: 0 }, /how many calls the egress Worker has open at once/],
    // The example as shipped names run_command, which this host has not (7.1).
    [{ configText: exampleConfig(DEFAULT_EXAMPLE) }, /run_command/],
    [{ configText: '{' }, /configuration: \$: expected JSON text/],
  ];
  for (const [changed, problem] of refusals) {
    const refused = options(changed);
    await assert.rejects(writeDeployment(refused), problem, JSON.stringify(changed));
    assert.equal(existsSync(refused.out), false, `nothing was written for ${JSON.stringify(changed)}`);
  }
});

test('a configuration that names a secret EGRESS_TOKEN is refused: that is the egress Worker\'s own token', () => {
  const config = JSON.parse(cloudflareConfig()) as { secrets: { names: { variable: string }[] } };
  const first = config.secrets.names[0];
  assert.ok(first !== undefined);
  first.variable = 'EGRESS_TOKEN';
  assert.throws(() => checkDeployment(options({ configText: JSON.stringify(config) })), /names a secret EGRESS_TOKEN/);
});

test('a deployment is not written over a directory that is there, and what it holds is left as it was', async () => {
  const there = options({});
  mkdirSync(there.out);
  writeFileSync(join(there.out, 'kept.txt'), 'kept');
  await assert.rejects(writeDeployment(there), /EEXIST/);
  assert.deepEqual(readdirSync(there.out), ['kept.txt']);
});

const module = (file: string, kind: WorkerModule['kind']): WorkerModule => ({ name: file, kind, file, bytes: 1, gzipped: 1 });
const BUILT = {
  egress: [module('egress.js', 'esModule')],
  agent: [module('agent.js', 'esModule'), module('workspace.js', 'esModule'), module('self.json', 'text'), module('quickjs.wasm', 'wasm'), module('lib-0.wasm', 'wasm'), module('pyodide-lock.json', 'data')],
};

test('each Worker is uploaded as built: its first module is the main one, and every module is named by the rule of its type', () => {
  const configs = wranglerConfigs(options({}), BUILT, ['EGRESS_TOKEN', 'ANTHROPIC_API_KEY'], '2026-11-29');
  for (const config of [configs.egress, configs.agent]) {
    assert.equal(config['no_bundle'], true);
    assert.equal(config['base_dir'], 'worker');
    assert.equal(config['find_additional_modules'], true);
    assert.equal(config['compatibility_date'], '2026-11-29');
    assert.deepEqual(config['compatibility_flags'], ['no_nodejs_compat']);
    assert.deepEqual(config['observability'], { enabled: true });
  }
  assert.equal(configs.egress['main'], 'worker/egress.js');
  assert.deepEqual(configs.egress['rules'], [{ type: 'ESModule', globs: ['egress.js'], fallthrough: false }]);
  assert.equal(configs.agent['main'], 'worker/agent.js');
  assert.deepEqual(configs.agent['rules'], [
    { type: 'ESModule', globs: ['agent.js', 'workspace.js'], fallthrough: false },
    { type: 'Text', globs: ['self.json'], fallthrough: false },
    { type: 'CompiledWasm', globs: ['quickjs.wasm', 'lib-0.wasm'], fallthrough: false },
    { type: 'Data', globs: ['pyodide-lock.json'], fallthrough: false },
  ]);
  assert.throws(() => wranglerConfigs(options({}), { ...BUILT, egress: [module('lock.json', 'data')] }, [], '2026-11-29'), /no main module/);
  assert.throws(() => wranglerConfigs(options({}), { ...BUILT, egress: [{ ...module('egress.js', 'esModule'), name: 'other.js' }] }, [], '2026-11-29'), /Wrangler names a module by its file/);
});

test('the egress Worker has no address of its own, and holds the configuration\'s secrets; the agent\'s Worker has the session object, the loader, the egress binding, the assets and the client\'s address', () => {
  const opts = options({});
  const configs = wranglerConfigs(opts, BUILT, ['EGRESS_TOKEN', 'ANTHROPIC_API_KEY'], '2026-11-29');
  const egress = configs.egress;
  assert.equal(egress['name'], 'fwa-egress');
  assert.equal(egress['workers_dev'], false);
  assert.equal(egress['preview_urls'], false);
  assert.equal(egress['routes'], undefined);
  assert.deepEqual(egress['vars'], { CONFIG: opts.configText, MAX_REQUEST_BYTES: '4000000', MAX_CONCURRENT: '8' });
  assert.deepEqual(egress['secrets'], { required: ['EGRESS_TOKEN', 'ANTHROPIC_API_KEY'] });
  for (const binding of ['durable_objects', 'services', 'worker_loaders', 'assets']) assert.equal(egress[binding], undefined, binding);

  const agent = configs.agent;
  assert.equal(agent['name'], 'fwa-agent');
  assert.equal(agent['workers_dev'], true);
  assert.equal(agent['preview_urls'], false);
  assert.deepEqual(agent['durable_objects'], { bindings: [{ name: 'AGENT', class_name: 'Agent' }] });
  assert.deepEqual(agent['migrations'], [{ tag: 'v1', new_sqlite_classes: ['Agent'] }]);
  assert.deepEqual(agent['worker_loaders'], [{ binding: 'LOADER' }]);
  assert.deepEqual(agent['services'], [{ binding: 'EGRESS', service: 'fwa-egress' }]);
  assert.deepEqual(agent['assets'], { directory: 'assets', binding: 'ASSETS', run_worker_first: ['/sessions/*'] });
  assert.deepEqual(agent['vars'], { CONFIG: opts.configText });
  assert.deepEqual(agent['secrets'], { required: ['CLIENT_TOKEN', 'EGRESS_TOKEN'] }, 'the agent\'s Worker holds no upstream secret');

  const custom = wranglerConfigs(options({ address: { kind: 'CustomDomain', hostname: 'agents.example.com' } }), BUILT, ['EGRESS_TOKEN'], '2026-11-29').agent;
  assert.equal(custom['workers_dev'], false);
  assert.deepEqual(custom['routes'], [{ pattern: 'agents.example.com', custom_domain: true }]);
});
