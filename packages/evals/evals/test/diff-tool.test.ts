// The `diff` tool (30.3) on a real session with a scripted model: what the
// calling agent changed in its own layer, against where its layer started
// (the import, the empty workspace, or its parent's layer at the fork), a turn
// or a snapshot it took; narrowed by paths, bounded by the `diff` settings,
// binary files named and hidden files never shown. A patch it gives, reversed,
// is one `apply_patch` takes back.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspacePath, octetPayload, textPayload } from '@fwa/core';
import { exportGuard, readListed, scanDirectory } from '@fwa/host-node';
import { describeConfigError, parseConfig } from '@fwa/runtime';
import { hostToolRegistry } from '@fwa/host-node/assemble';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, respondingProvider, say, scriptedProvider, scriptedProviderByAgent } from '../src/index.ts';
import { log, mainState, open, readFile, settled, tempDirectory, toolResults } from './support.ts';
import type { Opened } from './support.ts';

const config = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' });
const snapshotting = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory', turnSnapshots: { kind: 'EachTurn' } });

function hidden(): readonly string[] {
  const parsed = parseConfig(config, hostToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  return exportGuard(parsed.value.project.protectedPaths).hidden;
}

/** Imports a directory of these files into the session, as `fwa import` does. */
async function importFiles(opened: Opened, files: { readonly [path: string]: string }): Promise<void> {
  const root = tempDirectory('diff-source');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const scan = scanDirectory(root, { maxFiles: 100, maxFileBytes: 1_000_000, maxTotalBytes: 10_000_000 }, hidden());
  if (!scan.ok) throw new Error(scan.error);
  const { value } = scan;
  const imported = await opened.session.project.importFiles({ source: value.root, entries: value.entries, digest: value.digest, bytes: value.bytes, read: async (path) => readListed(value.root, path) });
  if (!imported.ok) throw new Error(imported.error);
}

/** The text of a tool result without its "Ok: " or "Error: ". */
function body(result: string | undefined): string {
  assert.ok(result !== undefined, 'no such tool result');
  return result.replace(/^(Ok|Error): /, '');
}

/** A unified diff turned round: what it adds it removes, and the other way. */
function reversed(patch: string): string {
  const side = (path: string): string => (path === '/dev/null' ? path : path.startsWith('a/') ? `b/${path.slice(2)}` : `a/${path.slice(2)}`);
  const lines = patch.split('\n');
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const next = lines[index + 1];
    if (line.startsWith('--- ') && next !== undefined && next.startsWith('+++ ')) {
      out.push(`--- ${side(next.slice(4))}`, `+++ ${side(line.slice(4))}`);
      index++;
    } else if (line.startsWith('@@ ')) {
      const match = /^@@ -(\S+) \+(\S+) @@$/.exec(line);
      assert.ok(match !== null, `not a hunk header: ${line}`);
      out.push(`@@ -${match[2]} +${match[1]} @@`);
    } else if (line.startsWith('+')) out.push(`-${line.slice(1)}`);
    else if (line.startsWith('-')) out.push(`+${line.slice(1)}`);
    else out.push(line);
  }
  return out.join('\n');
}

test('30.3: diff against Base after an import is a patch of the agent\'s changes; reversed, apply_patch takes them back', async () => {
  const scripted = respondingProvider('anthropic', [
    () => reply(call('r1', 'read_file', { path: 'a.txt' }), call('r2', 'read_file', { path: 'gone.txt' })),
    () =>
      reply(
        call('e1', 'edit_file', { path: 'a.txt', old_text: '2', new_text: 'two' }),
        call('e0', 'make_dir', { path: 'src' }),
        call('e2', 'write_file', { path: 'src/new.txt', content: 'alpha\nbeta\n' }),
        call('e3', 'remove', { path: 'gone.txt' }),
      ),
    () => reply(call('d1', 'diff', { against: { kind: 'Base' }, format: 'Patch' }), call('d2', 'diff', { against: { kind: 'Base' }, format: 'Stat' })),
    (request) => reply(call('p1', 'apply_patch', { patch: reversed(body(toolResults(request.items)[6])) })),
    () => reply(call('d3', 'diff', { against: { kind: 'Base' }, format: 'Patch' })),
    () => reply(say('Back where it started.')),
  ]);
  const opened = await open(tempDirectory('diff-reverse'), config, scripted.provider);
  try {
    await importFiles(opened, { 'a.txt': '1\n2\n3\n', 'gone.txt': 'bye\n', 'kept.txt': 'same\n' });
    opened.session.send('Change the files, review the change, then undo it.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[5]!.items);
    const patch = body(results[6]);
    assert.match(patch, /^# Changed since the import of .*: 3 file\(s\), \+3 -2 lines\.\n/);
    for (const part of ['--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\n', '--- /dev/null\n+++ b/src/new.txt\n@@ -0,0 +1,2 @@\n+alpha\n+beta\n', '--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n']) {
      assert.ok(patch.includes(part), `${JSON.stringify(part)} in ${patch}`);
    }
    assert.ok(!patch.includes('kept.txt'), 'a file not changed is not shown');
    assert.equal(
      body(results[7]),
      '# Changed since the import of ' + /the import of (.*): 3 file/.exec(patch)![1] + ': 3 file(s), +3 -2 lines.\n a.txt | 2 +-\n gone.txt | 1 -\n src/new.txt | 2 ++\n 3 files changed, 3 insertions(+), 2 deletions(-)\n',
    );
    assert.match(toolResults(scripted.requests[4]!.items)[8]!, /^Ok: patch applied:/);
    assert.equal(await readFile(opened, '/workspace/a.txt'), '1\n2\n3\n');
    assert.equal(await readFile(opened, '/workspace/gone.txt'), 'bye\n');
    await assert.rejects(readFile(opened, '/workspace/src/new.txt'), /NotFound/);
    assert.match(toolResults(scripted.requests[5]!.items)[9]!, /^Ok: # No changes since the import of /);
    // It wrote nothing: no layer was sealed or opened for it.
    assert.ok(!log(opened).some((event) => event.kind === 'layer_changed'));
  } finally {
    await opened.workspace.terminate();
  }
});

test('30.3: with nothing imported, Base is the empty workspace; paths narrow the files, a binary file is named and a hidden one, in any letter case, is counted, never shown', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('m1', 'make_dir', { path: 'src' }), call('m2', 'make_dir', { path: 'docs' })),
    reply(
      call('w1', 'write_file', { path: 'src/one.txt', content: 'one\n' }),
      call('w2', 'write_file', { path: 'docs/two.md', content: 'two\n' }),
      call('w3', 'write_file', { path: '.env', content: 'TOKEN=not-a-real-one\n' }),
      call('w4', 'run_python', { code: 'open("blob.bin", "wb").write(bytes([0, 1, 2, 255, 0]))' }),
      // The Hidden entry is `.env`: on a case-insensitive file system this is that file.
      call('w5', 'write_file', { path: '.ENV', content: 'TOKEN=not-a-real-one-either\n' }),
    ),
    reply(
      call('d1', 'diff', { against: { kind: 'Base' }, format: 'Patch' }),
      call('d2', 'diff', { against: { kind: 'Base' }, format: 'Stat' }),
      call('d3', 'diff', { against: { kind: 'Base' }, format: 'Stat', paths: ['src/**'] }),
      call('d4', 'diff', { against: { kind: 'Base' }, format: 'Stat', paths: ['/workspace/docs/*.md'] }),
      call('d5', 'diff', { against: { kind: 'Base' }, format: 'Stat', paths: ['/etc/*'] }),
      call('d6', 'diff', { against: { kind: 'Base' }, format: 'Stat', paths: ['**/.env'] }),
    ),
    reply(say('Reviewed.')),
  ]);
  const opened = await open(tempDirectory('diff-empty-base'), config, scripted.provider);
  try {
    opened.session.send('Write the files and review them.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[3]!.items).slice(2);
    const patch = body(results[5]);
    assert.match(patch, /^# Changed since the empty workspace \(nothing was imported\): 3 file\(s\), \+2 -0 lines\.\n/);
    assert.ok(patch.includes('# Binary, not shown:\n#   blob.bin (added)\n'), patch);
    assert.ok(patch.includes('# 2 hidden by project.protectedPaths, not shown.\n'), patch);
    assert.ok(patch.includes('+++ b/src/one.txt') && patch.includes('+++ b/docs/two.md'), patch);
    assert.ok(!/\.env/i.test(patch) && !patch.includes('not-a-real-one'), 'a hidden file is never named or shown');
    const stat = body(results[6]);
    assert.ok(stat.endsWith(' blob.bin | Bin\n docs/two.md | 1 +\n src/one.txt | 1 +\n 3 files changed, 2 insertions(+), 0 deletions(-)\n'), stat);
    assert.ok(!/\.env/i.test(stat));
    assert.match(body(results[7]), /: 1 file\(s\), \+1 -0 lines\.\n src\/one\.txt \| 1 \+\n 1 file changed/);
    assert.match(body(results[8]), /: 1 file\(s\), \+1 -0 lines\.\n docs\/two\.md \| 1 \+\n 1 file changed/);
    assert.equal(results[9], 'Error: paths: "/etc/*": not under /workspace');
    // The paths given are read as written: `**/.env` asks for that spelling, and the one it asks for is hidden.
    assert.equal(body(results[10]), '# No changes since the empty workspace (nothing was imported).\n# 1 hidden by project.protectedPaths, not shown.\n');
  } finally {
    await opened.workspace.terminate();
  }
});

test('30.3: an answer holds at most diff.maxFiles files and diff.maxBytes bytes; the rest are listed by name at the top, and a large answer is offloaded', async () => {
  const parsed: { diff: unknown; offloadBytes: number } = JSON.parse(config);
  parsed.diff = { maxFiles: 2, maxBytes: 400 };
  const big = `${'x'.repeat(60)}\n`.repeat(20);
  const scripted = scriptedProvider('anthropic', [
    reply(
      call('w1', 'write_file', { path: 'a.txt', content: 'a\n' }),
      call('w2', 'write_file', { path: 'b.txt', content: big }),
      call('w3', 'write_file', { path: 'c.txt', content: 'c\n' }),
      call('w4', 'write_file', { path: 'd.txt', content: 'd\n' }),
    ),
    reply(call('d1', 'diff', { against: { kind: 'Base' }, format: 'Patch' }), call('d2', 'diff', { against: { kind: 'Base' }, format: 'Stat' })),
    reply(say('Reviewed.')),
  ]);
  const opened = await open(tempDirectory('diff-bounds'), JSON.stringify(parsed), scripted.provider);
  try {
    opened.session.send('Write and review.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[2]!.items);
    const patch = body(results[4]);
    assert.ok(
      patch.startsWith(
        '# Changed since the empty workspace (nothing was imported): 4 file(s), +23 -0 lines.\n# Left out, past diff.maxFiles 2 or diff.maxBytes 400 (narrow with paths, or use Stat):\n#   b.txt (added, +20 -0)\n#   d.txt (added, +1 -0)\n',
      ),
      patch,
    );
    assert.ok(patch.includes('+++ b/a.txt') && patch.includes('+++ b/c.txt') && !patch.includes('+++ b/b.txt') && !patch.includes('+++ b/d.txt'), patch);
    // The two files a Stat answer has room for are shown; the totals still count all four.
    assert.match(body(results[5]), /^# Changed .*: 4 file\(s\), \+23 -0 lines\.\n# Left out.*\n#   c\.txt \(added, \+1 -0\)\n#   d\.txt \(added, \+1 -0\)\n a\.txt \| 1 \+\n b\.txt \| 20 \+{20}\n 4 files changed, 23 insertions\(\+\), 0 deletions\(-\)\n$/);
  } finally {
    await opened.workspace.terminate();
  }

  // Within the bounds but over offloadBytes, the answer is kept in a file and previewed, as any tool's is.
  const wide = JSON.parse(config);
  wide.diff = { maxFiles: 10, maxBytes: 1_000_000 };
  const large = scriptedProvider('anthropic', [
    reply(call('w1', 'write_file', { path: 'large.txt', content: `${'y'.repeat(99)}\n`.repeat(wide.offloadBytes / 50) })),
    reply(call('d1', 'diff', { against: { kind: 'Base' }, format: 'Patch' })),
    reply(say('Reviewed.')),
  ]);
  const offloading = await open(tempDirectory('diff-offload'), JSON.stringify(wide), large.provider);
  try {
    offloading.session.send('Write and review.', 'Next');
    await settled(offloading);
    assert.match(toolResults(large.requests[2]!.items)[1]!, /output truncated: \d+ bytes in total\. The full output is in \/\.agent\/offload\//);
  } finally {
    await offloading.workspace.terminate();
  }
});

test('30.3, PJ6: diff against a turn shows what changed since that turn opened; a turn with no snapshot is refused with the reason', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('a1', 'write_file', { path: 'a.txt', content: 'one\n' })),
    reply(say('One.')),
    reply(call('b1', 'write_file', { path: 'b.txt', content: 'two\n' })),
    reply(
      call('d1', 'diff', { against: { kind: 'Turn', turn: 2 }, format: 'Stat' }),
      call('d2', 'diff', { against: { kind: 'Turn', turn: 1 }, format: 'Stat' }),
      call('d3', 'diff', { against: { kind: 'Turn', turn: 7 }, format: 'Stat' }),
      call('d4', 'diff', { against: { kind: 'Turn', turn: 0 }, format: 'Stat' }),
    ),
    reply(say('Two.')),
  ]);
  const opened = await open(tempDirectory('diff-turns'), snapshotting, scripted.provider);
  try {
    opened.session.send('First.', 'Next');
    await settled(opened);
    opened.session.send('Second.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[4]!.items).slice(1);
    assert.match(body(results[1]), /^# Changed since turn 2 opened: 1 file\(s\), \+1 -0 lines\.\n b\.txt \| 1 \+\n/);
    assert.match(body(results[2]), /^# Changed since turn 1 opened: 2 file\(s\), \+2 -0 lines\.\n a\.txt \| 1 \+\n b\.txt \| 1 \+\n/);
    assert.equal(results[3], 'Error: there is no turn 7; turns are counted from 1');
    assert.equal(results[4], 'Error: against.turn: turns are counted from 1');
  } finally {
    await opened.workspace.terminate();
  }

  // With project.turnSnapshots Off, no turn has a snapshot to compare against.
  const off = scriptedProvider('anthropic', [reply(call('w1', 'write_file', { path: 'a.txt', content: 'one\n' }), call('d1', 'diff', { against: { kind: 'Turn', turn: 1 }, format: 'Stat' })), reply(say('One.'))]);
  const unsnapshotted = await open(tempDirectory('diff-turns-off'), config, off.provider);
  try {
    unsnapshotted.session.send('First.', 'Next');
    await settled(unsnapshotted);
    const refused = toolResults(off.requests[1]!.items)[1]!;
    assert.equal(refused, 'Error: turn 1 cannot be compared against: no snapshot was taken as it opened (project.turnSnapshots); no turn of this session has a snapshot to go back to');
  } finally {
    await unsnapshotted.workspace.terminate();
  }
});

test('30.3: diff against a snapshot the agent took, by its label or its id; one it did not take is refused naming those it did', async () => {
  const scripted = respondingProvider('anthropic', [
    () => reply(call('w1', 'write_file', { path: 'a.txt', content: 'one\n' }), call('s1', 'snapshot', { label: 'before-b' })),
    () => reply(call('w2', 'write_file', { path: 'b.txt', content: 'two\n' })),
    (request) => {
      const taken = /^Ok: snapshot (\S+) taken$/.exec(toolResults(request.items)[1]!);
      assert.ok(taken !== null);
      return reply(
        call('d1', 'diff', { against: { kind: 'Snapshot', name: 'before-b' }, format: 'Stat' }),
        call('d2', 'diff', { against: { kind: 'Snapshot', name: taken[1] }, format: 'Stat' }),
        call('d3', 'diff', { against: { kind: 'Snapshot', name: 'nope' }, format: 'Stat' }),
      );
    },
    () => reply(say('Reviewed.')),
  ]);
  const opened = await open(tempDirectory('diff-snapshot'), config, scripted.provider);
  try {
    opened.session.send('Write, snapshot, write, review.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[3]!.items);
    const id = /^Ok: snapshot (\S+) taken$/.exec(results[1]!)![1]!;
    const expected = `# Changed since snapshot ${id} ("before-b"): 1 file(s), +1 -0 lines.\n b.txt | 1 +\n 1 file changed, 1 insertion(+), 0 deletions(-)\n`;
    assert.equal(body(results[3]), expected);
    assert.equal(body(results[4]), expected);
    assert.equal(results[5], `Error: "nope" names none of your snapshots; yours, by id: snapshot ${id} ("before-b")`);
  } finally {
    await opened.workspace.terminate();
  }
});

test('30.3, 32.3: a subagent\'s Base is its parent\'s layer when it was started; it has no turns', async () => {
  const brief = {
    role: 'implementer',
    objective: 'Write /workspace/lib/x.txt.',
    context: [{ kind: 'Note', text: 'Plain text.' }],
    boundaries: { kind: 'WriteScope', paths: ['/workspace/lib'] },
    output: { kind: 'Text' },
    acceptance: [{ kind: 'Executable', name: 'exists', language: 'Python', code: 'open("lib/x.txt")' }],
    step_cap: 4,
    budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
  };
  const byAgent = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m0', 'write_file', { path: 'parent.txt', content: 'mine\n' }), call('m1', 'make_dir', { path: 'lib' })),
      reply(call('m2', 'spawn', brief)),
      reply(call('m3', 'wait', { children: ['main.1'] })),
      reply(say('Done.')),
    ],
    'main.1': [
      reply(call('s1', 'write_file', { path: 'lib/x.txt', content: 'x\n' })),
      reply(call('s2', 'diff', { against: { kind: 'Base' }, format: 'Stat' }), call('s3', 'diff', { against: { kind: 'Turn', turn: 1 }, format: 'Stat' })),
      reply(say('Written.')),
    ],
  });
  const opened = await open(tempDirectory('diff-child'), config, byAgent.provider);
  try {
    opened.session.send('Start a subagent.', 'Next');
    await settled(opened, 90_000);
    const results = toolResults(byAgent.requestsOf('main.1')[2]!.items);
    assert.equal(
      body(results[1]),
      "# Changed since your parent's layer when you started: 1 file(s), +1 -0 lines.\n lib/x.txt | 1 +\n 1 file changed, 1 insertion(+), 0 deletions(-)\n",
    );
    assert.equal(results[2], 'Error: only the main agent has turns; use Base or Snapshot');
  } finally {
    await opened.workspace.terminate();
  }
});

test('diff selects before reading and streams stats across UTF-8 boundaries', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('d1', 'diff', { against: { kind: 'Base' }, paths: ['*.txt', '*.bin', '.env'], format: 'Stat' })),
    reply(say('Reviewed.')),
  ]);
  const opened = await open(tempDirectory('diff-stream'), config, scripted.provider);
  try {
    await importFiles(opened, { 'build.txt': 'unchanged\n' });
    await opened.session.settled();
    const layer = mainState(opened).layer;
    const project = opened.session.project;
    const base = project.importBase();
    assert.ok(base.ok);
    const against = base.value.move.sealed;
    const fs = opened.workspace.fs.bind(opened.workspace);
    const block = 256 * 1024;
    const save = async (name: string, value: string | Uint8Array) => {
      const path = WorkspacePath.parse('/workspace/' + name);
      assert.ok(path.ok);
      const result = await fs({ kind: 'Write', layer, path: path.value, content: typeof value === 'string' ? textPayload(value) : octetPayload(value),
        mode: name === 'build.txt' ? 'ImportExecutable' : 'ImportRegular', guard: { kind: 'Unguarded' }, protected: [] });
      assert.equal(result.kind, 'Written');
    };
    await save('build.txt', 'unchanged\n');
    await save('.env', 'private\n');
    await save('excluded.log', 'outside the filter\n');
    await save('blob.bin', new Uint8Array(block + 1));
    await save('invalid.bin', new Uint8Array([0x61, 0xf0]));
    await save('large.txt', '\ufeff' + 'x'.repeat(block - 4) + '😀\nlast');
    const reads: [string, number, number][] = [];
    let drift = false;
    opened.workspace.fs = async request => {
      const reply = await fs(request);
      if (request.kind === 'Read') {
        assert.equal(request.range.kind, 'Slice');
        reads.push([request.path, request.range.offset, request.range.length]);
        if (drift && request.path === '/workspace/large.txt' && request.range.offset > 0) await save('blob.bin', 'changed');
      }
      return reply;
    };
    opened.session.send('Review the text files and binaries.', 'Next');
    await settled(opened);
    const stat = body(toolResults(scripted.requests[1]!.items)[0]);
    assert.match(stat, /4 file\(s\), \+2 -0 lines/);
    assert.match(stat, /1 hidden by project.protectedPaths/);
    assert.match(stat, /build.txt \| 0 /);
    assert.match(stat, /invalid.bin \| Bin/);
    assert.deepEqual(reads, [
      ['/workspace/blob.bin', 0, block],
      ['/workspace/invalid.bin', 0, 2],
      ['/workspace/large.txt', 0, block],
      ['/workspace/large.txt', block, 8],
    ]);
    const full = await project.unified(layer, against);
    assert.ok(full.ok);
    assert.ok(full.value.includes('+\ufeffx') && full.value.includes('😀\n+last'));
    assert.ok(!full.value.includes('private') && !full.value.includes('.env'));
    reads.length = 0;
    const clipped = await project.unified(layer, against, 32);
    assert.deepEqual(clipped, { ok: true, value: full.value.slice(0, 32) });
    assert.deepEqual(reads, [['/workspace/blob.bin', 0, block]]);
    drift = true;
    const stale = await project.unified(layer, against);
    assert.ok(!stale.ok);
    assert.match(stale.error, /workspace changed during diff/);
  } finally {
    await opened.workspace.terminate();
  }
});
