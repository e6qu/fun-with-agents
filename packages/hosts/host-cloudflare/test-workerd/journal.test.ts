// The Cloudflare block store and S4 (design 6, V1), in local workerd.
//
// The owner decided (2026-12-01) that S4 holds as written on every host: a
// kill loses nothing committed and keeps nothing uncommitted. A Durable
// Object makes its writes durable whenever it waits, so the store keeps a
// journal and a restart undoes what was not committed. These tests run the
// workspace conformance suite on that store inside Durable Objects, then kill
// an object in the middle of a program at every step of it and check that what
// a new instance finds is exactly what the last commit left. The same program
// on a store without the journal is killed as well, to show that the kills
// reach writes that were never committed.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundleWorker } from '../src/bundle/bundle.ts';
import { compatibilityDate, scratchDirectory, serve } from '../src/bundle/workerd.ts';
import type { Running } from '../src/bundle/workerd.ts';

const scratch = scratchDirectory('journal');
let runtime: Running;

const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "objects", disk = (path = "objects", writable = true)),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:0", http = (), service = "main") ],
);
const worker :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "worker.js") ],
  compatibilityDate = "${compatibilityDate()}",
  compatibilityFlags = ["no_nodejs_compat"],
  durableObjectNamespaces = [ (className = "Journal", uniqueKey = "fwa-test-journal", enableSql = true) ],
  durableObjectStorage = (localDisk = "objects"),
  bindings = [ (name = "JOURNAL", durableObjectNamespace = "Journal") ],
);
`;

before(async () => {
  mkdirSync(join(scratch.path, 'objects'));
  const entry = fileURLToPath(new URL('./workers/journal-worker.ts', import.meta.url));
  writeFileSync(join(scratch.path, 'worker.js'), await bundleWorker({ entry, external: [], plugins: [], minify: false }));
  runtime = await serve(scratch.path, config, ['http']);
});

after(async () => {
  await runtime.kill();
  scratch.remove();
});

async function get(path: string): Promise<unknown> {
  const response = await fetch(`${runtime.origins['http']}${path}`);
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}\n${runtime.errors().slice(-2000)}`);
  return response.json();
}

/** A request that ends with the object it reached: the answer is an error, which is expected. */
async function killed(path: string): Promise<void> {
  const response = await fetch(`${runtime.origins['http']}${path}`);
  await response.text();
  assert.notEqual(response.status, 200, `${path} should have been ended by the abort`);
}

test('V1, 6: the workspace conformance suite passes on the journaled store inside Durable Objects, every call synchronous', { timeout: 120_000 }, async () => {
  const names = await get('/cases');
  assert.ok(Array.isArray(names) && names.length > 30);
  const failed: string[] = [];
  for (let index = 0; index < names.length; index++) {
    const result = (await get(`/case?object=case-${index}&index=${index}`)) as { name: string; passed: boolean; error?: string };
    if (!result.passed) failed.push(`${result.name}: ${result.error ?? ''}`);
  }
  assert.deepEqual(failed, []);
});

const SEED = 20261201;
const LENGTH = 40;

test('S4 on Cloudflare: an object killed at any step of a program keeps exactly what was committed and nothing after it', { timeout: 180_000 }, async () => {
  const reference = (await get(`/program?object=reference&seed=${SEED}&length=${LENGTH}`)) as { digests: string[] };
  // Commits every fifth step; the digests are the state after each, and the first is the state before any.
  assert.equal(reference.digests.length, 1 + LENGTH / 5);
  assert.equal(new Set(reference.digests).size, reference.digests.length, 'every commit changed something, so a wrong state cannot pass for a right one');
  let undoneSomewhere = 0;
  for (let step = 0; step < LENGTH; step++) {
    await killed(`/program?object=killed-${step}&seed=${SEED}&length=${LENGTH}&abortAt=${step}`);
    const state = (await get(`/state?object=killed-${step}`)) as { digest: string; undone: number };
    // Step `step` was done, and every commit at or before it: steps 4, 9, 14 and so on.
    const commits = Math.floor((step + 1) / 5);
    assert.equal(state.digest, reference.digests[commits], `killed after step ${step}: the state is that of commit ${commits}`);
    undoneSomewhere += state.undone;
    // Opening again finds the same: reading wrote nothing that matters (it may cache a file's hash, uncommitted).
    assert.equal(((await get(`/state?object=killed-${step}`)) as { digest: string }).digest, state.digest);
  }
  assert.ok(undoneSomewhere > 0, 'some kill came after durable writes that were never committed, and the journal undid them');
});

test('S4 on Cloudflare: without the journal the same kills keep writes that were never committed', { timeout: 180_000 }, async () => {
  const reference = (await get(`/program?object=plain-reference&store=plain&seed=${SEED}&length=${LENGTH}`)) as { digests: string[] };
  let kept = 0;
  for (const step of [2, 7, 12, 17, 22, 27, 32, 37]) {
    await killed(`/program?object=plain-killed-${step}&store=plain&seed=${SEED}&length=${LENGTH}&abortAt=${step}`);
    const state = (await get(`/state?object=plain-killed-${step}&store=plain`)) as { digest: string };
    if (state.digest !== reference.digests[Math.floor((step + 1) / 5)]) kept += 1;
  }
  assert.ok(kept > 0, 'the kills land after uncommitted writes became durable, which is what the journal is for');
});

test('S4 on Cloudflare: killing the whole runtime in the middle of programs keeps exactly the committed state', { timeout: 180_000 }, async () => {
  const reference = (await get(`/program?object=sigkill-reference&seed=${SEED + 1}&length=${LENGTH}`)) as { digests: string[] };
  for (let round = 0; round < 3; round++) {
    // The programs run unprompted; the runtime is killed under them after a different time each round.
    const objects = [0, 1, 2, 3].map((index) => `sigkill-${round}-${index}`);
    for (const object of objects) void fetch(`${runtime.origins['http']}/program?object=${object}&seed=${SEED + 1}&length=${LENGTH}`).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150 + round * 120));
    await runtime.kill();
    runtime = await serve(scratch.path, config, ['http']);
    for (const object of objects) {
      const state = (await get(`/state?object=${object}`)) as { digest: string };
      assert.ok(reference.digests.includes(state.digest), `${object}: the state after the kill is the state of some commit`);
    }
  }
});
