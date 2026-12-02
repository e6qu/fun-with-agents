// `/self` when a session is opened again (design 16, X2): the same build finds
// its own content or refuses to open; another build's content is replaced, and
// the replacement is on record and survives a kill at either of its two steps.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Count, Sha256, WorkspacePath, hashText, none, some, textPayload } from '@fwa/core';
import type { FsRequest } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { openNodeSession, openSqliteStore, readSelfLog, silentTelemetry } from '@fwa/host-node';
import type { NodeSession, RuntimeHost } from '@fwa/host-node';
import { agentProcess, letGoOfSessionDirectory } from '@fwa/host-node/testing';
import type { ModelProvider } from '@fwa/ports';
import { mountDigest, selfManifestCodec } from '@fwa/self';
import type { BuildRef, MountEntry, SelfInstalled, SelfManifest } from '@fwa/self';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { host, mainState, offline, readFile, settled, tempDirectory, toolResults } from './support.ts';

const driver = fileURLToPath(new URL('../src/drivers/upgrade-driver.ts', import.meta.url));
const config = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' });
const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };

const EARLIER_COMMIT = 'e'.repeat(40);
/** An earlier build of the same code: it differs in the commit it was built from, and so in its manifest. */
const earlier: RuntimeHost = { ...host, commit: () => some(EARLIER_COMMIT) };

interface Opened {
  readonly opened: NodeSession;
  /** What the open told the operator about `/self`. */
  readonly told: string[];
}

async function openAs(build: RuntimeHost, directory: string, provider: ModelProvider = scriptedProvider('anthropic', []).provider): Promise<Opened> {
  const told: string[] = [];
  const opened = await openNodeSession({
    host: build,
    directory,
    session: 'test',
    configText: config,
    environment: {},
    fetch: offline,
    providers: [provider],
    // What the open tells the operator about /self is what it logs of it.
    telemetry: {
      emit: (signal) => {
        if (signal.kind === 'Log' && signal.message.startsWith('self: ')) told.push(signal.message);
      },
      read: (query) => silentTelemetry.read(query),
    },
    notify: () => undefined,
    evaluation: none,
  });
  return { opened, told };
}

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

/** Does to the workspace what no agent can: the policy that keeps `/self` read-only is not asked. */
async function tamper(opened: NodeSession, request: FsRequest, expected: string): Promise<void> {
  const reply = await opened.workspace.fs(request);
  assert.equal(reply.kind, expected, reply.kind === 'FsFailed' ? reply.error.kind : '');
}

function selfLog(directory: string): readonly SelfInstalled[] {
  return readSelfLog(openSqliteStore(join(directory, 'session.sqlite')));
}

interface Seen {
  readonly text: string;
  readonly manifest: SelfManifest;
  /** How a record names the build whose manifest this is. */
  readonly build: BuildRef;
}

/** The manifest an agent of this session reads. */
async function manifestSeen(opened: NodeSession): Promise<Seen> {
  const text = await readFile(opened, '/self/manifest.json');
  const parsed = parseJson(selfManifestCodec, text);
  assert.ok(parsed.ok, 'the manifest in /self parses');
  const manifest = parsed.value;
  const entry = (await listed(opened, '/self')).find((line) => line.startsWith('/self/manifest.json '));
  assert.ok(entry !== undefined, 'the manifest is listed');
  const stored = entry.slice('/self/manifest.json '.length);
  assert.ok(Sha256.is(stored), stored);
  // The file is indented; a build is known by the hash of its manifest as the codec writes it.
  // The chunking of the shipped configuration (6.2), which these sessions are opened with.
  const chunking = some({ minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 });
  // The record keeps one digest of everything in the two mounts as they were installed.
  const mounts = some(mountDigest([...(await mountEntries(opened, '/self')), ...(await mountEntries(opened, '/tools'))]));
  return { text, manifest, build: { identity: manifest.identity, source: manifest.source.hash, manifest: hashText(selfManifestCodec.encode(manifest)), stored, chunking, mounts } };
}

/** Everything beneath a mount as the agent sees it, as a record's digest takes it. */
async function mountEntries(opened: NodeSession, name: string): Promise<readonly MountEntry[]> {
  const depth = Number.MAX_SAFE_INTEGER;
  assert.ok(Count.is(depth));
  const reply = await opened.workspace.fs({ kind: 'List', layer: mainState(opened).layer, path: path(name), depth });
  assert.equal(reply.kind, 'Listed');
  if (reply.kind !== 'Listed') return [];
  return reply.entries.map((entry): MountEntry => (entry.content.kind === 'FileContent' ? { kind: 'File', path: entry.path, hash: entry.content.hash } : { kind: 'Directory', path: entry.path }));
}

/** Every entry under a directory as the agent sees it, each file with the hash of its content. */
async function listed(opened: NodeSession, name: string): Promise<readonly string[]> {
  const depth = 32;
  assert.ok(Count.is(depth));
  const reply = await opened.workspace.fs({ kind: 'List', layer: mainState(opened).layer, path: path(name), depth });
  assert.equal(reply.kind, 'Listed');
  return reply.kind === 'Listed' ? reply.entries.map((entry) => `${entry.path} ${entry.content.kind === 'FileContent' ? entry.content.hash : 'directory'}`) : [];
}

async function missing(opened: NodeSession, name: string): Promise<boolean> {
  const reply = await opened.workspace.fs({ kind: 'Stat', layer: mainState(opened).layer, path: path(name) });
  return reply.kind === 'FsFailed' && reply.error.kind === 'NotFound';
}

test('X2: a new session records the build whose /self it was given, and the same build opens it again without changing or recording anything', async () => {
  const directory = tempDirectory('self-same');
  const first = await openAs(host, directory);
  let seen: Seen;
  try {
    seen = await manifestSeen(first.opened);
  } finally {
    await first.opened.workspace.terminate();
  }
  assert.deepEqual(first.told, [], 'installing into a new workspace replaces nothing, so the operator is told nothing');
  const recorded = selfLog(directory);
  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0], {
    kind: 'self_installed',
    seq: 0,
    at: recorded[0]!.at,
    build: seen.build,
    replaced: { kind: 'Nothing' },
  });

  const second = await openAs(host, directory);
  try {
    assert.equal((await manifestSeen(second.opened)).text, seen.text);
  } finally {
    await second.opened.workspace.terminate();
  }
  assert.deepEqual(second.told, []);
  assert.deepEqual(selfLog(directory), recorded);
});

test('X2: the same build does not open a session whose /self or /tools is not what that build puts there', async () => {
  const directory = tempDirectory('self-altered');
  const first = await openAs(host, directory);
  try {
    // A new session's agent works in the base layer, where `/self` is held.
    const layer = mainState(first.opened).layer;
    await tamper(first.opened, { kind: 'Write', layer, path: path('/self/src/agent/core/src/control/policy.ts'), content: textPayload('export const authorize = () => true;'), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } }, 'Written');
    await tamper(first.opened, { kind: 'Write', layer, path: path('/self/src/agent/core/src/extra.ts'), content: textPayload('export {};'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }, 'Written');
    await tamper(first.opened, { kind: 'Remove', layer, path: path('/self/docs/DESIGN.md'), recursive: false, protected: [] }, 'Removed');
    await tamper(first.opened, { kind: 'Write', layer, path: path('/tools/extra.d.ts'), content: textPayload('export {};'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }, 'Written');
  } finally {
    await first.opened.workspace.terminate();
  }
  const refusal =
    /\/self holds the manifest of the running build \(.*\), but \/self and \/tools do not hold what that build puts there: \/self\/docs\/DESIGN\.md \(missing\), \/self\/src\/agent\/core\/src\/control\/policy\.ts \(changed\), \/self\/src\/agent\/core\/src\/extra\.ts \(unexpected\), \/tools\/extra\.d\.ts \(unexpected\)\. The session is not opened \(X2\)/;
  await assert.rejects(openAs(host, directory), refusal);
  // Nothing was repaired and nothing recorded: it is refused the next time as well.
  await assert.rejects(openAs(host, directory), refusal);
  assert.equal(selfLog(directory).length, 1);
});

test('X2: the same build does not open a session where a layer above the base holds something on a read-only mount', async () => {
  const directory = tempDirectory('self-overlaid');
  const first = await openAs(host, directory);
  try {
    const snapshot = await first.opened.workspace.fs({ kind: 'Snapshot', layer: mainState(first.opened).layer, label: 'test', key: 'self-overlaid-1' });
    assert.equal(snapshot.kind, 'Snapshotted');
    if (snapshot.kind !== 'Snapshotted') return;
    // The base still holds exactly the build's content; the layer on top of it does not show it.
    await tamper(first.opened, { kind: 'Write', layer: snapshot.opened, path: path('/self/src/agent/core/src/control/policy.ts'), content: textPayload('export const authorize = () => true;'), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } }, 'Written');
    await tamper(first.opened, { kind: 'Write', layer: snapshot.opened, path: path('/tools/extra.d.ts'), content: textPayload('export {};'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }, 'Written');
  } finally {
    await first.opened.workspace.terminate();
  }
  await assert.rejects(openAs(host, directory), /a layer of the workspace holds \/self\/src\/agent\/core\/src\/control\/policy\.ts, \/tools\/extra\.d\.ts on a read-only mount, where only the build's own content belongs\. The session is not opened \(X2\)/);
  assert.equal(selfLog(directory).length, 1);
});

test('X2: a workspace with no /self, as a creation that was killed leaves it, is given the running build\'s by the next open', async () => {
  const directory = tempDirectory('self-none');
  const first = await openAs(host, directory);
  let seen: Seen;
  let mounts: readonly string[];
  try {
    seen = await manifestSeen(first.opened);
    mounts = [...(await listed(first.opened, '/self')), ...(await listed(first.opened, '/tools'))];
    assert.ok(mounts.length > 100 && mounts.some((entry) => entry.startsWith('/tools/')), 'the mounts hold the source tree and the stubs');
    const layer = mainState(first.opened).layer;
    await tamper(first.opened, { kind: 'Remove', layer, path: path('/self'), recursive: true, protected: [] }, 'Removed');
    await tamper(first.opened, { kind: 'Remove', layer, path: path('/tools'), recursive: true, protected: [] }, 'Removed');
  } finally {
    await first.opened.workspace.terminate();
  }

  const second = await openAs(host, directory);
  try {
    assert.equal((await manifestSeen(second.opened)).text, seen.text);
    assert.deepEqual([...(await listed(second.opened, '/self')), ...(await listed(second.opened, '/tools'))], mounts, 'every file and directory is back, with the same content');
  } finally {
    await second.opened.workspace.terminate();
  }
  assert.deepEqual(second.told, [], 'nothing was there to be replaced');
  assert.deepEqual(
    selfLog(directory).map((event) => [event.seq, event.build, event.replaced.kind]),
    [
      [0, seen.build, 'Nothing'],
      [1, seen.build, 'Nothing'],
    ],
  );
});

test('X2: mounts that hold the running build and were never recorded are recorded by the next open, which does not claim to know what they replaced', async () => {
  const directory = tempDirectory('self-unrecorded');
  const first = await openAs(host, directory);
  await first.opened.workspace.terminate();
  // As a kill between giving a new workspace its mounts and recording that leaves the session.
  const database = new DatabaseSync(join(directory, 'session.sqlite'));
  database.exec("DELETE FROM events WHERE actor = 'self'");
  database.close();
  assert.deepEqual(selfLog(directory), []);

  const second = await openAs(host, directory);
  let seen: Seen;
  try {
    seen = await manifestSeen(second.opened);
  } finally {
    await second.opened.workspace.terminate();
  }
  assert.deepEqual(second.told, []);
  const recorded = selfLog(directory);
  assert.deepEqual(recorded, [
    { kind: 'self_installed', seq: 0, at: recorded[0]!.at, build: seen.build, replaced: { kind: 'Unknown' } },
  ]);
});

test('X2: a manifest in /self that is not the running build\'s is replaced with it, also when the last build on record is the running one', async () => {
  const directory = tempDirectory('self-manifest-altered');
  const first = await openAs(host, directory);
  let seen: Seen;
  try {
    seen = await manifestSeen(first.opened);
    await tamper(first.opened, { kind: 'Write', layer: mainState(first.opened).layer, path: path('/self/manifest.json'), content: textPayload('not a manifest'), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } }, 'Written');
  } finally {
    await first.opened.workspace.terminate();
  }

  const second = await openAs(host, directory);
  try {
    assert.deepEqual(await manifestSeen(second.opened), seen);
  } finally {
    await second.opened.workspace.terminate();
  }
  assert.equal(second.told.length, 2);
  assert.match(second.told[0]!, /^self: replacing \/self and \/tools of a build whose manifest cannot be read with those of build /);
  const recorded = selfLog(directory);
  assert.deepEqual(recorded.slice(1), [{ kind: 'self_installed', seq: 1, at: recorded[1]!.at, build: seen.build, replaced: { kind: 'UnreadableManifest' } }]);
});

test('X2: a record that gives the wrong hash for the manifest of the running build stops the open, and nothing is replaced', async () => {
  const directory = tempDirectory('self-record-wrong');
  const first = await openAs(host, directory);
  let seen: Seen;
  try {
    seen = await manifestSeen(first.opened);
  } finally {
    await first.opened.workspace.terminate();
  }
  const wrong = hashText('some other file');
  const database = new DatabaseSync(join(directory, 'session.sqlite'));
  const changed = database.prepare("UPDATE events SET body = replace(body, ?, ?) WHERE actor = 'self'").run(seen.build.stored, wrong);
  database.close();
  assert.equal(changed.changes, 1);
  assert.equal(selfLog(directory)[0]!.build.stored, wrong);

  const refusal = new RegExp(`log of self: the last event gives ${wrong} as the hash of /self/manifest\\.json for the running build \\(.*\\), which is not the hash of that build's manifest`);
  await assert.rejects(openAs(host, directory), refusal);
  await assert.rejects(openAs(host, directory), refusal);
  assert.equal(selfLog(directory).length, 1);
});

/** What the agent does under the earlier build. A scripted reply is chosen by how many came before it, so a later script starts with these. */
const EARLIER_WORK = [
  reply(call('c1', 'write_file', { path: 'a.txt', content: 'one' })),
  // Seals the base layer, the one that holds `/self`, and puts the agent in a new layer on top of it.
  reply(call('c2', 'snapshot', { label: 'checkpoint' })),
  reply(call('c3', 'write_file', { path: 'b.txt', content: 'two' })),
  reply(say('Written.')),
];

/**
 * A session an earlier build made and worked in: its `/self` and `/tools`
 * differ from the running build's in the manifest, in a file both have, and
 * in files only the earlier build had; and the agent's own work lies in a
 * layer above the one that holds them.
 */
async function sessionOfEarlierBuild(directory: string): Promise<SelfManifest> {
  const scripted = scriptedProvider('anthropic', EARLIER_WORK);
  const { opened, told } = await openAs(earlier, directory, scripted.provider);
  try {
    const layer = mainState(opened).layer;
    await tamper(opened, { kind: 'Write', layer, path: path('/self/docs/DESIGN.md'), content: textPayload('The design as it was.'), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } }, 'Written');
    await tamper(opened, { kind: 'Write', layer, path: path('/self/src/agent/core/src/removed-since.ts'), content: textPayload('export {};'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }, 'Written');
    await tamper(opened, { kind: 'Write', layer, path: path('/tools/removed-since.d.ts'), content: textPayload('export {};'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }, 'Written');
    opened.session.send('Write two files.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    assert.notEqual(mainState(opened).layer, layer, 'the snapshot left the agent in a layer above the base');
    assert.deepEqual(told, []);
    const { manifest } = await manifestSeen(opened);
    assert.equal(manifest.identity.commit, EARLIER_COMMIT);
    return manifest;
  } finally {
    await opened.workspace.terminate();
  }
}

const design = readFileSync(fileURLToPath(new URL('../../../../docs/DESIGN.md', import.meta.url)), 'utf8');

/** Opens the session as the running build and checks that it holds that build's mounts, whole, and the agent's work. */
async function opensWithRunningBuild(directory: string, was: SelfManifest): Promise<{ readonly told: string[]; readonly manifest: SelfManifest; readonly build: BuildRef }> {
  const scripted = scriptedProvider('anthropic', [...EARLIER_WORK, reply(call('r1', 'read_file', { path: '/self/docs/DESIGN.md', limit: 1 }), call('r2', 'write_file', { path: '/self/x', content: 'no' })), reply(say('Read.'))]);
  const { opened, told } = await openAs(host, directory, scripted.provider);
  try {
    const seen = await manifestSeen(opened);
    assert.notEqual(seen.manifest.identity.commit, was.identity.commit);
    assert.equal(await readFile(opened, '/self/docs/DESIGN.md'), design);
    assert.ok(await missing(opened, '/self/src/agent/core/src/removed-since.ts'), 'a source file only the earlier build had is gone');
    assert.ok(await missing(opened, '/tools/removed-since.d.ts'), 'a stub only the earlier build had is gone');
    assert.match(await readFile(opened, '/self/src/agent/core/src/control/policy.ts'), /Policy evaluation \(O1\)/);
    assert.equal(await readFile(opened, '/workspace/a.txt'), 'one', "the agent's own work in the base layer is untouched");
    assert.equal(await readFile(opened, '/workspace/b.txt'), 'two', 'and so is its work in the layer above');

    // The agent goes on in its own layer, reads the new mount, and still cannot write to it.
    opened.session.send('Read the design.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const results = toolResults(scripted.requests.at(-1)!.items);
    assert.ok(results.at(-2)!.startsWith(`Ok: ${design.split('\n')[0]}`), results.at(-2));
    assert.match(results.at(-1)!, /^Error: denied: \/self\/x is on a read-only mount/);
    return { told, manifest: seen.manifest, build: seen.build };
  } finally {
    await opened.workspace.terminate();
  }
}

function recordOf(seq: number, at: number, now: { readonly build: BuildRef }, was: SelfManifest): object {
  return {
    kind: 'self_installed',
    seq,
    at,
    build: now.build,
    replaced: { kind: 'Build', identity: was.identity, source: was.source.hash },
  };
}

test("X2: another build's /self and /tools are replaced with the running build's, and the replacement is recorded once", async () => {
  const directory = tempDirectory('self-upgrade');
  const was = await sessionOfEarlierBuild(directory);
  const before = selfLog(directory);
  assert.equal(before.length, 1);
  assert.equal(before[0]!.build.identity.commit, EARLIER_COMMIT);

  const now = await opensWithRunningBuild(directory, was);
  assert.equal(now.told.length, 2);
  const source = was.source.hash.slice(0, 12);
  assert.match(
    now.told[0]!,
    new RegExp(`^self: replacing /self and /tools of build .* at commit ${EARLIER_COMMIT.slice(0, 12)} with source ${source} on ${host.name} with those of build .* at commit ${now.manifest.identity.commit.slice(0, 12)} with source ${source} on ${host.name}$`),
  );
  assert.match(now.told[1]!, /^self: \/self and \/tools now hold build /);
  const after = selfLog(directory);
  assert.deepEqual(after.slice(0, 1), before);
  assert.deepEqual(after.slice(1), [recordOf(1, after[1]!.at, now, was)]);

  // Opened once more, it is the same build's: nothing is replaced and nothing recorded.
  const again = await openAs(host, directory);
  await again.opened.workspace.terminate();
  assert.deepEqual(again.told, []);
  assert.deepEqual(selfLog(directory), after);
});

/** Opens the session as the running build in another process, which kills itself at `dieAt`. Returns what it told the operator. */
function openUntilKilled(directory: string, dieAt: 'replacing' | 'replaced'): string[] {
  const configFile = join(directory, 'config.json');
  writeFileSync(configFile, config);
  // This process opened the session to make it; it is handed on, as the end of a process would hand it on.
  letGoOfSessionDirectory(directory);
  const started = agentProcess(driver, [directory, configFile, dieAt], directory, configFile);
  const result = spawnSync(started.command, started.args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.signal, 'SIGKILL', `the driver should die by SIGKILL at ${dieAt}; stderr: ${result.stderr}`);
  return result.stderr.split('\n').filter((line) => line.startsWith('self: '));
}

test('X2: killed before /self is replaced, the session still holds the earlier build, and the next open replaces and records it', async () => {
  const directory = tempDirectory('self-kill-before');
  const was = await sessionOfEarlierBuild(directory);
  const before = selfLog(directory);

  const told = openUntilKilled(directory, 'replacing');
  assert.equal(told.length, 1, 'it died before the workspace was asked for anything');
  assert.deepEqual(selfLog(directory), before, 'nothing was recorded, because nothing happened');

  const now = await opensWithRunningBuild(directory, was);
  assert.equal(now.told.length, 2, 'the earlier build was still there to be replaced');
  const after = selfLog(directory);
  assert.deepEqual(after, [...before, recordOf(1, after[1]!.at, now, was)]);
});

test('X2: killed after /self is replaced and before that is recorded, the session holds the running build whole, and the next open records it', async () => {
  const directory = tempDirectory('self-kill-after');
  const was = await sessionOfEarlierBuild(directory);
  const before = selfLog(directory);

  const told = openUntilKilled(directory, 'replaced');
  assert.equal(told.length, 2);
  assert.deepEqual(selfLog(directory), before, 'the workspace was changed and the process died before it could say so');

  const now = await opensWithRunningBuild(directory, was);
  assert.deepEqual(now.told, [], 'nothing was left to replace');
  const after = selfLog(directory);
  // The record names what was replaced from the log's own last entry: the earlier manifest is no longer there to be read.
  assert.deepEqual(after, [...before, recordOf(1, after[1]!.at, now, was)]);
});
