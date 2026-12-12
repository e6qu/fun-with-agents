// The git tools against real git servers (design 7.5, 24.1): `git
// http-backend` from each release pinned in `scripts/git-servers.json` (the
// git of Ubuntu 24.04 and a newer one), built by `scripts/fetch-git.sh`. Opt-in,
// run by `pnpm run test:git-server`: it needs those builds, which take minutes
// to make, and fails without them.
//
// The agent fetches with protocol version 2 and pushes with the one protocol
// receive-pack has; what it pushed is checked by the server's own git. The
// server's answers to a wrong or missing credential and its redirects are
// failures that say what happened. A pack near the limit is sent through a
// throttle, to find what the tool deadline allows.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { call, reply, say, scriptedProvider } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { gitWith, listedAfter, networkGitConfig, shippedLimits, writtenTree } from '../test/git-network.ts';
import type { GitConfigOptions } from '../test/git-network.ts';
import { log, open, readFile, settled, toolResults } from '../test/support.ts';
import type { Opened } from '../test/support.ts';
import { PINNED_VERSIONS, httpBackend, networkTo, pinnedGit, throttle } from './http-backend.ts';
import type { Backend, BackendOptions } from './http-backend.ts';

const HOST = 'git.fixture.example';
const REPO = '/team/project.git';
const REMOTE = `https://${HOST}${REPO}`;
const MAIN = { kind: 'Branch', name: 'main' };
const TOKEN = 'fixture-token-6d1f0c';
const AUTHORIZATION = `Basic ${Buffer.from(`agent:${TOKEN}`).toString('base64')}`;
const MODEL_KEY = 'sk-ant-test-4f9c2e7a1b8d';
const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };
const RULES = [{ id: 'git', host: HOST, methods: ['GET', 'POST'], pathPrefix: '/' }];

function temp(name: string): string {
  return mkdtempSync(join(tmpdir(), `fwa-${name}-`));
}

/** A bare repository at `<root>/team/project.git`, made by `git` from the files given, on branch main. */
function repository(git: string, files: { readonly [path: string]: string | Uint8Array }, links: { readonly [path: string]: string } = {}, executable: readonly string[] = []): { readonly root: string; readonly bare: string; readonly tip: string } {
  const work = temp('git-server-work');
  gitWith(git, work, ['init', '--quiet', '--initial-branch=main']);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  for (const path of executable) chmodSync(join(work, path), 0o755);
  for (const [path, target] of Object.entries(links)) symlinkSync(target, join(work, path));
  gitWith(git, work, ['add', '--all']);
  gitWith(git, work, ['commit', '--quiet', '-m', 'first']);
  writeFileSync(join(work, 'README.md'), '# Project\n\nSecond.\n');
  gitWith(git, work, ['commit', '--quiet', '-am', 'second']);
  gitWith(git, work, ['tag', '-a', '-m', 'one', 'v1']);
  const root = temp('git-server-root');
  const bare = join(root, REPO);
  gitWith(git, root, ['clone', '--quiet', '--bare', work, bare]);
  return { root, bare, tip: gitWith(git, bare, ['rev-parse', 'refs/heads/main']) };
}

function project(git: string): { readonly root: string; readonly bare: string; readonly tip: string } {
  return repository(git, { 'README.md': '# Project\n', 'src/main.txt': 'main\n', 'run.sh': '#!/bin/sh\necho run\n', 'docs/deep/note.md': 'deep\n' }, { 'link-to-main': 'src/main.txt' }, ['run.sh']);
}

/** The server's tree of a commit, as `ls-tree -r` lines, and its tree id. */
function serverTree(git: string, bare: string, commit: string): { readonly blobs: readonly string[]; readonly tree: string } {
  return { blobs: gitWith(git, bare, ['ls-tree', '-r', '-z', commit]).split('\0').filter((entry) => entry !== ''), tree: gitWith(git, bare, ['rev-parse', `${commit}^{tree}`]) };
}

/** The directory holds exactly the commit's files, and `git` builds the commit's own tree from them. */
async function sameAsServer(opened: Opened, directory: string, result: string, git: string, bare: string, commit: string): Promise<void> {
  const real = serverTree(git, bare, commit);
  const written = await writtenTree(opened, directory, listedAfter(result, 'Symbolic links, written as files that hold their target: '));
  assert.deepEqual(written.blobs, real.blobs);
  const index = temp('git-server-tree');
  gitWith(git, index, ['init', '--quiet']);
  gitWith(git, index, ['update-index', '--add', '--index-info'], new TextEncoder().encode(`${written.blobs.join('\n')}\n`));
  assert.equal(gitWith(git, index, ['write-tree', '--missing-ok']), real.tree);
}

interface Run {
  readonly opened: Opened;
  readonly results: ReadonlyMap<string, string>;
  readonly took: ReadonlyMap<string, number>;
}

/** A session that makes the given calls, one reply each, over `network`. The caller terminates its workspace. */
async function run(calls: readonly ScriptedReply[], options: GitConfigOptions, network: typeof fetch, environment: { readonly [name: string]: string } = {}): Promise<Run> {
  const scripted = scriptedProvider('anthropic', [...calls, reply(say('Done.'))]);
  const opened = await open(temp('git-server-session'), networkGitConfig(options), scripted.provider, network, { ANTHROPIC_API_KEY: MODEL_KEY, ...environment });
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
    if ((event.kind !== 'tool_result' && event.kind !== 'tool_outcome_unknown') || event.ref.kind !== 'Model') continue;
    const id = event.ref.call;
    const called = events.find((other) => other.kind === 'tool_call' && other.ref.kind === 'Model' && other.ref.call === id);
    if (called !== undefined) took.set(id, event.at - called.at);
  }
  return { opened, results, took };
}

function resultOf(ran: Run, id: string): string {
  const result = ran.results.get(id);
  assert.ok(result !== undefined, `no result for ${id}`);
  return result;
}

/** Runs `body` with a backend, closing it after. */
async function serving<T>(options: BackendOptions, body: (backend: Backend, network: typeof fetch) => Promise<T>): Promise<T> {
  const backend = await httpBackend(options);
  try {
    return await body(backend, networkTo(HOST, () => backend.origin));
  } finally {
    await backend.close();
  }
}

for (const version of PINNED_VERSIONS) {
  test(`7.5, 24.1 git ${version}: the agent fetches with protocol version 2, pushes a new branch and then moves it, and the server's git finds every push sound; a deeper fetch reads the push back`, { timeout: 300_000 }, async () => {
    const git = pinnedGit(version);
    assert.equal(gitWith(git, tmpdir(), ['--version']), `git version ${version}`);
    const { root, bare, tip } = project(git);
    await serving({ git, root, authorization: AUTHORIZATION }, async (backend, network) => {
      const ran = await run(
        [
          reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' })),
          reply(call('r1', 'read_file', { path: 'project/README.md' })),
          reply(call('c2', 'write_file', { path: 'project/README.md', content: '# Project\n\nEdited by the agent.\n' }), call('c3', 'write_file', { path: 'project/docs/new.md', content: 'new\n' })),
          reply(call('c4', 'git_push', { directory: 'project', branch: 'agent/edit', message: 'Edit the README' })),
          reply(call('c5', 'write_file', { path: 'project/docs/new.md', content: 'newer\n' })),
          reply(call('c6', 'git_push', { directory: 'project', branch: 'agent/edit', message: 'Edit again' })),
          reply(call('c7', 'git_fetch', { remote: REMOTE, ref: { kind: 'Branch', name: 'agent/edit' }, directory: 'back' })),
          reply(call('c8', 'git_fetch', { remote: REMOTE, ref: { kind: 'Tag', name: 'v1' }, directory: 'tagged' })),
        ],
        { rules: RULES, binding: { host: HOST, variable: 'GIT_TOKEN' }, fetchDepth: 2 },
        network,
        { GIT_TOKEN: TOKEN },
      );
      try {
        const fetched = resultOf(ran, 'c1');
        assert.match(fetched, new RegExp(`^Ok: Fetched branch main of ${REMOTE} into /workspace/project: commit ${tip}, 5 files\\.`));

        const first = /^Ok: Pushed commit ([0-9a-f]{40}) to branch agent\/edit of /.exec(resultOf(ran, 'c4'));
        const second = /^Ok: Pushed commit ([0-9a-f]{40}) to branch agent\/edit of /.exec(resultOf(ran, 'c6'));
        assert.ok(first !== null && second !== null, `${resultOf(ran, 'c4')}\n${resultOf(ran, 'c6')}`);
        gitWith(git, bare, ['fsck', '--strict', '--no-dangling']);
        assert.deepEqual(gitWith(git, bare, ['log', '--format=%H', 'agent/edit']).split('\n'), [second[1], first[1], tip, gitWith(git, bare, ['rev-parse', `${tip}^`])]);
        assert.equal(gitWith(git, bare, ['show', 'agent/edit:docs/new.md']), 'newer');
        assert.equal(gitWith(git, bare, ['diff', '--name-status', tip, 'agent/edit']), 'M\tREADME.md\nA\tdocs/new.md');
        assert.equal(gitWith(git, bare, ['rev-parse', 'refs/heads/main']), tip);

        // The directory holds what was pushed last. Fetched again, two generations deep, it is the same.
        await sameAsServer(ran.opened, '/workspace/project', fetched, git, bare, second[1] ?? '');
        await sameAsServer(ran.opened, '/workspace/back', resultOf(ran, 'c7'), git, bare, second[1] ?? '');
        // An annotated tag is fetched as the commit it names.
        await sameAsServer(ran.opened, '/workspace/tagged', resultOf(ran, 'c8'), git, bare, tip);

        // Every fetch asked for version 2, and the server answered in it; a push asks for no version.
        for (const each of backend.served) {
          assert.equal(each.authorization, AUTHORIZATION);
          assert.equal(each.status, 200, `${each.method} ${each.path}`);
          assert.equal(each.gitProtocol, `${each.path}${each.query}`.includes('receive-pack') ? undefined : 'version=2', `${each.method} ${each.path}${each.query}`);
        }
        assert.equal(backend.served.filter((each) => each.path === `${REPO}/git-receive-pack`).length, 2);
      } finally {
        await ran.opened.workspace.terminate();
      }
    });
  });

  test(`7.5 git ${version}: a server that answers in protocol version 0, a wrong or missing credential, and a push the server refuses are each failures that say what happened`, { timeout: 300_000 }, async () => {
    const git = pinnedGit(version);
    const { root, tip } = project(git);
    // A front that drops Git-Protocol: the server answers in version 0, which this tool does not fetch with.
    await serving({ git, root, dropProtocol: true }, async (_backend, network) => {
      const ran = await run([reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'old' }))], { rules: RULES }, network);
      try {
        assert.equal(resultOf(ran, 'c1'), 'Error: ProtocolError: the remote does not speak git protocol version 2, which is the only one this tool fetches with');
        await assert.rejects(readFile(ran.opened, '/workspace/old'));
      } finally {
        await ran.opened.workspace.terminate();
      }
    });
    // A server that wants a credential: a wrong one, and none.
    await serving({ git, root, authorization: AUTHORIZATION }, async (backend, network) => {
      const wrong = await run([reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'wrong' }))], { rules: RULES, binding: { host: HOST, variable: 'GIT_TOKEN' } }, network, { GIT_TOKEN: 'not-the-token' });
      const missing = await run([reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'missing' }))], { rules: RULES }, network);
      try {
        const refused =
          'Error: HttpStatus: the remote answered 401 to the request for its capabilities (it said: "Authentication required for this repository."). The repository may not exist, or the credential may be missing or wrong: the credential for this host is attached by the egress proxy, from its rules';
        assert.equal(resultOf(wrong, 'c1'), refused);
        assert.equal(resultOf(missing, 'c1'), refused);
        assert.deepEqual(
          backend.served.map((each) => [each.status, each.authorization]),
          [
            [401, `Basic ${Buffer.from('agent:not-the-token').toString('base64')}`],
            [401, undefined],
          ],
        );
      } finally {
        await wrong.opened.workspace.terminate();
        await missing.opened.workspace.terminate();
      }
    });
    // A server open for reading, where a push is made as no user: http-backend itself refuses it.
    await serving({ git, root }, async (backend, network) => {
      const ran = await run(
        [
          reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' })),
          reply(call('r1', 'read_file', { path: 'project/README.md' })),
          reply(call('c2', 'write_file', { path: 'project/refused.txt', content: 'refused\n' })),
          reply(call('c3', 'git_push', { directory: 'project', branch: 'agent/refused', message: 'Refused' })),
        ],
        { rules: RULES },
        network,
      );
      try {
        assert.match(resultOf(ran, 'c1'), new RegExp(`^Ok: Fetched branch main of ${REMOTE} into /workspace/project: commit ${tip}`));
        assert.match(resultOf(ran, 'c3'), /^Error: HttpStatus: the remote answered 403 to the request for its branches\./);
        assert.deepEqual(backend.served.at(-1)?.status, 403);
      } finally {
        await ran.opened.workspace.terminate();
      }
    });
  });

  test(`7.5, 24.2 git ${version}: a server's redirect, of the first request or of a later one, is not followed but is a failure that says where it leads`, { timeout: 300_000 }, async () => {
    const git = pinnedGit(version);
    const { root } = project(git);
    // The repository has moved: every request to the old path is answered with a 301 to the new one.
    await serving({ git, root, redirect: { from: '/old/project.git', to: REPO, status: 301, methods: ['GET', 'POST'] } }, async (backend, network) => {
      const ran = await run([reply(call('c1', 'git_fetch', { remote: `https://${HOST}/old/project.git`, ref: MAIN, directory: 'moved' }))], { rules: RULES }, network);
      try {
        assert.equal(
          resultOf(ran, 'c1'),
          `Error: Redirected: the remote answered the request for its capabilities with a redirect (301) to ${REMOTE}/info/refs?service=git-upload-pack. No redirect is followed: if the repository has moved to ${REMOTE}, give that as the remote`,
        );
        assert.deepEqual(
          backend.served.map((each) => `${each.method} ${each.path} ${String(each.status)}`),
          ['GET /old/project.git/info/refs 301'],
        );
        await assert.rejects(readFile(ran.opened, '/workspace/moved'));
      } finally {
        await ran.opened.workspace.terminate();
      }
    });
    // Only the POSTs are sent elsewhere, with a 307 that keeps the method and body: as a front that asks for a sign-in might.
    await serving({ git, root, redirect: { from: `${REPO}/git-upload-pack`, to: '/sign-in', status: 307, methods: ['POST'] } }, async (backend, network) => {
      const ran = await run([reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'moved' }))], { rules: RULES }, network);
      try {
        assert.equal(resultOf(ran, 'c1'), `Error: Redirected: the remote answered the request for a ref with a redirect (307) to https://${HOST}/sign-in. No redirect is followed`);
        assert.deepEqual(
          backend.served.map((each) => `${each.method} ${each.path} ${String(each.status)}`),
          [`GET ${REPO}/info/refs 200`, `POST ${REPO}/git-upload-pack 307`],
        );
      } finally {
        await ran.opened.workspace.terminate();
      }
    });
  });
}

test('7.5 slow network: a pack near the limit arrives within the shipped tool deadline over 4 Mbit/s with 100 ms of latency; over 1 Mbit/s the deadline ends it first, loudly, and nothing is written', { timeout: 600_000 }, async () => {
  const version = PINNED_VERSIONS.at(-1) ?? '';
  const git = pinnedGit(version);
  const limits = shippedLimits();
  // Bytes that do not compress, in files of 100 kB: the pack is a little over their size, about 93% of the limit.
  const files: { [path: string]: Uint8Array } = { 'README.md': new TextEncoder().encode('# Large\n') };
  const fileCount = Math.floor((limits.maxPackBytes * 0.93) / 100_000);
  for (let at = 0; at < fileCount; at++) files[`data/${String(at).padStart(3, '0')}.bin`] = randomBytes(100_000);
  const { root, bare, tip } = repository(git, files);
  const backend = await httpBackend({ git, root });
  const slow = await throttle(backend.origin, { latencyMs: 100, bytesPerSecond: 500_000 });
  try {
    const network = networkTo(HOST, () => slow.origin);
    const ran = await run([reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'large' }))], { rules: RULES }, network);
    try {
      const result = resultOf(ran, 'c1');
      const ms = ran.took.get('c1') ?? Number.NaN;
      const received = log(ran.opened).reduce((sum, event) => sum + (event.kind === 'egress_request' ? event.record.responseBytes : 0), 0);
      console.log(`a ${String(received)}-byte fetch over 500 kB/s and 100 ms took ${String(ms)} ms: ${result.split('\n')[0] ?? ''}`);
      assert.match(result, new RegExp(`^Ok: Fetched branch main of ${REMOTE} into /workspace/large: commit ${tip}, ${String(fileCount + 1)} files\\.`));
      assert.ok(received > limits.maxPackBytes * 0.9 && received < limits.maxPackBytes, `${String(received)} bytes`);
      assert.ok(ms < limits.runTool, `${String(ms)} ms`);
      await sameAsServer(ran.opened, '/workspace/large', result, git, bare, tip);
    } finally {
      await ran.opened.workspace.terminate();
    }

    // The same pack over 1 Mbit/s would take about 75 s: the shipped deadline ends the call first. git_fetch changes
    // the workspace, so a call cut short is one whose outcome is unknown (23.2); the model is told to look before going on.
    const slower = await throttle(backend.origin, { latencyMs: 100, bytesPerSecond: 125_000 });
    const cut = await run([reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'large' }))], { rules: RULES }, networkTo(HOST, () => slower.origin));
    try {
      const result = resultOf(cut, 'c1');
      const ms = cut.took.get('c1') ?? Number.NaN;
      console.log(`over 125 kB/s, after ${String(ms)} ms, with ${String(slower.delivered())} bytes delivered: ${result}`);
      assert.equal(result, 'Error: outcome unknown: this call was interrupted before its result was recorded. It may or may not have taken effect. Verify the current state before continuing.');
      assert.ok(ms >= limits.runTool && ms < limits.runTool + 5_000, `${String(ms)} ms`);
      // The transfer was stopped with the call, not left running: nothing more arrives, and nothing is written.
      const at = slower.delivered();
      assert.ok(at < limits.maxPackBytes * 0.9, `${String(at)} bytes`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 3_000));
      assert.equal(slower.delivered(), at);
      await assert.rejects(readFile(cut.opened, '/workspace/large'));
    } finally {
      await cut.opened.workspace.terminate();
      await slower.close();
    }
  } finally {
    await slow.close();
    await backend.close();
  }
});
