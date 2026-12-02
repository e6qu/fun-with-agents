// The socket of a named sandbox is the boundary between sessions and the
// sandbox's process (section 28): only processes of the user who made it can
// reach it. The platform's own file permissions are what hold that; this
// shows them holding against another user, which a test can do only as root.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { nodeHost } from '../src/index.ts';
import { TEST_OBSERVABILITY } from '../src/testing/testing.ts';
import { makeSandbox, sandboxPaths, sandboxStatus, startSandbox } from '../src/sandbox/sandbox.ts';

const SETTINGS = { workingDirectory: '/workspace', maxFileBytes: 64 * 1024 * 1024, maxLayerDepth: 16, pageCacheBytes: 8 * 1024 * 1024, processKillGraceMs: 2_000 };

/** What another user gets when it connects to `socket`: "connected", or the error code. */
function connectAs(uid: number, socket: string): string {
  const program = `require('node:net').connect(${JSON.stringify(socket)}).on('connect', () => { console.log('connected'); process.exit(0); }).on('error', (e) => { console.log(e.code); process.exit(0); });`;
  const result = spawnSync(process.execPath, ['-e', program], { uid, gid: uid, cwd: '/', encoding: 'utf8', env: {} });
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
    makeSandbox(sandbox, SETTINGS, TEST_OBSERVABILITY);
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
