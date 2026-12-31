// Real Docker-compatible engine and native shell. The model stays offline.
import { CheckoutCache } from '../../../hosts/host-node/src/sandbox/environment/checkout-cache.ts';
import { programEgress } from '../test/program-egress.ts';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Count, ExecutionId, Millis, WorkspacePath, none, textPayload } from '@fwa/core';
import { openNodeSession, openNodeSessionInWorkspace, silentTelemetry } from '@fwa/host-node';
import { letGoOfSessionDirectory } from '@fwa/host-node/testing';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { host, log, mainState, offline, readFile, settled, tempDirectory, toolResults } from '../test/support.ts';

const image = process.env['FWA_TEST_IMAGE'] ?? 'alpine:latest';
const cli = fileURLToPath(new URL('../../../hosts/host-node/src/cli/cli.ts', import.meta.url));
const fwa = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const configText = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' });

test('two agent conversations share files across native and sandbox shells, restart and export', async () => {
  const root = tempDirectory('env');
  const profile = join(root, 'linux.json');
  const config = join(root, 'agent.json');
  writeFileSync(config, configText);
  const place = { name: 'project', workspaces: join(root, 'w') };
  const where = ['--workspaces', place.workspaces];
  const pinned = fwa('environment', 'create', profile, '--image', image);
  assert.match(pinned, /sha256:/);
  assert.equal(fwa('environment', 'inspect', profile), pinned);
  fwa('workspace', 'create', place.name, ...where, '--config', config);
  assert.match(fwa('workspace', 'list', ...where), /project/);
  const docker = scriptedProvider('anthropic', [
    reply(call('a', 'shell', { command: './build.sh && chmod -x build.sh; for i in 1 2; do echo "$i" >> counts; done; mkdir sub; printf "#!/bin/sh\\necho runnable\\n" > demo; chmod +x demo; printf hello > "sub/a b"; uname -s' })),
    reply(call('b', 'shell', { command: './demo; cat "sub/a b"; printf "\\000\\001" > binary; echo done >> counts; rm "sub/a b"' })),
    reply(call('c', 'shell', { command: 'echo bad > CODEOWNERS; echo bad > counts' })),
    reply(say('Done.')),
  ]);
  const wasm = scriptedProvider('anthropic', [
    reply(call('d', 'shell', { command: 'cat counts; echo peer > peer.txt' })), reply(say('Read.')),
  ]);
  const open = (name: string, native: boolean) => openNodeSessionInWorkspace({
    host, directory: join(root, name), session: 'main', configText, environment: {}, fetch: offline,
    providers: [native ? docker.provider : wasm.provider], evaluation: none, telemetry: silentTelemetry, notify: () => {},
    ...(native ? { executionEnvironment: { kind: 'Docker', image } as const } : {}),
  }, place);
  const author = ['--dir', root, '--session', 'author', '--workspace', place.name, ...where, '--config', config];
  const repo = join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'seed.txt'), 'seed');
  writeFileSync(join(repo, 'build.sh'), '#!/bin/sh\necho imported-script\n');
  chmodSync(join(repo, 'build.sh'), 0o700);
  fwa('import', repo, ...author, '--environment', profile);
  const first = await open('author', true);
  try {
    first.session.send('Native task.', 'Next');
    await settled(first);
    const results = toolResults(docker.requests.at(-1)!.items);
    assert.match(results.join('\n'), /imported-script/);
    assert.match(results.join('\n'), /Linux/);
    assert.match(results.join('\n'), /runnable/);
    assert.match(results.join('\n'), /hello/);
    assert.match(results.join('\n'), /CODEOWNERS/);
    assert.equal(await readFile(first, '/workspace/counts'), '1\n2\ndone\n');
    assert.equal(await readFile(first, '/workspace/binary'), '\0\u0001');
    await assert.rejects(readFile(first, '/workspace/sub/a b'), /NotFound/);
    const peer = await open('peer', false);
    try {
      peer.session.send('Read it.', 'Next');
      await settled(peer);
      assert.match(toolResults(wasm.requests.at(-1)!.items).join('\n'), /1\n2\ndone/);
      assert.equal(await readFile(first, '/workspace/peer.txt'), 'peer\n');
      assert.ok(!JSON.stringify(log(peer)).includes('Native task.'));
      assert.ok(!JSON.stringify(log(first)).includes('Read it.'));

      const cwd = '/workspace';
      const time = 0;
      const memoryBytes = 134217728;
      const hostCalls = 0;
      assert.ok(WorkspacePath.is(cwd) && Millis.is(time) && Count.is(memoryBytes) && Count.is(hostCalls));
      const layer = mainState(first).layer;
      const run = (execution: string, command: string, wallMs = 30000, outputBytes = 20000) => {
        assert.ok(ExecutionId.is(execution) && Count.is(wallMs) && Count.is(outputBytes));
        return first.workspace.exec({
          layer, execution, cwd, program: { kind: 'Shell', command }, seed: { time, random: 1 },
          limits: { wallMs, outputBytes, memoryBytes, hostCalls }, access: { readable: [cwd], writable: [cwd], protected: [] },
        }, () => assert.fail('unexpected host call'));
      };
      // Check a same-length edit to a file large enough to use references.
      const large = '/workspace/large.bin';
      assert.ok(WorkspacePath.is(large));
      const size = 262144;
      const saveLarge = async (value: string) => {
        assert.equal((await peer.workspace.fs({ kind: 'Write', path: large, layer, content: textPayload(value.repeat(size)),
          protected: [], guard: { kind: 'Unguarded' }, mode: 'CreateOrOverwrite' })).kind, 'Written');
      };
      await saveLarge('x');
      const overwrite = await run('same-size', 'printf y | dd of=large.bin bs=1 count=1 conv=notrunc status=none');
      assert.deepEqual(overwrite.end, { kind: 'Exited', code: 0 });
      assert.equal(await readFile(peer, large), 'y' + 'x'.repeat(size - 1));
      // Force the peer edit precisely between checkout and publication.
      const apply = first.workspace.applyEnvironment.bind(first.workspace);
      first.workspace.applyEnvironment = async (...args) => {
        const path = '/workspace/peer.txt';
        assert.ok(WorkspacePath.is(path));
        assert.equal((await peer.workspace.fs({ kind: 'Write', path, layer, content: textPayload('concurrent\n'),
          protected: [], guard: { kind: 'Unguarded' }, mode: 'Overwrite' })).kind, 'Written');
        assert.deepEqual(args[6], [large]);
        await saveLarge('p');
        first.workspace.applyEnvironment = apply;
        return apply(...args);
      };
      const conflict = await run('conflict', 'chmod +x large.bin; echo stale > counts; echo stale > peer.txt');
      assert.ok(conflict.end.kind === 'Killed' && /workspace changed/.test(conflict.end.detail), JSON.stringify(conflict.end));
      assert.equal(await readFile(first, '/workspace/counts'), '1\n2\ndone\n');
      assert.equal(await readFile(first, '/workspace/peer.txt'), 'concurrent\n');
      assert.equal(await readFile(first, large), 'p'.repeat(size));
      const info = await first.workspace.fs({ kind: 'Stat', layer, path: large });
      assert.ok(info.kind === 'Statted' && !(info.info.mode & 0o111));
      assert.equal((await first.workspace.fs({ kind: 'Remove', path: large, layer, recursive: false, protected: [] })).kind, 'Removed');
      // A peer replaces just one of two equally sized cached inputs.
      // Its new bytes must be visible without fetching its sibling again.
      const seeded = await run('pair', 'set -e; dd if=/dev/zero of=large.bin bs=65536 count=64 status=none; cp large.bin other.bin');
      assert.deepEqual(seeded.end, { kind: 'Exited', code: 0 });
      const pair = await run('pair-prime', 'test -f /fwa-base/1');
      assert.deepEqual(pair.end, { kind: 'Exited', code: 0 });
      const bytes = 4 * 1024 * 1024;
      assert.equal((await peer.workspace.fs({ kind: 'Write', path: large, layer, content: textPayload('p'.repeat(bytes)),
        protected: [], guard: { kind: 'Unguarded' }, mode: 'Overwrite' })).kind, 'Written');
      const read = first.workspace.fs.bind(first.workspace);
      const inputs = new Map<string, number>();
      first.workspace.fs = request => {
        if (request.kind === 'Read' && request.range.kind === 'Slice') {
          inputs.set(request.path, (inputs.get(request.path) ?? 0) + request.range.length);
        }
        return read(request);
      };
      try {
        const updated = await run('pair-changed', 'set -e; test "$(dd if=large.bin bs=1 count=1 status=none)" = p; mv large.bin moved.bin; cp other.bin added.bin; rm other.bin');
        assert.deepEqual(updated.end, { kind: 'Exited', code: 0 });
        const moved = await run('pair-moved', 'set -e; test "$(dd if=moved.bin bs=1 count=1 status=none)" = p; test "$(wc -c < added.bin)" -eq 4194304; rm moved.bin added.bin');
        assert.deepEqual(moved.end, { kind: 'Exited', code: 0 });
        assert.ok(!inputs.has('/workspace/moved.bin') && !inputs.has('/workspace/added.bin'));
        assert.equal(inputs.get(large), bytes);
        assert.equal(inputs.has('/workspace/other.bin'), false);
      } finally { first.workspace.fs = read; }
      const duplicate = await run('conflict', 'echo duplicate >> counts');
      assert.ok(duplicate.end.kind === 'Killed' && /unknown/.test(duplicate.end.detail));
      const link = await run('symlink', 'echo nope > counts; ln -s counts link');
      assert.equal(link.end.kind, 'Killed');
      const output = await run('output', 'echo nope > counts; echo too-much', 30000, 4);
      assert.deepEqual(output.end, { kind: 'LimitExceeded', limit: 'Output' });
      const timeout = await run('timeout', 'echo nope > counts; sleep 6', 1000);
      assert.deepEqual(timeout.end, { kind: 'LimitExceeded', limit: 'Time' });
      const id = 'cancel';
      assert.ok(ExecutionId.is(id));
      const stopped = run(id, 'echo nope > counts; sleep 6');
      setTimeout(() => first.workspace.kill(id, 'EndRealm'), 800);
      assert.equal((await stopped).end.kind, 'Killed');
      assert.equal(await readFile(first, '/workspace/counts'), '1\n2\ndone\n');
    } finally { await peer.workspace.terminate(); }
  } finally {
    await first.workspace.terminate();
    letGoOfSessionDirectory(join(root, 'author'));
    fwa('workspace', 'stop', place.name, ...where);
  }
  try {
    fwa('export', '--to', repo, ...author, '--environment', profile);
    assert.equal(lstatSync(join(repo, 'demo')).mode & 0o100, 0o100);
    assert.equal(lstatSync(join(repo, 'build.sh')).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(repo, 'counts'), 'utf8'), '1\n2\ndone\n');
    assert.equal(readFileSync(join(repo, 'peer.txt'), 'utf8'), 'concurrent\n');
    assert.match(fwa('turns', ...author, '--environment', profile), /1/);
    const resumed = await open('author', true);
    try {
      assert.equal(await readFile(resumed, '/workspace/counts'), '1\n2\ndone\n');
      assert.equal(await readFile(resumed, '/workspace/peer.txt'), 'concurrent\n');
    } finally {
      await resumed.workspace.terminate();
      letGoOfSessionDirectory(join(root, 'author'));
    }
    // Switch the same conversation twice. The workspace and transcript
    // survive, and restoring Docker needs no mutable tag or profile.
    const list = () => fwa('environment', 'list', '--dir', root, '--session', 'author');
    const before = list();
    assert.match(before, /"current":"Docker"/);
    const switchShell = async (native: boolean) => {
      const provider = scriptedProvider('anthropic', [
        ...Array.from({ length: native ? 6 : 4 }, () => reply(say('Earlier turn.'))),
        reply(call(native ? 'native' : 'builtin', 'shell', { command: native ? './demo && cat from-wasm' : 'cat counts; echo switched > from-wasm' })),
        reply(say('Switched.')),
      ]);
      const back = await openNodeSessionInWorkspace({
        host, directory: join(root, 'author'), session: 'main', configText, environment: {}, fetch: offline,
        providers: [provider.provider], evaluation: none, telemetry: silentTelemetry, notify: () => {},
        executionEnvironment: native ? { kind: 'Docker' } : { kind: 'Wasm' },
      }, place);
      try {
        assert.equal(back.sandboxSnapshot.kind, native ? 'Docker' : 'Wasm');
        assert.ok(JSON.stringify(log(back)).includes('Native task.'));
        back.session.send(native ? 'Back in Docker.' : 'Use Wasm.', 'Next');
        await settled(back);
        const output = toolResults(provider.requests.at(-1)!.items).join('\n');
        assert.match(output, native ? /runnable\nswitched/ : /1\n2\ndone/);
        assert.equal(await readFile(back, '/workspace/from-wasm'), 'switched\n');
      } finally {
        await back.workspace.terminate();
        letGoOfSessionDirectory(join(root, 'author'));
      }
    };
    await switchShell(false);
    assert.match(list(), /"current":"Wasm"/);
    await switchShell(true);
    assert.equal(list(), before);
  } finally { fwa('workspace', 'stop', place.name, ...where); }
});

test('Docker program uses a proxy-bound password without seeing it', () => programEgress(image));
test('Docker program uses a proxy-bound API key without seeing it', () => programEgress(image, false));

test('Docker round trips a workspace larger than container memory using bounded reads and uploads', async t => {
  const transfers: Array<{ responseBytes: number; reusedBytes: number; cachedBytes: number }> = [];
  const traffic = channel('fwa.docker.transfer');
  const collect = (event: unknown) => {
    if (event && typeof event === 'object' && 'responseBytes' in event && 'reusedBytes' in event && 'cachedBytes' in event &&
        typeof event.responseBytes === 'number' && typeof event.reusedBytes === 'number' && typeof event.cachedBytes === 'number') {
      transfers.push({ responseBytes: event.responseBytes, reusedBytes: event.reusedBytes, cachedBytes: event.cachedBytes });
    }
  };
  traffic.subscribe(collect);
  t.after(() => { traffic.unsubscribe(collect); });
  const prepare = CheckoutCache.prototype.prepare;
  const helpers = new Set<string>();
  let fault = '';
  t.mock.method(CheckoutCache.prototype, 'prepare', async function (this: CheckoutCache, ...args: Parameters<typeof prepare>) {
    const lease = await prepare.apply(this, args);
    if (!lease) return;
    helpers.add(lease.name);
    if (fault === 'extra-slot') {
      execFileSync('docker', ['exec', lease.name, '/bin/sh', '-c', ': > /fwa-base/.leftover']);
    }
    if (fault === 'missing') return { ...lease, name: lease.name + '-absent' };
    if (fault === 'corrupt' || fault === 'wrong-raw') {
      const files = new Map(lease.files);
      for (const [path, file] of files) files.set(path, { ...file, [fault === 'corrupt' ? 'digest' : 'raw']: '0'.repeat(64) });
      return { ...lease, files };
    }
    return lease;
  });
  const refresh = CheckoutCache.prototype.refresh;
  let copied = 0;
  t.mock.method(CheckoutCache.prototype, 'refresh', async function (this: CheckoutCache, ...args: Parameters<typeof refresh>) {
    if (fault === 'second-block') {
      // Corrupt only the loader input after a real commit. The first
      // block has already been sent when the second one fails validation.
      const source = args[3];
      args[3] = { length: source.length, read(offset, length) {
        const bytes = source.read(offset, length);
        if (++copied === 2) bytes[0] = bytes[0]! ^ 1;
        return bytes;
      } };
    }
    await refresh.apply(this, args);
  });
  const directory = tempDirectory('native-large');
  const opened = await openNodeSession({
    host, directory, session: 'large', configText, environment: {}, fetch: offline,
    providers: [scriptedProvider('anthropic', []).provider], evaluation: none, telemetry: silentTelemetry, notify: () => {},
    executionEnvironment: { kind: 'Docker', image },
  });
  const workspace = opened.workspace;
  try {
    const cwd = '/workspace';
    const layer = mainState(opened).layer;
    const time = 0;
    const wallMs = 120000;
    const memoryBytes = 16 * 1024 * 1024;
    const outputBytes = 1024;
    const hostCalls = 0;
    assert.ok(WorkspacePath.is(cwd) && Millis.is(time) && Count.is(memoryBytes) && Count.is(hostCalls) && Count.is(wallMs) && Count.is(outputBytes));
    const run = (execution: string, command: string, readable: WorkspacePath[] = [cwd]) => {
      assert.ok(ExecutionId.is(execution));
      return workspace.exec({
        layer, execution, cwd, program: { kind: 'Shell', command }, seed: { time, random: 1 },
        limits: { wallMs, outputBytes, memoryBytes, hostCalls }, access: { readable, writable: [cwd], protected: [] },
      }, () => assert.fail('unexpected host call'));
    };
    const stats = { read: 0, uploaded: 0, maxRead: 0, maxUpload: 0 };
    const fs = workspace.fs.bind(workspace);
    workspace.fs = async request => {
      if (request.kind === 'Read') {
        assert.equal(request.range.kind, 'Slice');
        stats.read += request.range.length;
        stats.maxRead = Math.max(stats.maxRead, request.range.length);
      }
      return fs(request);
    };
    const stage = workspace.stageEnvironment.bind(workspace);
    workspace.stageEnvironment = (batch, action, pieces) => {
      const n = pieces.reduce((sum, p) => sum + p.content.bytes.length, 0);
      stats.uploaded += n;
      stats.maxUpload = Math.max(stats.maxUpload, n);
      return stage(batch, action, pieces);
    };
    const apply = workspace.applyEnvironment.bind(workspace);
    workspace.applyEnvironment = (...args) => {
      for (const edit of args[3]) if (edit.kind === 'Write') assert.equal(edit.content.bytes.length, 0);
      return apply(...args);
    };
    const created = await run('large-create', 'set -e; test "$(id -u)" = 65534; test "$(id -g)" = 65534; for i in 1 2 3 4 5 6; do dd if=/dev/urandom bs=65536 count=48 conv=fsync status=none >> data; done; printf END >> data; : > empty; sha256sum data');
    assert.deepEqual(created.end, { kind: 'Exited', code: 0 }, JSON.stringify([created.end, new TextDecoder().decode(created.stderr)]));
    const size = 18 * 1024 * 1024 + 3;
    assert.equal(stats.uploaded, size);
    const verify = await run('large-check', 'set -e; test -f empty; sha256sum data; printf ok > result');
    assert.deepEqual(verify.end, { kind: 'Exited', code: 0 });
    assert.deepEqual(verify.stdout, created.stdout);
    assert.deepEqual(stats, { read: size, uploaded: size + 2, maxRead: 262144, maxUpload: 262144 });
    const mode = await run('large-chmod', 'test -f /fwa-base/0 || exit 33; if (echo unwanted > /fwa-base/0) 2>/dev/null; then exit 34; fi; chmod +x data');
    assert.deepEqual(mode.end, { kind: 'Exited', code: 0 });
    assert.equal(stats.uploaded, size + 2);
    const changed = await run('large-overwrite', 'set -e; test -x data; printf N > data; sha256sum data');
    assert.deepEqual(changed.end, { kind: 'Exited', code: 0 });
    assert.equal(stats.uploaded, size + 3);
    assert.equal(transfers.length, 4);
    assert.ok(transfers[0]!.responseBytes >= size);
    for (const transfer of transfers.slice(1, 3)) {
      assert.equal(transfer.reusedBytes, size);
      assert.ok(transfer.responseBytes < 1024);
    }
    assert.equal(transfers[3]!.reusedBytes, 0);
    assert.equal(stats.read, size + 4);
    assert.deepEqual(transfers.map(t => t.cachedBytes), [0, 0, size, size]);
    console.log('Docker workspace transfer', stats, transfers);

    const data = '/workspace/data';
    const result = '/workspace/result';
    assert.ok(WorkspacePath.is(data) && WorkspacePath.is(result));
    const replace = async (value: string) => {
      const file = textPayload(value.repeat(4 * 1024 * 1024));
      const saved = await fs({ kind: 'Write', layer, path: data, mode: 'Overwrite', protected: [], guard: { kind: 'Unguarded' }, content: file });
      assert.equal(saved.kind, 'Written');
    };
    // Same path and length with a different version invalidates the base.
    await replace('a');
    const before = await run('cache-seed', 'test -x data && sha256sum data');
    assert.deepEqual(before.end, { kind: 'Exited', code: 0 });
    await replace('b');
    const fresh = await run('cache-changed', 'test -x data && sha256sum data');
    assert.deepEqual(fresh.end, { kind: 'Exited', code: 0 });
    assert.notDeepEqual(before.stdout, fresh.stdout);
    assert.equal(transfers.at(-1)?.cachedBytes, 0);
    // Never attach a volume containing a file hidden by the new role.
    const hidden = await run('cache-hidden', 'test -f result && test ! -e data && test ! -e /fwa-base/0', [result]);
    assert.deepEqual(hidden.end, { kind: 'Exited', code: 0 });
    assert.equal(transfers.at(-1)?.cachedBytes, 0);
    const again = await run('cache-reopen', 'sha256sum data');
    assert.deepEqual(again.stdout, fresh.stdout);
    assert.equal(transfers.at(-1)?.cachedBytes, 0);
    const discarded = await run('cache-fail', 'printf rejected > data; ln -s data link');
    assert.equal(discarded.end.kind, 'Killed');
    const duplicate = await run('cache-fail', 'echo duplicate');
    assert.ok(duplicate.end.kind === 'Killed' && /unknown/.test(duplicate.end.detail));
    // A failed bridge cannot confirm detachment. Retire that volume,
    // verify the durable original on a cold checkout, then reuse it.
    const count = helpers.size;
    const intact = await run('cache-verify', 'test ! -e link && sha256sum data');
    assert.deepEqual(intact.stdout, fresh.stdout);
    assert.equal(transfers.at(-1)?.cachedBytes, 0);
    assert.equal(helpers.size, count + 1);
    const warm = await run('cache-warm', 'test ! -e link && sha256sum data');
    assert.deepEqual(warm.stdout, fresh.stdout);
    assert.equal(transfers.at(-1)?.cachedBytes, 4 * 1024 * 1024);
    for (const injected of ['missing', 'corrupt', 'wrong-raw', 'extra-slot']) {
      fault = injected;
      const execution = 'recover-' + fault;
      const recovered = await run(execution, 'test ! -e /fwa-base/0 && test ! -e /fwa-base/.leftover && sha256sum data');
      assert.deepEqual(recovered.end, { kind: 'Exited', code: 0 });
      assert.deepEqual(recovered.stdout, fresh.stdout);
      assert.equal(transfers.at(-1)?.cachedBytes, 0);
      assert.equal((await run(execution, 'echo duplicate')).end.kind, 'Killed');
    }
    fault = '';
    const rebuilt = await run('rebuilt', 'test -f /fwa-base/0 && sha256sum data');
    assert.deepEqual(rebuilt.stdout, fresh.stdout);

    // A copy and a rename cost no large host reads or uploads. The
    // unchanged original keeps slot 0 and its new sibling gets slot 1.
    const big = 4 * 1024 * 1024;
    const initial = { ...stats };
    const copy = await run('cache-copy', 'set -e; cp data "a copy"; chmod -x "a copy"');
    assert.deepEqual(copy.end, { kind: 'Exited', code: 0 });
    assert.equal(transfers.at(-1)?.reusedBytes, 2 * big);
    assert.ok(transfers.at(-1)!.responseBytes < 1024);
    const rename = await run('cache-move', 'set -e; test -x data; test ! -x "a copy"; test -f /fwa-base/1; mv data moved');
    assert.deepEqual(rename.end, { kind: 'Exited', code: 0 });
    assert.equal(transfers.at(-1)?.cachedBytes, 2 * big);
    assert.equal(transfers.at(-1)?.reusedBytes, 2 * big);
    assert.equal(stats.read - initial.read, 4);
    assert.equal(stats.uploaded, initial.uploaded);
    const modify = await run('cache-diverge', 'set -e; test -x moved; printf z | dd of=moved bs=1 count=1 conv=notrunc status=none');
    assert.deepEqual(modify.end, { kind: 'Exited', code: 0 });
    assert.equal(transfers.at(-1)?.cachedBytes, 2 * big);
    assert.equal(stats.uploaded - initial.uploaded, 262144);
    // Revoke access to the first file. Its slot must now contain only
    // the still-authorized copy, whose bytes were independent all along.
    const sibling = '/workspace/a copy';
    const moved = '/workspace/moved';
    assert.ok(WorkspacePath.is(sibling) && WorkspacePath.is(moved));
    const narrow = await run('cache-narrow', 'set -e; test ! -e moved; test ! -e /fwa-base/1; test "$(dd if=/fwa-base/0 bs=1 count=1 status=none)" = b; mv "a copy" data; chmod +x data; sha256sum data', [sibling]);
    assert.deepEqual(narrow.end, { kind: 'Exited', code: 0 });
    assert.deepEqual(narrow.stdout, fresh.stdout);
    assert.equal(transfers.at(-1)?.cachedBytes, big);
    assert.equal(stats.read - initial.read, 6);
    assert.equal((await fs({ kind: 'Remove', path: moved, layer, recursive: false, protected: [] })).kind, 'Removed');

    // One byte in the middle, followed by an append at a block boundary.
    // The next fresh container verifies the byte before extending the file.
    const block = 262144;
    const start = stats.uploaded;
    const readStart = stats.read;
    const patch = await run('patch', 'set -e; printf Z | dd of=data bs=1 seek=524289 conv=notrunc status=none; sha256sum data');
    assert.deepEqual(patch.end, { kind: 'Exited', code: 0 });
    assert.notDeepEqual(patch.stdout, fresh.stdout);
    assert.equal(stats.uploaded - start, block);
    assert.equal(transfers.at(-1)?.reusedBytes, 15 * block);
    assert.ok(transfers.at(-1)!.responseBytes < block + 2048);
    const append = await run('append', 'set -e; sha256sum data; printf END >> data; chmod -x data');
    assert.deepEqual(append.end, { kind: 'Exited', code: 0 });
    assert.deepEqual(append.stdout, patch.stdout);
    assert.equal(stats.uploaded - start, block + 3);
    assert.equal(transfers.at(-1)?.reusedBytes, 16 * block);
    assert.ok(transfers.at(-1)!.responseBytes < 2048);
    assert.equal(transfers.at(-1)?.cachedBytes, 16 * block);
    const shrink = await run('shrink', 'set -e; test ! -x data; test "$(wc -c < data)" -eq 4194307; truncate -s 4194304 data; sha256sum data');
    assert.deepEqual(shrink.end, { kind: 'Exited', code: 0 });
    assert.deepEqual(shrink.stdout, patch.stdout);
    assert.equal(transfers.at(-1)?.cachedBytes, 16 * block + 3);
    const grow = await run('grow', 'set -e; sha256sum data; printf END >> data');
    assert.deepEqual(grow.stdout, patch.stdout);
    assert.equal(transfers.at(-1)?.cachedBytes, 16 * block);
    assert.equal(stats.uploaded - start, block + 6);
    // Each fresh container read just the two-byte result file.
    assert.equal(stats.read - readStart, 8);
    console.log('Docker range transfers', transfers.slice(-4), { read: stats.read - readStart });

    fault = 'second-block';
    const committed = await run('cache-interrupted', 'set -e; printf XY | dd of=data bs=1 seek=262143 conv=notrunc status=none; sha256sum data');
    fault = '';
    assert.deepEqual(committed.end, { kind: 'Exited', code: 0 });
    assert.equal(copied, 2);
    assert.equal((await run('cache-interrupted', 'echo duplicate')).end.kind, 'Killed');
    const recovered = await run('cache-recovered', 'test ! -e /fwa-base/patch && sha256sum data');
    assert.deepEqual(recovered.stdout, committed.stdout);
    assert.equal(transfers.at(-1)?.cachedBytes, 0);
  } finally {
    await workspace.terminate();
    letGoOfSessionDirectory(directory);
  }
  const back = await openNodeSession({
    host, directory, session: 'large', configText, environment: {}, fetch: offline,
    providers: [scriptedProvider('anthropic', []).provider], evaluation: none, telemetry: silentTelemetry, notify: () => {},
    executionEnvironment: { kind: 'Wasm' },
  });
  try {
    assert.equal(back.sandboxSnapshot.kind, 'Wasm');
    const data = '/workspace/data';
    assert.ok(WorkspacePath.is(data));
    const layer = mainState(back).layer;
    for (const [offset, expected] of [[262142, 'bXYb'], [524288, 'bZb'], [4194303, 'bEND']] as const) {
      const read = await back.workspace.fs({ kind: 'Read', layer, path: data, range: { kind: 'Bytes', offset, length: expected.length } });
      assert.equal(read.kind, 'ReadDone');
      assert.equal(read.info.mode & 0o111, 0);
      assert.equal(new TextDecoder().decode(read.content.bytes), expected);
    }
  } finally {
    await back.workspace.terminate();
    letGoOfSessionDirectory(directory);
  }
  const remaining = execFileSync('docker', ['ps', '-a', '--filter', 'name=fwa-base-', '--format', '{{.Names}}'], { encoding: 'utf8' });
  assert.deepEqual(remaining.split('\n').filter(name => helpers.has(name)), []);
});
