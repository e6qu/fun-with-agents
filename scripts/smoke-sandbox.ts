// A paid provider is unnecessary. Run this with scripts/with-temp.ts.
import assert from 'node:assert/strict';
import process from 'node:process';
import { path } from '../packages/agent/core/test/support.ts';
import { textPayload } from '../packages/agent/core/src/index.ts';
import { DEFAULT_EXAMPLE, exampleConfig, scriptedProvider } from '../packages/evals/evals/src/index.ts';
import { open, tempDirectory, mainState } from '../packages/evals/evals/test/support.ts';

const directory = tempDirectory('worker-smoke');
const url = process.env['FWA_SANDBOX_URL'];
if (!url) throw new Error('set FWA_SANDBOX_URL to test a remote worker');
const connect = () => open(directory, exampleConfig(DEFAULT_EXAMPLE), scriptedProvider('anthropic', []).provider, undefined, {
  FWA_SANDBOX_URL: url,
  FWA_SANDBOX_TOKEN: process.env['FWA_SANDBOX_TOKEN'] ?? '',
});
const target = path('/workspace/worker-smoke');
const first = await connect();
const layer = mainState(first).layer;
try {
  const write = await first.workspace.fs({ kind: 'Write', layer, path: target, content: textPayload('persistent'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
  assert.equal(write.kind, 'Written');
} finally {
  await first.workspace.terminate();
}
const next = await connect();
try {
  const read = await next.workspace.fs({ kind: 'Read', layer, path: target, range: { kind: 'Whole' } });
  assert.equal(read.kind, 'ReadDone');
  assert.equal(Buffer.from(read.content.bytes).toString(), 'persistent');
  console.log('Worker restored the committed file on a fresh connection.');
} finally {
  await next.workspace.terminate();
}
