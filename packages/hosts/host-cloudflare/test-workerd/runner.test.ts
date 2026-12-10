// The event store's conformance suite and the actor runner's (the actor
// contract, DESIGN 8.4), in local workerd, on a Durable Object's SQL storage:
// the store the Cloudflare host keeps an agent's log in. And the Egress port's,
// as the agent object reaches the egress Worker. The same suites run
// on Node and Deno in `evals/test/conformance.test.ts`, and in the browser in
// `host-browser/test-browser/conformance.test.ts`.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { egressConformanceCases } from '@fwa/runtime/conformance';
import { bundleWorker } from '../src/bundle/bundle.ts';
import { compatibilityDate, scratchDirectory, serve } from '../src/bundle/workerd.ts';
import type { Running } from '../src/bundle/workerd.ts';

const scratch = scratchDirectory('runner');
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
  durableObjectNamespaces = [ (className = "Cases", uniqueKey = "fwa-test-runner", enableSql = true) ],
  durableObjectStorage = (localDisk = "objects"),
  bindings = [ (name = "CASES", durableObjectNamespace = "Cases") ],
);
`;

before(async () => {
  mkdirSync(join(scratch.path, 'objects'));
  const entry = fileURLToPath(new URL('./workers/runner-worker.ts', import.meta.url));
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

async function failures(suite: string): Promise<{ readonly count: number; readonly failed: readonly string[] }> {
  const names = await get(`/cases?suite=${suite}`);
  assert.ok(Array.isArray(names) && names.length > 0);
  const failed: string[] = [];
  for (let index = 0; index < names.length; index++) {
    const result = (await get(`/case?suite=${suite}&object=${suite}-${index}&index=${index}`)) as { name: string; passed: boolean; error?: string };
    if (!result.passed) failed.push(`${result.name}: ${result.error ?? ''}`);
  }
  return { count: names.length, failed };
}

test('13, S1: the event store suite passes on SQL storage inside Durable Objects', { timeout: 120_000 }, async () => {
  assert.deepEqual((await failures('store')).failed, []);
});

test('8.4: the actor runner keeps the actor contract on SQL storage inside Durable Objects, killed before and after commits and mid-pump', { timeout: 300_000 }, async () => {
  const run = await failures('runner');
  assert.equal(run.count, 5);
  assert.deepEqual(run.failed, []);
});

test('11, 24: the Egress port suite passes for the agent object\'s relay client and the egress Worker\'s handler, inside a Durable Object', { timeout: 120_000 }, async () => {
  const run = await failures('egress');
  assert.equal(run.count, egressConformanceCases(() => assert.fail('counting the cases makes no proxy')).length);
  assert.deepEqual(run.failed, []);
});
