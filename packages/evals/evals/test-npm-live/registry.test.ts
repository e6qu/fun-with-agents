// npm_install against the real npm registry (design 7.6). Opt-in, run by
// `pnpm run test:npm-live`: it needs the network, and fails, not skips,
// without it.
//
// The configuration is the shipped example's: registry.npmjs.org, reached
// only under its egress rule. The project pins versions whose dependencies
// have not had a new release in years, so the tree is fixed: semver 7.6.0
// needs lru-cache ^6, which needs yallist ^4; chalk 5.3.0 needs nothing; and a
// scoped package is in it, whose packument path keeps its slash.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { log, open, readFile, settled, toolResults } from '../test/support.ts';

const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };
// Distinct: the egress proxy redacts a secret's value wherever it appears in a response, and a short one is found in packuments.
const MODEL_KEY = 'sk-ant-test-npm-live-5d2a9c81f04e';

before(async () => {
  try {
    const answer = await fetch('https://registry.npmjs.org/yallist', { headers: { accept: 'application/vnd.npm.install-v1+json' } });
    await answer.body?.cancel();
    if (answer.status !== 200) throw new Error(`registry.npmjs.org answered ${String(answer.status)}`);
  } catch (cause) {
    throw new Error(
      `test:npm-live needs https://registry.npmjs.org and could not reach it (${cause instanceof Error ? cause.message : String(cause)}). This test does not skip: run it where the registry can be reached. Behind a proxy, Node's fetch uses HTTPS_PROXY only with --use-env-proxy, which the script passes`,
    );
  }
});

test('7.6 live: npm_install resolves and places a pinned project from registry.npmjs.org, through the egress proxy', { timeout: 180_000 }, async () => {
  const project = { name: 'live', version: '1.0.0', dependencies: { semver: '7.6.0', chalk: '5.3.0' }, devDependencies: { '@types/semver': '7.5.8' } };
  const scripted = scriptedProvider('anthropic', [
    reply(call('m', 'make_dir', { path: 'app' }), call('w', 'write_file', { path: 'app/package.json', content: JSON.stringify(project) })),
    reply(call('n', 'npm_install', { directory: 'app' })),
    reply(say('Done.')),
  ]);
  const opened = await open(mkdtempSync(join(tmpdir(), 'fwa-npm-live-')), exampleConfig(DEFAULT_EXAMPLE), scripted.provider, globalThis.fetch, { ANTHROPIC_API_KEY: MODEL_KEY });
  try {
    opened.session.send('Install.', 'Next');
    assert.deepEqual((await settled(opened, 150_000)).phase, COMPLETED);
    const result = toolResults(scripted.requests[2]?.items ?? []).at(-1) ?? '';
    assert.match(result, /^Ok: Installed the npm dependencies of \/workspace\/app resolved against the registry \(no lock file; 5 packuments read\): 5 packages in \/workspace\/app\/node_modules/);
    const versions: { [location: string]: string } = {};
    for (const location of ['semver', 'lru-cache', 'yallist', 'chalk', '@types/semver']) {
      versions[location] = (JSON.parse(await readFile(opened, `/workspace/app/node_modules/${location}/package.json`)) as { version: string }).version;
    }
    assert.deepEqual(versions, { semver: '7.6.0', 'lru-cache': '6.0.0', yallist: '4.0.0', chalk: '5.3.0', '@types/semver': '7.5.8' });
    const egress = log(opened).filter((event) => event.kind === 'egress_request');
    assert.equal(egress.length, 10, 'five packuments and five tarballs, each asked for once');
  } finally {
    await opened.workspace.terminate();
  }
});
