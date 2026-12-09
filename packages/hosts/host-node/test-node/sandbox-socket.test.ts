// The socket of a named sandbox is the boundary between sessions and the
// sandbox's process (section 28): only processes of the user who made it can
// reach it. The platform's own file permissions are what hold that; this
// shows them holding against another user, which a test can do only as root.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, chownSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { nodeHost } from '../src/index.ts';
import { TEST_OBSERVABILITY } from '../src/testing/testing.ts';
import { SandboxNotices, SandboxTokens, makeSandbox, sandboxPaths, sandboxRealmStarter, sandboxStatus, startSandbox } from '../src/sandbox/sandbox.ts';
import { none } from '@fwa/core';

const CLI = join(import.meta.dirname, '../src/cli/cli.ts');
const SETTINGS = {
  workingDirectory: '/workspace',
  maxFileBytes: 64 * 1024 * 1024,
  maxLayerDepth: 16,
  pageCacheBytes: 8 * 1024 * 1024,
  processKillGraceMs: 2_000,
  chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
};
// Longer than any test here takes: none of them waits for the idle stop but the one that sets its own.
const IDLE_STOP_MS = 600_000;

/** What another user gets when it connects to `socket`: "connected", or the error code. */
function connectAs(uid: number, socket: string): string {
  const program = `require('node:net').connect(${JSON.stringify(socket)}).on('connect', () => { console.log('connected'); process.exit(0); }).on('error', (e) => { console.log(e.code); process.exit(0); });`;
  const result = spawnSync(process.execPath, ['-e', program], { uid, gid: uid, cwd: '/', encoding: 'utf8', env: {} });
  // Node itself must be reachable by that user: one installed under a directory only root may enter cannot start.
  if (result.error !== undefined) throw new Error(`user ${uid} could not start ${process.execPath}: ${result.error.message}`);
  return result.stdout.trim();
}

test('only the user who made a sandbox can connect to it: its directories are 0700 and its socket 0600 (section 28)', async (t) => {
  // In the world-traversable temporary directory, so that the sandbox's own modes are all that stand in the way.
  const root = mkdtempSync('/tmp/fwa-socket-');
  chmodSync(root, 0o711);
  const sandbox = { sandboxes: join(root, 'sandboxes'), name: 'private' };
  const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
  let child: ChildProcess | undefined;
  try {
    // Inside the try, so that the directory is removed even when making or starting the sandbox fails.
    makeSandbox(sandbox, SETTINGS, IDLE_STOP_MS, TEST_OBSERVABILITY);
    child = await startSandbox(nodeHost(), sandbox, 'Attached');
    assert.equal(statSync(sandbox.sandboxes).mode & 0o777, 0o700);
    assert.equal(statSync(paths.directory).mode & 0o777, 0o700);
    assert.equal(statSync(paths.socket).mode & 0o777, 0o600);
    assert.ok((await sandboxStatus(paths, 2_000)) !== undefined, 'the user who made it connects');
    if (process.getuid?.() !== 0) {
      t.skip('connecting as another user needs root');
      return;
    }
    const nobody = 65534;
    assert.equal(connectAs(nobody, paths.socket), 'EACCES', 'another user cannot enter the directory the socket is in');
    // With the directories opened to everyone, the socket's own mode still refuses another user.
    chmodSync(sandbox.sandboxes, 0o711);
    chmodSync(paths.directory, 0o711);
    assert.equal(connectAs(nobody, paths.socket), 'EACCES', 'another user cannot write to the socket');
    // Root, which the permission model of the platform does not bind, is the only exception, and is not another user here.
    assert.equal(connectAs(0, paths.socket), 'connected');
  } finally {
    child?.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
});

/** How a session's link to the sandbox ends when it is started: the detail it gives, and whether it had connected. */
function joinAttempt(sandboxes: string, name: string): Promise<string> {
  const start = sandboxRealmStarter({ sandbox: { sandboxes, name }, directory: '/nowhere', session: 'main', settings: SETTINGS, bind: () => none, notices: new SandboxNotices(), tokens: new SandboxTokens(Date.now) });
  return new Promise((resolve) => {
    start({ line: () => undefined, ended: resolve });
  });
}

test('C1: a sandbox whose directory others may enter, or may replace, is not joined, asked or served', async () => {
  const root = mkdtempSync('/tmp/fwa-place-');
  const sandbox = { sandboxes: join(root, 'sandboxes'), name: 'loose' };
  const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
  try {
    makeSandbox(sandbox, SETTINGS, IDLE_STOP_MS, TEST_OBSERVABILITY);
    chmodSync(paths.directory, 0o755);
    const open = /sandboxes\/loose is open to other users \(mode 0755\); a sandbox's directory is its user's alone/;
    await assert.rejects(startSandbox(nodeHost(), sandbox, 'Attached'), open);
    assert.match(await joinAttempt(sandbox.sandboxes, sandbox.name), open);
    const asked = spawnSync(process.execPath, [CLI, 'sandbox', 'status', sandbox.name, '--sandboxes', sandbox.sandboxes], { encoding: 'utf8', env: {} });
    assert.equal(asked.status, 1, asked.stderr);
    assert.match(asked.stderr, open);
    chmodSync(paths.directory, 0o700);

    // A directory of sandboxes any user may write, and that is not sticky: another could rename one away and put theirs in its place.
    chmodSync(sandbox.sandboxes, 0o777);
    const replaceable = /sandboxes may be written by other users \(mode 0777\) and is not sticky/;
    assert.throws(() => makeSandbox({ ...sandbox, name: 'second' }, SETTINGS, IDLE_STOP_MS, TEST_OBSERVABILITY), replaceable);
    await assert.rejects(startSandbox(nodeHost(), sandbox, 'Attached'), replaceable);
    // Sticky, as /tmp is, it is safe: no user may rename or remove another's entry in it.
    chmodSync(sandbox.sandboxes, 0o1777);
    makeSandbox({ ...sandbox, name: 'second' }, SETTINGS, IDLE_STOP_MS, TEST_OBSERVABILITY);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C1: a session does not join a sandbox another user made first under the same name, and sends its socket nothing', async (t) => {
  if (process.getuid?.() !== 0) {
    t.skip('making a directory of another user needs root');
    return;
  }
  // A directory every user may write and that is sticky, as /tmp is: another user may make a name in it first.
  const root = mkdtempSync('/tmp/fwa-squat-');
  chmodSync(root, 0o1777);
  const nobody = 65534;
  const paths = sandboxPaths(root, 'shared');
  const server = createServer();
  let connections = 0;
  server.on('connection', (socket) => {
    connections += 1;
    socket.destroy();
  });
  try {
    // What another user leaves there: a directory of theirs, closed to everyone else, a records file and a socket that answers.
    mkdirSync(paths.directory, { mode: 0o700 });
    writeFileSync(paths.records, '');
    await new Promise<void>((resolve) => server.listen(paths.socket, resolve));
    chmodSync(paths.socket, 0o666);
    chownSync(paths.directory, nobody, nobody);
    assert.match(await joinAttempt(root, 'shared'), /fwa-squat-[^/]+\/shared belongs to another user \(65534\), and whatever answers on its socket would be sent every program of the session: it is not joined/);
    assert.equal(connections, 0, 'the socket was not connected to');
    await assert.rejects(startSandbox(nodeHost(), { sandboxes: root, name: 'shared' }, 'Attached'), /belongs to another user \(65534\)/);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
