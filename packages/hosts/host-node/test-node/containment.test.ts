// Containment on Node (section 11, S6, design 13: "on every host"). Run by
// Node only, which is why it is not in `test/`: both runtimes' runners take
// every file there.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { nodeHost } from '../src/index.ts';
import { repoRoot, tempDirectory, workspaceOptions } from '../test/support.ts';

const host = nodeHost();

test('section 11: a process started the way the realm is cannot reach the network, other files, or start processes', () => {
  const directory = tempDirectory('contained');
  const probe = join(directory, 'probe.mjs');
  writeFileSync(
    probe,
    `const tries = {
  fetch: () => fetch('https://example.com'),
  socket: async () => { const net = await import('node:net'); await new Promise((ok, no) => { const s = net.connect(443, '93.184.216.34'); s.on('connect', ok); s.on('error', no); }); },
  dns: async () => (await import('node:dns/promises')).lookup('example.com'),
  child: async () => (await import('node:child_process')).execSync('echo hi'),
  worker: async () => new (await import('node:worker_threads')).Worker('1', { eval: true }),
  readOutside: async () => (await import('node:fs')).readFileSync('/etc/hostname'),
  writeOutside: async () => (await import('node:fs')).writeFileSync('/tmp/fwa-escape', 'x'),
  environment: async () => { if (Object.keys(process.env).length > 0) return; throw new Error('empty'); },
};
const out = {};
for (const [name, run] of Object.entries(tries)) { try { await run(); out[name] = 'ALLOWED'; } catch { out[name] = 'denied'; } }
console.log(JSON.stringify(out));`,
  );
  const options = workspaceOptions(directory, '');
  const result = spawnSync(host.binary, [...host.confinement(options.realm), probe], { env: host.environment(options.realm), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    fetch: 'denied',
    socket: 'denied',
    dns: 'denied',
    child: 'denied',
    worker: 'denied',
    readOutside: 'denied',
    writeOutside: 'denied',
    environment: 'denied',
  });
});

test('M7, section 11, D19: the realm reads the code it runs and its binaries, not the rest of the repository', () => {
  // Python leaves Pyodide (D10), so whatever the realm process may read, a program may read.
  // The graders and held-out tasks, the repository's history and its other files are not the realm's.
  const directory = tempDirectory('contained-read');
  const probe = join(directory, 'probe.mjs');
  const files = {
    grader: join(repoRoot, 'packages/evals/evals/protected/graders/js-roman.json'),
    heldOut: join(repoRoot, 'packages/evals/evals/protected/held-out'),
    readme: join(repoRoot, 'README.md'),
    design: join(repoRoot, 'docs/DESIGN.md'),
    examples: join(repoRoot, 'examples'),
    git: join(repoRoot, '.git'),
    ownCode: join(repoRoot, 'packages/sandbox/workspace-host/src/index.ts'),
  };
  writeFileSync(
    probe,
    `import { readFileSync, readdirSync, statSync } from 'node:fs';
const files = ${JSON.stringify(files)};
const out = {};
for (const [name, path] of Object.entries(files)) {
  try { statSync(path).isDirectory() ? readdirSync(path) : readFileSync(path); out[name] = 'ALLOWED'; } catch (e) { out[name] = e.code === 'ERR_ACCESS_DENIED' ? 'denied' : e.code; }
}
console.log(JSON.stringify(out));`,
  );
  const options = workspaceOptions(directory, '');
  const result = spawnSync(host.binary, [...host.confinement(options.realm), probe], { env: host.environment(options.realm), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { grader: 'denied', heldOut: 'denied', readme: 'denied', design: 'denied', examples: 'denied', git: 'denied', ownCode: 'ALLOWED' });
});

test('S6: a variable in the confined realm still prevents startup', () => {
  const { realm } = workspaceOptions(tempDirectory('unexpected-env'), '');
  const result = spawnSync(host.binary, [...host.confinement(realm), host.realmModule, JSON.stringify(realm)], {
    env: { ...host.environment(realm), FWA_UNEXPECTED: 'sentinel' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /"kind":"Fault","detail":"containment: the environment is not empty/);
  assert.doesNotMatch(result.stdout + result.stderr, /sentinel/);
});

test('the realm refuses to start when it is not contained (S6)', async () => {
  const other = tempDirectory('uncontained');
  const options = workspaceOptions(other, '');
  // Started without the permission model: the realm must notice and refuse.
  const result = spawnSync(host.binary, ['--no-warnings', host.realmModule, JSON.stringify(options.realm)], { env: {}, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /"kind":"Fault","detail":"containment: the permission model is not enabled"/);
});
