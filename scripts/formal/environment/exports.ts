// Compare the native exporter's decision with Lean. Observe the actual
// destination separately so a refusal after a partial write also fails.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { textPayload } from '../../../packages/agent/core/src/index.ts';
import { path } from '../../../packages/agent/core/test/support.ts';
import { DEFAULT_EXAMPLE, exampleConfig, scriptedProvider } from '../../../packages/evals/evals/src/index.ts';
import { mainState, open } from '../../../packages/evals/evals/test/support.ts';
import { exportGuard, exportTo, readListed, scanDirectory } from '../../../packages/hosts/host-node/src/index.ts';

// 0 absent, 1/2 original bytes, 3/4 replacement bytes, 5 unrelated bytes.
// Even nonzero versions are executable.
const contents = ['', 'original', 'original', 'replacement', 'replacement', 'unrelated'];

function place(file: string, version: number) {
  if (version === 0) return;
  writeFileSync(file, contents[version]!);
  chmodSync(file, version % 2 === 0 ? 0o700 : 0o600);
}

function version(file: string) {
  if (!existsSync(file)) return 0;
  const text = readFileSync(file, 'utf8');
  const executable = Boolean(lstatSync(file).mode & 0o100);
  const observed = contents.findIndex((bytes, index) => index > 0 && text === bytes && executable === (index % 2 === 0));
  assert.ok(observed > 0);
  return observed;
}

export async function observeExports(work: string) {
  const opened = await open(join(work, 'export-session'), exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' }), scriptedProvider('anthropic', []).provider);
  try {
    const source = join(work, 'original');
    mkdirSync(source);
    place(join(source, 'a'), 1);
    place(join(source, 'b'), 2);
    const guard = exportGuard(opened.config.project.protectedPaths);
    const limits = opened.config.project.import;
    const scan = scanDirectory(source, limits, guard.hidden);
    assert.ok(scan.ok);
    const project = opened.session.project;
    const imported = await project.importFiles({ ...scan.value, source, read: async (name, executable) => readListed(source, name, executable) });
    assert.ok(imported.ok);
    for (const name of ['a', 'b']) {
      const reply = await opened.workspace.fs({ kind: 'Write', layer: mainState(opened).layer, path: path('/workspace/' + name),
        mode: name === 'a' ? 'ImportExecutable' : 'ImportRegular', guard: { kind: 'Unguarded' }, protected: [], content: textPayload('replacement') });
      assert.equal(reply.kind, 'Written');
    }
    const observed = [];
    for (const x of contents.keys()) for (const y of contents.keys()) {
      const root = join(work, `destination-${x}-${y}`);
      mkdirSync(root);
      const a = join(root, 'a');
      const b = join(root, 'b');
      place(a, x);
      place(b, y);
      const result = await exportTo(project, root, limits, guard);
      assert.deepEqual([version(a), version(b)], result.ok ? [4, 3] : [x, y]);
      assert.ok(readdirSync(root).every(file => file === 'a' || file === 'b'));
      observed.push({ rows: `1:${x}:4,2:${y}:3`, accepted: result.ok });
    }
    // Exercise absence on both sides. One deletion and one creation
    // can each be pending or already complete after an interrupted export.
    const layer = mainState(opened).layer;
    const fs = opened.workspace.fs.bind(opened.workspace);
    assert.equal((await fs({ kind: 'Write', layer, path: path('/workspace/a'), mode: 'ImportRegular',
      protected: [], guard: { kind: 'Unguarded' }, content: textPayload('original') })).kind, 'Written');
    assert.equal((await fs({ kind: 'Remove', layer, path: path('/workspace/b'), recursive: false, protected: [] })).kind, 'Removed');
    assert.equal((await fs({ kind: 'Write', layer, path: path('/workspace/c'), mode: 'ImportExecutable',
      protected: [], guard: { kind: 'Unguarded' }, content: textPayload('replacement') })).kind, 'Written');
    for (const x of contents.keys()) for (const y of contents.keys()) {
      const root = join(work, `membership-${x}-${y}`);
      mkdirSync(root);
      const a = join(root, 'a');
      const b = join(root, 'b');
      const c = join(root, 'c');
      place(a, 1);
      place(b, x);
      place(c, y);
      const result = await exportTo(project, root, limits, guard);
      assert.deepEqual([version(a), version(b), version(c)], result.ok ? [1, 0, 4] : [1, x, y]);
      assert.ok(readdirSync(root).every(file => file === 'a' || file === 'b' || file === 'c'));
      observed.push({ rows: `2:${x}:0,0:${y}:4`, accepted: result.ok });
    }
    return observed;
  } finally { await opened.workspace.terminate(); }
}
