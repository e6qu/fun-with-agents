// The git tools against github.com (design 7.5, 24.1). Opt-in, run by
// `pnpm run test:git-live`: these tests need the network, and fail, not skip,
// without it.
//
// The agent runs as it does on the Node host: its network is the runtime's
// own `fetch` (through HTTPS_PROXY, if one is set: the script passes
// --use-env-proxy), under the real egress proxy. What it wrote is compared with what real
// git fetches of the same commit. Repositories are named by tag, or by a branch
// that has not moved in years, so that the pack sizes these tests rely on hold.
// Nothing is ever pushed: every push here is one GitHub must refuse.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { call, reply, say, scriptedProvider } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { gitWith, listedAfter, networkGitConfig, placesHolding, shippedLimits, writtenTree } from '../test/git-network.ts';
import type { GitConfigOptions, Rule } from '../test/git-network.ts';
import { log, open, readFile, settled, toolResults } from '../test/support.ts';
import type { Opened } from '../test/support.ts';

const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };
const MODEL_KEY = 'sk-ant-test-4f9c2e7a1b8d';
const HELLO = '/octocat/Hello-World.git';

function rule(host: string, repository: string): Rule {
  return { id: `${host}${repository}`, host, methods: ['GET', 'POST'], pathPrefix: `${repository}/` };
}

function temp(name: string): string {
  return mkdtempSync(join(tmpdir(), `fwa-${name}-`));
}

before(async () => {
  // One clear failure, rather than one per test, when github.com cannot be reached.
  try {
    const answer = await fetch(`https://github.com${HELLO}/info/refs?service=git-upload-pack`, { headers: { 'git-protocol': 'version=2' } });
    await answer.body?.cancel();
    if (answer.status !== 200) throw new Error(`github.com answered ${String(answer.status)}`);
  } catch (cause) {
    throw new Error(
      `test:git-live needs https://github.com and could not reach it (${cause instanceof Error ? cause.message : String(cause)}). These tests do not skip: run them where github.com can be reached. Behind a proxy, Node's fetch uses HTTPS_PROXY only with --use-env-proxy, which the script passes`,
    );
  }
});

interface RealCommit {
  readonly commit: string;
  readonly tree: string;
  /** `git ls-tree -r` of the commit, files and links only. */
  readonly blobs: readonly string[];
  readonly submodules: readonly string[];
  /** The submodules' `ls-tree` lines: the agent leaves them out, so git's tree of its files needs them added. */
  readonly submoduleEntries: readonly string[];
}

/** What real git fetches of `ref`, shallow, through the same network; git's own check of it passes. */
function realGit(remote: string, ref: string): RealCommit {
  const bare = temp('git-live-real');
  gitWith('git', bare, ['init', '--quiet', '--bare']);
  gitWith('git', bare, ['fetch', '--quiet', '--depth=1', remote, `${ref}:refs/fetched`]);
  gitWith('git', bare, ['fsck', '--strict', '--no-dangling']);
  const commit = gitWith('git', bare, ['rev-parse', 'refs/fetched^{commit}']);
  const entries = gitWith('git', bare, ['ls-tree', '-r', '-z', commit]).split('\0').filter((entry) => entry !== '');
  const submoduleEntries = entries.filter((entry) => entry.startsWith('160000 '));
  return {
    commit,
    tree: gitWith('git', bare, ['rev-parse', `${commit}^{tree}`]),
    blobs: entries.filter((entry) => !entry.startsWith('160000 ')),
    submodules: submoduleEntries.map((entry) => entry.slice(entry.indexOf('\t') + 1)),
    submoduleEntries,
  };
}

/** Checks that the directory holds exactly the commit's files, and that git builds the commit's own tree from them. */
async function sameAsGit(opened: Opened, directory: string, result: string, real: RealCommit): Promise<void> {
  const links = listedAfter(result, 'Symbolic links, written as files that hold their target: ');
  const submodules = listedAfter(result, 'Submodules, not fetched and left as empty directories: ');
  const written = await writtenTree(opened, directory, links);
  assert.deepEqual(written.blobs, real.blobs);
  assert.deepEqual(submodules, real.submodules);
  assert.deepEqual(written.emptyDirectories, [...real.submodules].sort());
  // git's tree of the agent's files, with the submodules the agent leaves out, is the commit's.
  const index = temp('git-live-tree');
  gitWith('git', index, ['init', '--quiet']);
  gitWith('git', index, ['update-index', '--add', '--index-info'], new TextEncoder().encode(`${[...written.blobs, ...real.submoduleEntries].join('\n')}\n`));
  assert.equal(gitWith('git', index, ['write-tree', '--missing-ok']), real.tree);
}

interface Run {
  readonly opened: Opened;
  readonly modelRequests: unknown;
  /** Each scripted call's result, as `Ok: ...` or `Error: ...`, by its id. */
  readonly results: ReadonlyMap<string, string>;
  /** How long each call took, from its call to its result in the log, in ms. */
  readonly took: ReadonlyMap<string, number>;
}

/** A session in `directory` that makes the given calls, one reply each, over the network of this process. */
async function run(directory: string, calls: readonly ScriptedReply[], options: GitConfigOptions, environment: { readonly [name: string]: string } = {}): Promise<Run> {
  const scripted = scriptedProvider('anthropic', [...calls, reply(say('Done.'))]);
  const opened = await open(directory, networkGitConfig(options), scripted.provider, globalThis.fetch, { ANTHROPIC_API_KEY: MODEL_KEY, ...environment });
  opened.session.send('Do it.', 'Next');
  const state = await settled(opened, 300_000).catch(async (cause: unknown) => {
    await opened.workspace.terminate();
    throw cause;
  });
  if (state.phase.kind !== 'Stopped' || state.phase.reason.kind !== 'Completed') {
    await opened.workspace.terminate();
    assert.deepEqual(state.phase, COMPLETED);
  }
  const results = new Map<string, string>();
  for (const request of scripted.requests) {
    for (const item of request.items) {
      if (item.kind !== 'ToolResults') continue;
      const texts = toolResults([item]);
      item.results.forEach((result, at) => results.set(result.call, texts[at] ?? ''));
    }
  }
  const took = new Map<string, number>();
  const events = log(opened);
  for (const event of events) {
    if (event.kind !== 'tool_result' || event.ref.kind !== 'Model') continue;
    const id = event.ref.call;
    const called = events.find((other) => other.kind === 'tool_call' && other.ref.kind === 'Model' && other.ref.call === id);
    if (called !== undefined) took.set(id, event.at - called.at);
  }
  return { opened, modelRequests: scripted.requests, results, took };
}

function resultOf(ran: Run, id: string): string {
  const result = ran.results.get(id);
  assert.ok(result !== undefined, `no result for ${id}`);
  return result;
}

function records(opened: Opened): readonly { readonly method: string; readonly host: string; readonly path: string; readonly status: string; readonly secret: string; readonly responseBytes: number }[] {
  return log(opened).flatMap((event) =>
    event.kind === 'egress_request'
      ? [
          {
            method: event.record.method,
            host: event.record.host,
            path: event.record.path,
            status: event.record.disposition.kind === 'Sent' ? String(event.record.disposition.status) : event.record.disposition.kind,
            secret: event.record.secret.kind,
            responseBytes: event.record.responseBytes,
          },
        ]
      : [],
  );
}

test('7.5 live: a small, a medium and a near-limit repository are fetched from github.com, each the same tree as real git fetches, well inside the deadline', { timeout: 900_000 }, async () => {
  const limits = shippedLimits();
  const cases = [
    { name: 'small', path: HELLO, ref: { kind: 'Branch', name: 'master' }, gitRef: 'refs/heads/master', packBelow: 10_000 },
    { name: 'medium', path: '/jquery/jquery.git', ref: { kind: 'Tag', name: '3.7.1' }, gitRef: 'refs/tags/3.7.1', packBelow: 3_000_000 },
    // About 8.4 MB against the shipped 10 MB, with a submodule, an annotated tag and 3,522 files.
    { name: 'near-limit', path: '/git/git.git', ref: { kind: 'Tag', name: 'v2.20.0' }, gitRef: 'refs/tags/v2.20.0', packBelow: limits.maxPackBytes },
  ];
  for (const each of cases) {
    const remote = `https://github.com${each.path}`;
    const real = realGit(remote, each.gitRef);
    const ran = await run(temp(`git-live-${each.name}`), [reply(call('c1', 'git_fetch', { remote, ref: each.ref, directory: 'fetched' }))], { rules: [rule('github.com', each.path)] });
    try {
      const result = resultOf(ran, 'c1');
      const ms = ran.took.get('c1') ?? Number.NaN;
      const sent = records(ran.opened);
      const received = sent.reduce((sum, record) => sum + record.responseBytes, 0);
      console.log(`${each.name}: ${result.split('\n')[0] ?? ''} (${String(received)} bytes received in ${String(ms)} ms)`);
      assert.match(result, new RegExp(`^Ok: Fetched .* of ${remote} into /workspace/fetched: commit ${real.commit}, ${String(real.blobs.length)} files\\.`));
      assert.ok(received < each.packBelow, `${each.name}: ${String(received)} bytes`);
      assert.ok(ms < limits.runTool / 2, `${each.name} took ${String(ms)} ms`);
      // Three requests, none with a credential: the capabilities, the ref, the pack.
      assert.deepEqual(
        sent.map((record) => `${record.method} ${record.path} ${record.status} ${record.secret}`),
        [`GET ${each.path}/info/refs 200 NoSecret`, `POST ${each.path}/git-upload-pack 200 NoSecret`, `POST ${each.path}/git-upload-pack 200 NoSecret`],
      );
      await sameAsGit(ran.opened, '/workspace/fetched', result, real);
    } finally {
      await ran.opened.workspace.terminate();
    }
  }
});

test('7.5 live: an older and then a newer tag of one repository are fetched into one session, each its own tree, with three generations of history asked for', { timeout: 600_000 }, async () => {
  const remote = 'https://github.com/jquery/jquery.git';
  const older = realGit(remote, 'refs/tags/3.7.0');
  const newer = realGit(remote, 'refs/tags/3.7.1');
  assert.notEqual(older.tree, newer.tree);
  const ran = await run(
    temp('git-live-two'),
    [reply(call('c1', 'git_fetch', { remote, ref: { kind: 'Tag', name: '3.7.0' }, directory: 'older' })), reply(call('c2', 'git_fetch', { remote, ref: { kind: 'Tag', name: '3.7.1' }, directory: 'newer' }))],
    // A deeper fetch: the answer has a shallow section, and more than one commit.
    { rules: [rule('github.com', '/jquery/jquery.git')], fetchDepth: 3 },
  );
  try {
    await sameAsGit(ran.opened, '/workspace/older', resultOf(ran, 'c1'), older);
    await sameAsGit(ran.opened, '/workspace/newer', resultOf(ran, 'c2'), newer);
  } finally {
    await ran.opened.workspace.terminate();
  }
});

test('7.5 live: a pack over the shipped limit fails loudly and leaves no directory; a missing repository and a redirect are failures that say what happened', { timeout: 600_000 }, async () => {
  const missing = '/octocat/no-such-repository-of-fwa.git';
  const ran = await run(
    temp('git-live-failures'),
    [
      // About 12 MB against the shipped 10 MB.
      reply(call('c1', 'git_fetch', { remote: 'https://github.com/git/git.git', ref: { kind: 'Tag', name: 'v2.47.0' }, directory: 'large' })),
      reply(call('c2', 'git_fetch', { remote: `https://github.com${missing}`, ref: { kind: 'Branch', name: 'main' }, directory: 'missing' })),
      // www.github.com answers every request with a 301 to github.com, which the rules allow too.
      reply(call('c3', 'git_fetch', { remote: `https://www.github.com${HELLO}`, ref: { kind: 'Branch', name: 'master' }, directory: 'moved' })),
    ],
    { rules: [rule('github.com', '/git/git.git'), rule('github.com', missing), rule('www.github.com', HELLO), rule('github.com', HELLO)] },
  );
  try {
    assert.equal(resultOf(ran, 'c1'), `Error: ResponseTooLarge: the remote's answer is larger than the limit of ${String(shippedLimits().maxPackBytes)} bytes`);
    // GitHub answers 401 for a repository it does not show, so that whether it exists is not told.
    assert.match(resultOf(ran, 'c2'), /^Error: HttpStatus: the remote answered 401 to the request for its capabilities.*The repository may not exist, or the credential may be missing or wrong/);
    assert.equal(
      resultOf(ran, 'c3'),
      `Error: Redirected: the remote answered the request for its capabilities with a redirect (301) to https://github.com${HELLO}/info/refs?service=git-upload-pack. No redirect is followed: if the repository has moved to https://github.com${HELLO}, give that as the remote`,
    );
    for (const directory of ['large', 'missing', 'moved']) await assert.rejects(readFile(ran.opened, `/workspace/${directory}`));
    // The redirect was answered, not followed, though the rules allow where it leads.
    assert.deepEqual(
      records(ran.opened)
        .filter((record) => record.path.startsWith(HELLO))
        .map((record) => `${record.method} ${record.host}${record.path} ${record.status}`),
      [`GET www.github.com${HELLO}/info/refs 301`],
    );
  } finally {
    await ran.opened.workspace.terminate();
  }
});

test("7.5, E7 live: a push with no credential, and one with a wrong credential, fail with GitHub's refusal; the wrong one is nowhere the agent or the disk can see", { timeout: 600_000 }, async () => {
  const remote = `https://github.com${HELLO}`;
  const branch = `fwa-live-${randomBytes(4).toString('hex')}`;
  const directory = temp('git-live-push');
  const rules = [rule('github.com', HELLO)];
  const firstCalls = [
    reply(call('c1', 'git_fetch', { remote, ref: { kind: 'Branch', name: 'master' }, directory: 'hello' })),
    reply(call('c2', 'write_file', { path: 'hello/fwa.txt', content: 'never pushed\n' })),
    reply(call('c3', 'git_push', { directory: 'hello', branch, message: 'Refused' })),
  ];
  const first = await run(directory, firstCalls, { rules });
  const sentFirst = records(first.opened).length;
  try {
    assert.match(resultOf(first, 'c1'), /^Ok: Fetched branch master/);
    // GitHub answers 401 to a push with no credential; a proxy in front of this machine may refuse it first, with 403.
    assert.match(resultOf(first, 'c3'), /^Error: HttpStatus: the remote answered (401|403) to the request for its branches.*the credential for this host is attached by the egress proxy/);
  } finally {
    await first.opened.workspace.terminate();
  }

  // The same session, opened again with a credential bound for github.com, of GitHub's shape, that GitHub does not know.
  const wrong = `ghp_${randomBytes(18).toString('hex')}`;
  const second = await run(
    directory,
    // The script goes on from where the first turn ended.
    [...firstCalls, reply(say('Done.')), reply(call('d1', 'git_push', { directory: 'hello', branch, message: 'Refused' })), reply(call('d2', 'git_fetch', { remote, ref: { kind: 'Branch', name: 'master' }, directory: 'again' }))],
    { rules, binding: { host: 'github.com', variable: 'GIT_TOKEN' } },
    { GIT_TOKEN: wrong },
  );
  try {
    // GitHub refuses a wrong credential even for a public repository's read, and says so.
    for (const id of ['d1', 'd2']) {
      assert.match(resultOf(second, id), /^Error: HttpStatus: the remote answered 401 to the request for its (branches|capabilities) \(it said: "Invalid username or token\. Password authentication is not supported for Git operations\.\s*"\)/);
    }
    const sent = records(second.opened).slice(sentFirst);
    assert.ok(sent.length > 0 && sent.every((record) => record.secret === 'Attached'), 'the proxy attached the credential to every request');
    for (const hidden of [wrong, Buffer.from(`agent:${wrong}`).toString('base64')]) assert.deepEqual(placesHolding(second.opened, second.modelRequests, hidden), []);
  } finally {
    await second.opened.workspace.terminate();
  }
  // Nothing arrived.
  assert.equal(gitWith('git', directory, ['ls-remote', remote, `refs/heads/${branch}`]), '');
});
