// Compare the native exporter's decision with Lean. Observe the actual
// destination separately so a refusal after a partial write also fails.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { textPayload } from '../../../packages/agent/core/src/index.ts';
import { path } from '../../../packages/agent/core/test/support.ts';
import { DEFAULT_EXAMPLE, exampleConfig, scriptedProvider } from '../../../packages/evals/evals/src/index.ts';
import { mainState, open } from '../../../packages/evals/evals/test/support.ts';
import { exportGuard, exportPatch, exportTo, importSource, scanDirectory } from '../../../packages/hosts/host-node/src/index.ts';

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

// Assign IDs from filesystem observations, independently of the exporter.
// The matrix contains only small regular files. Keep the old inode alive
// during substitution so even a copy with identical bytes has a distinct ID.
function snapshot(file: string) {
  if (!existsSync(file)) return '';
  const s = lstatSync(file);
  assert.ok(s.isFile());
  return JSON.stringify([s.dev, s.ino, s.mode, s.nlink, readFileSync(file, 'hex')]);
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
    const imported = await project.importFiles(importSource(scan.value));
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
    const publication = [];
    const each = project.exportFiles.bind(project);
    for (const initial of [0, 1]) for (const destination of ['keep', 'edit', 'copy']) {
      for (const scratch of ['keep', 'edit', 'copy', 'link']) {
        const root = join(work, `patch-${initial}-${destination}-${scratch}`);
        mkdirSync(root);
        const output = join(root, 'out');
        place(output, initial);
        const before = snapshot(output);
        let stage = '';
        let expected = '';
        let current = '';
        let actual = '';
        let pass = 0;
        project.exportFiles = async (...args) => {
          const result = await each(...args);
          if (++pass !== 2) return result;
          const name = readdirSync(root).find(f => f.startsWith('.fwa-export-'));
          assert.ok(name);
          stage = join(root, name);
          expected = snapshot(stage);
          assert.ok(readFileSync(stage).length > 0);
          if (destination === 'edit') writeFileSync(output, 'local');
          if (destination === 'copy') {
            if (initial) renameSync(output, join(root, 'old'));
            place(output, 1);
          }
          if (scratch === 'edit') writeFileSync(stage, 'local');
          if (scratch === 'copy') {
            const bytes = readFileSync(stage);
            renameSync(stage, join(root, 'held'));
            writeFileSync(stage, bytes, { mode: 0o600 });
          }
          if (scratch === 'link') linkSync(stage, join(root, 'alias'));
          current = snapshot(output);
          actual = snapshot(stage);
          return result;
        };
        const result = await exportPatch(project, output, guard);
        assert.equal(pass, 2);
        assert.equal(snapshot(output), result.ok ? expected : current);
        assert.equal(snapshot(stage), actual === expected ? '' : actual);
        const versions = ['', before, expected, current, actual];
        const id = (v: string) => versions.indexOf(v);
        const rows = `${id(before)}:${id(current)}:${id(before)},${id(expected)}:${id(actual)}:${id(expected)}`;
        publication.push({ rows, accepted: result.ok });
      }
    }
    project.exportFiles = each;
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
    return { observed, publication };
  } finally { await opened.workspace.terminate(); }
}
