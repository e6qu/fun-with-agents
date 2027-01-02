// Sessions allocated to one named sandbox (section 28): one realm, one
// database and one working tree, shared like a machine shared by several
// terminals. Each scenario runs in a process of its own (`sandbox-driver.ts`),
// on the runtime under test, and asserts what it shows; on Deno that process
// has the permissions an agent in a sandbox is given. The sandbox's process is
// started on the same runtime, as `fwa sandbox create` starts it.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { sandboxPaths } from '@fwa/host-node/sandbox';
import { sandboxDriverProcess } from '@fwa/host-node/testing';
import { tempDirectory } from './support.ts';

const driver = fileURLToPath(new URL('../src/drivers/sandbox-driver.ts', import.meta.url));

function scenario(name: string, sandboxes: readonly string[]): void {
  const root = tempDirectory(`sandbox-${name}`);
  const sockets = sandboxes.map((sandbox) => sandboxPaths(join(root, 'sandboxes'), sandbox).socket);
  const started = sandboxDriverProcess(driver, [name, root], root, sockets);
  const result = spawnSync(started.command, started.args, { encoding: 'utf8', timeout: 180_000 });
  assert.equal(result.status, 0, `the scenario failed:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, new RegExp(`${name}: passed`));
}

test('two sessions in one named sandbox share its working tree: what one writes the other reads at once (section 28)', () => scenario('shared', ['shared']));

test('four sessions in one named sandbox at once: they write in turns that run together, and each reads what all four wrote (section 28)', () => scenario('many', ['many']));

test('a rewind of the shared tree by one session restores it for both and is announced to the other on its next turn (section 28)', () => scenario('rewind', ['rewind']));

test('a hard kill of the shared realm while two sessions have programs queued ends both programs as killed, and both sessions go on (section 28, 7.1)', () => scenario('kill', ['kill']));

test('a sandbox process killed with SIGKILL is an error naming the command that starts it; started again, its sessions go on with their files (section 28, S4)', () => scenario('crash', ['crash']));

test('a program run in a named sandbox is a span of its process in the session\'s trace, and its signals hold no secret (OB2, OB5)', () => scenario('signals', ['signals']));
test('PJ1, PJ6: an import into a session in a named sandbox fills the shared tree, and a rewind to a turn rewinds it for every session in it (section 28, 30.1, 30.4)', () => scenario('project', ['project']));

test('a session is allocated once: one made with a sandbox of its own, or in another sandbox, or with other realm settings, is refused by name (section 28)', () => scenario('strict', ['strict', 'missing']));

test('PJ1: a failed shared import never exposes partial files or rolls back another member', () => scenario('isolated', ['isolated']));

test('PJ1: replacing an import base keeps the other session diff available', () => scenario('bases', ['bases']));

test('PJ6: a shared turn rewind protects peer edits and only replays committed results', () => scenario('guarded', ['guarded']));
