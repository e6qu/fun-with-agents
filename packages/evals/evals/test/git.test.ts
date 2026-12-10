// The git tools end to end with the scripted model (design 5.1, 24.1): an
// agent fetches a repository over HTTPS, edits it and pushes a branch, with
// every request under the real egress proxy.
//
// The system's git is run here for three things only: to make the repository
// the remote serves, to serve it (`git upload-pack` and `git receive-pack`
// behind an in-process `fetch`), and to read back what the agent pushed. The
// agent runs no git: see packages/agent/tools/test/support/git-remote.ts. No test
// here opens a connection.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { git, gitText, remote, repository } from '../../../agent/tools/test/support/git-remote.ts';
import type { Remote, RemoteOptions, Repository } from '../../../agent/tools/test/support/git-remote.ts';
import { log, open, readFile, settled, tempDirectory, text, toolResults } from './support.ts';
import type { Opened } from './support.ts';

const HOST = 'git.fixture.example';
const REPO = '/team/project.git';
const REMOTE = `https://${HOST}${REPO}`;
const TOKEN = 'ghp_S3cretValue-With+Odd/Chars=4242';
// Every secret the configuration binds must be readable, or the proxy refuses to send anything.
const ENVIRONMENT = { ANTHROPIC_API_KEY: 'sk-ant-test-4f9c2e7a1b8d', GIT_TOKEN: TOKEN };
const AUTHORIZATION = `Basic ${Buffer.from(`agent:${TOKEN}`).toString('base64')}`;
const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };
const MAIN = { kind: 'Branch', name: 'main' };

interface Rule {
  readonly id: string;
  readonly methods: readonly string[];
  readonly pathPrefix: string;
}

const WHOLE_REPOSITORY: readonly Rule[] = [{ id: 'git', methods: ['GET', 'POST'], pathPrefix: `${REPO}/` }];
/** What a rule set that lets a role fetch and not push looks like: the two services are different paths. */
const FETCH_ONLY: readonly Rule[] = [
  { id: 'git-refs', methods: ['GET'], pathPrefix: `${REPO}/info/refs` },
  { id: 'git-fetch', methods: ['POST'], pathPrefix: `${REPO}/git-upload-pack` },
];

/** The shipped example, with the lead allowed to reach one repository of one host, and the credential for that host bound in the proxy. */
function gitConfig(rules: readonly Rule[] = WHOLE_REPOSITORY): string {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  for (const rule of rules) config.egress.rules.push({ ...rule, roles: ['lead'], host: HOST });
  config.egress.bindings.push({ secret: 'git-token', hosts: [HOST], requests: { kind: 'Every' }, attach: { kind: 'Basic', username: 'agent' }, roles: ['lead'] });
  config.secrets.names.push({ id: 'git-token', variable: 'GIT_TOKEN' });
  config.git.identity = { name: 'Fixture Agent', email: 'agent@fixture.example' };
  return JSON.stringify(config);
}

function project(): { repo: Repository; tip: string } {
  const repo = repository(tempDirectory('git-remote'));
  repo.write('README.md', '# Project\n\nA fixture.\n');
  repo.write('src/main.txt', 'main\n');
  repo.writeExecutable('run.sh', '#!/bin/sh\n');
  repo.commit('first');
  repo.write('src/main.txt', 'main\nmore\n');
  const tip = repo.commit('second');
  git(repo.work, ['tag', 'v1', tip]);
  repo.publish();
  return { repo, tip };
}

function serve(repo: Repository, options: Partial<RemoteOptions> = {}): Remote {
  return remote({ host: HOST, repositories: { [REPO]: repo.bare }, authorization: AUTHORIZATION, ...options });
}

/** A value as text, with the bytes of its payloads read as text, so that it can be searched. */
function searchable(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => (inner instanceof Uint8Array ? text(inner) : inner));
}

/** Everything durable or sent to a client: the session's files, the workspace's, and the notices. */
function durable(opened: Opened): { readonly name: string; readonly bytes: Buffer }[] {
  const out: { name: string; bytes: Buffer }[] = [];
  for (const file of [...readdirSync(opened.directory), ...readdirSync(join(opened.directory, 'workspace')).map((name) => join('workspace', name))]) {
    try {
      out.push({ name: file, bytes: readFileSync(join(opened.directory, file)) });
    } catch {
      continue; // a directory
    }
  }
  out.push({ name: 'notices', bytes: Buffer.from(JSON.stringify(opened.notices)) });
  return out;
}

function results(scripted: { readonly requests: readonly { readonly items: Parameters<typeof toolResults>[0] }[] }): string[] {
  const last = scripted.requests[scripted.requests.length - 1];
  return last === undefined ? [] : toolResults(last.items);
}

test('24.1: the agent fetches a repository, edits a file and pushes a branch that git finds sound; the credential is the proxy\'s alone', async () => {
  const { repo, tip } = project();
  const server = serve(repo);
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' })),
    reply(
      call('c2', 'read_file', { path: 'project/src/main.txt' }),
      // PJ5: a file is read before it is changed.
      call('c2r', 'read_file', { path: 'project/README.md' }),
      call('c3', 'edit_file', { path: 'project/README.md', old_text: 'A fixture.', new_text: 'A fixture, edited by the agent.' }),
      call('c4a', 'make_dir', { path: 'project/docs' }),
      call('c4', 'write_file', { path: 'project/docs/notes.md', content: '# Notes\n' }),
    ),
    reply(call('c5', 'git_push', { directory: 'project', branch: 'agent/readme', message: 'Say who edited the README\n\nAnd add notes.' })),
    reply(say('Pushed.')),
  ]);
  const started = Math.floor(Date.now() / 1000);
  const opened = await open(tempDirectory('git'), gitConfig(), scripted.provider, server.fetch, ENVIRONMENT);
  try {
    opened.session.send('Fix the README and push it.', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, COMPLETED);

    const [, afterFetch, afterEdits, afterPush] = scripted.requests;
    assert.ok(afterFetch !== undefined && afterEdits !== undefined && afterPush !== undefined);
    assert.match(toolResults(afterFetch.items)[0] ?? '', new RegExp(`^Ok: Fetched branch main of ${REMOTE} into /workspace/project: commit ${tip}, 3 files\\.`));
    const edits = toolResults(afterEdits.items).slice(-5);
    assert.equal(edits[0], 'Ok: main\nmore\n');
    for (const edit of edits) assert.match(edit, /^Ok: /);
    const pushed = /^Ok: Pushed commit ([0-9a-f]{40}) to branch agent\/readme of /.exec(toolResults(afterPush.items).at(-1) ?? '');
    assert.ok(pushed !== null, toolResults(afterPush.items).at(-1));
    const commit = pushed[1] ?? '';

    // The fetched tree is in the workspace, with no git directory in it.
    assert.equal(await readFile(opened, '/workspace/project/src/main.txt'), 'main\nmore\n');
    await assert.rejects(readFile(opened, '/workspace/project/.git/HEAD'));

    // Real git reads the push back: the objects are sound, and the branch is one commit on the fetched one.
    git(repo.bare, ['fsck', '--strict', '--no-dangling']);
    assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/agent/readme']), commit);
    assert.deepEqual(gitText(repo.bare, ['log', '--format=%H', 'agent/readme', '-2']).split('\n'), [commit, tip]);
    assert.equal(gitText(repo.bare, ['log', '--format=%an <%ae>|%cn <%ce>|%B', '-1', 'agent/readme']), 'Fixture Agent <agent@fixture.example>|Fixture Agent <agent@fixture.example>|Say who edited the README\n\nAnd add notes.');
    const committed = Number(gitText(repo.bare, ['log', '--format=%ct', '-1', 'agent/readme']));
    assert.ok(committed >= started && committed <= Math.floor(Date.now() / 1000), 'the commit time is the time of the call');
    assert.equal(gitText(repo.bare, ['show', 'agent/readme:README.md']), '# Project\n\nA fixture, edited by the agent.');
    assert.equal(gitText(repo.bare, ['show', 'agent/readme:docs/notes.md']), '# Notes');
    assert.equal(gitText(repo.bare, ['diff', '--name-status', tip, 'agent/readme']), 'M\tREADME.md\nA\tdocs/notes.md');
    assert.match(gitText(repo.bare, ['ls-tree', 'agent/readme', 'run.sh']), /^100755 blob /);
    // The other refs are where they were.
    assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/main']), tip);
    // A clone by git itself has the same files.
    const clone = join(tempDirectory('git-clone'), 'clone');
    git(repo.bare, ['clone', '--quiet', '--branch', 'agent/readme', repo.bare, clone]);
    assert.equal(readFileSync(join(clone, 'docs/notes.md'), 'utf8'), '# Notes\n');

    // E1, E7: every request carried the credential, which the proxy attached. It is nowhere the model, the log or the disk can see it.
    assert.ok(server.requests.length >= 5);
    for (const request of server.requests) {
      assert.deepEqual(request.headers.filter(([name]) => name === 'authorization'), [['authorization', AUTHORIZATION]]);
      assert.ok(request.url.startsWith(`${REMOTE}/`));
    }
    const encoded = AUTHORIZATION.slice('Basic '.length);
    for (const hidden of [TOKEN, encoded]) {
      assert.equal(searchable(log(opened)).includes(hidden), false, 'the event log does not hold the credential');
      assert.equal(searchable(scripted.requests).includes(hidden), false, 'no request to the model holds the credential');
      for (const file of durable(opened)) assert.equal(file.bytes.includes(hidden), false, `${file.name} does not hold the credential`);
    }
    // E8: each request is on record, by rule, with its host and path.
    const records = log(opened).flatMap((event) => (event.kind === 'egress_request' ? [event.record] : []));
    assert.equal(records.length, server.requests.length);
    const push = records.find((record) => record.path === `${REPO}/git-receive-pack`);
    assert.ok(push !== undefined);
    assert.deepEqual({ method: push.method, host: push.host, rule: push.rule, secret: push.secret }, { method: 'POST', host: HOST, rule: { kind: 'Matched', id: 'git' }, secret: { kind: 'Attached', id: 'git-token' } });
  } finally {
    await opened.workspace.terminate();
  }
});

test('24.1: a tag and a commit id are fetched like a branch', async () => {
  const { repo, tip } = project();
  const first = gitText(repo.bare, ['rev-parse', `${tip}~1`]);
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: { kind: 'Tag', name: 'v1' }, directory: 'at-tag' }), call('c2', 'git_fetch', { remote: `${REMOTE}/`, ref: { kind: 'Commit', id: first }, directory: '/workspace/deep/at-commit' })),
    reply(say('Fetched.')),
  ]);
  const opened = await open(tempDirectory('git-refs'), gitConfig(FETCH_ONLY), scripted.provider, serve(repo).fetch, ENVIRONMENT);
  try {
    opened.session.send('Fetch both.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const [atTag, atCommit] = results(scripted);
    assert.match(atTag ?? '', new RegExp(`^Ok: Fetched tag v1 of ${REMOTE} into /workspace/at-tag: commit ${tip}, 3 files`));
    assert.match(atCommit ?? '', new RegExp(`^Ok: Fetched commit ${first} of ${REMOTE} into /workspace/deep/at-commit: commit ${first}, 3 files`));
    assert.equal(await readFile(opened, '/workspace/at-tag/src/main.txt'), 'main\nmore\n');
    assert.equal(await readFile(opened, '/workspace/deep/at-commit/src/main.txt'), 'main\n');
  } finally {
    await opened.workspace.terminate();
  }
});

test('24.2: a host or a repository the rules do not name is never asked, a rule can deny pushing, and a URL with a credential is refused', async () => {
  const { repo, tip } = project();
  const server = serve(repo);
  const scripted = scriptedProvider('anthropic', [
    reply(
      call('c1', 'git_fetch', { remote: 'https://elsewhere.example/team/project.git', ref: MAIN, directory: 'a' }),
      call('c2', 'git_fetch', { remote: `https://${HOST}/team/other.git`, ref: MAIN, directory: 'b' }),
      call('c3', 'git_fetch', { remote: `https://agent:hunter2-s3cret@${HOST}${REPO}`, ref: MAIN, directory: 'c' }),
      call('c4', 'git_fetch', { remote: `http://${HOST}${REPO}`, ref: MAIN, directory: 'd' }),
      call('c5', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: '/self/project' }),
      call('c6', 'git_fetch', { remote: REMOTE, ref: { kind: 'Branch', name: 'main..evil' }, directory: 'e' }),
      call('c7', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' }),
    ),
    reply(call('c8r', 'read_file', { path: 'project/README.md' }), call('c8', 'write_file', { path: 'project/README.md', content: 'changed\n' })),
    reply(call('c9', 'git_push', { directory: 'project', branch: 'agent/denied', message: 'Not allowed' })),
    reply(say('Could not push.')),
  ]);
  const opened = await open(tempDirectory('git-denied'), gitConfig(FETCH_ONLY), scripted.provider, server.fetch, ENVIRONMENT);
  try {
    opened.session.send('Try them.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const fetches = toolResults(scripted.requests[1]?.items ?? []);
    assert.match(fetches[0] ?? '', /^Error: EgressDenied: /);
    assert.match(fetches[1] ?? '', /^Error: EgressDenied: /);
    assert.match(fetches[2] ?? '', /^Error: InvalidRemote: .*credentials are attached by the egress proxy/);
    assert.doesNotMatch(fetches[2] ?? '', /hunter2/);
    assert.match(fetches[3] ?? '', /^Error: InvalidRemote: /);
    assert.match(fetches[4] ?? '', /^Error: PathDenied: /);
    assert.match(fetches[5] ?? '', /^Error: InvalidRef: /);
    assert.match(fetches[6] ?? '', /^Ok: Fetched branch main/);
    for (const directory of ['a', 'b', 'c', 'd', 'e']) await assert.rejects(readFile(opened, `/workspace/${directory}/README.md`));

    // The push was refused by the rules at the request that sends it: the path of that service is not allowed.
    assert.match(results(scripted).at(-1) ?? '', /^Error: EgressDenied: /);
    assert.equal(gitText(repo.bare, ['branch', '--list', 'agent/denied']), '');
    assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/main']), tip);
    // Nothing was sent to a host or a path outside the rules.
    for (const request of server.requests) {
      assert.ok(request.url.startsWith(`${REMOTE}/info/refs`) || request.url === `${REMOTE}/git-upload-pack`, request.url);
    }
  } finally {
    await opened.workspace.terminate();
  }
});

test('24.1, 30.1: a fetch is refused where a file of the commit could land in a read-only zone, and goes ahead beside it', async () => {
  const { repo, tip } = project();
  const server = serve(repo);
  const scripted = scriptedProvider('anthropic', [
    reply(
      call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'vendor/project' }),
      call('c2', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' }),
    ),
    reply(say('Fetched one.')),
  ]);
  const config = JSON.parse(gitConfig());
  config.project.protectedPaths = [{ pattern: 'vendor/project/CODEOWNERS', effect: 'ReadOnly', roles: { kind: 'All' } }];
  const opened = await open(tempDirectory('git-zone'), JSON.stringify(config), scripted.provider, server.fetch, ENVIRONMENT);
  try {
    opened.session.send('Fetch it twice.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const [vendored, beside] = results(scripted);
    assert.equal(
      vendored,
      'Error: PathDenied: a file of the commit could land in a read-only zone beneath /workspace/vendor/project: /workspace/vendor/project is read-only: project.protectedPaths protects it ("vendor/project/CODEOWNERS"), so no tool or program may write, rename, remove or chmod it. Put the change you want in your final answer as a suggested diff instead',
    );
    assert.match(beside ?? '', new RegExp(`^Ok: Fetched branch main of ${REMOTE} into /workspace/project: commit ${tip}`));
    await assert.rejects(readFile(opened, '/workspace/vendor/project/README.md'));
  } finally {
    await opened.workspace.terminate();
  }
});

test('24.1: a branch that moved since the fetch is not pushed over, and the agent has no way to force it', async () => {
  const { repo } = project();
  let moved = '';
  // Someone else pushes to main right after the agent's fetch was served.
  const server = serve(repo, {
    afterServed: (request) => {
      if (moved !== '' || !request.url.endsWith('/git-upload-pack') || !new TextDecoder().decode(request.body).includes('command=fetch')) return;
      repo.write('theirs.txt', 'someone else\n');
      moved = repo.commit('theirs');
      repo.publish();
    },
  });
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' })),
    reply(call('c2r', 'read_file', { path: 'project/README.md' }), call('c2', 'write_file', { path: 'project/README.md', content: 'mine\n' })),
    reply(call('c3', 'git_push', { directory: 'project', branch: 'main', message: 'Mine' })),
    // Asking for force is not an input the tool has.
    reply(call('c4', 'git_push', { directory: 'project', branch: 'main', message: 'Mine', force: true })),
    reply(call('c5', 'git_push', { directory: 'project', branch: '+main', message: 'Mine' }), call('c6', 'git_push', { directory: 'project', branch: 'refs/heads/main', message: 'Mine' })),
    reply(call('c7', 'git_push', { directory: 'project', branch: 'agent/mine', message: 'Mine' })),
    reply(say('Pushed to a branch of my own.')),
  ]);
  const opened = await open(tempDirectory('git-moved'), gitConfig(), scripted.provider, server.fetch, ENVIRONMENT);
  try {
    opened.session.send('Push to main.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    assert.notEqual(moved, '');
    const [, , , afterPush, afterForce, afterNames, afterOwn] = scripted.requests;
    // main is refused before where it is matters: this directory did not create it (L1).
    assert.match(toolResults(afterPush?.items ?? []).at(-1) ?? '', /^Error: BranchNotCreatedHere: /);
    assert.match(toolResults(afterForce?.items ?? []).at(-1) ?? '', /^Error: .*force/);
    assert.match(toolResults(afterNames?.items ?? []).at(-2) ?? '', /^Error: InvalidRef: .*never does/);
    assert.match(toolResults(afterNames?.items ?? []).at(-1) ?? '', /^Error: InvalidRef: /);
    assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/main']), moved);
    assert.match(toolResults(afterOwn?.items ?? []).at(-1) ?? '', /^Ok: Pushed commit [0-9a-f]{40} to branch agent\/mine /);
    assert.equal(gitText(repo.bare, ['show', 'agent/mine:README.md']), 'mine');
    git(repo.bare, ['fsck', '--strict', '--no-dangling']);
    // No request to the remote asked it to move main at all.
    for (const request of server.requests) {
      if (request.url.endsWith('/git-receive-pack')) assert.equal(new TextDecoder().decode(request.body.subarray(0, 300)).includes('refs/heads/main\0'), false);
    }
  } finally {
    await opened.workspace.terminate();
  }
});

test('L1: the branch that was fetched, unmoved since, is not moved by git_push; a branch the agent created is moved forward', async () => {
  const { repo, tip } = project();
  const server = serve(repo);
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' })),
    reply(call('c2r', 'read_file', { path: 'project/README.md' }), call('c2', 'write_file', { path: 'project/README.md', content: 'mine\n' })),
    reply(call('c3', 'git_push', { directory: 'project', branch: 'main', message: 'Mine' })),
    reply(call('c4', 'git_push', { directory: 'project', branch: 'agent/mine', message: 'Mine' })),
    reply(call('c5', 'write_file', { path: 'project/README.md', content: 'mine, twice\n' })),
    reply(call('c6', 'git_push', { directory: 'project', branch: 'agent/mine', message: 'Mine again' })),
    reply(say('Pushed to a branch of my own.')),
  ]);
  const opened = await open(tempDirectory('git-not-mine'), gitConfig(), scripted.provider, server.fetch, ENVIRONMENT);
  try {
    opened.session.send('Push to main.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const [, , , afterMain, afterCreate, , afterMove] = scripted.requests;
    assert.match(toolResults(afterMain?.items ?? []).at(-1) ?? '', /^Error: BranchNotCreatedHere: the branch main exists on the remote .* no push from this directory created it/);
    assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/main']), tip);
    const created = /^Ok: Pushed commit ([0-9a-f]{40}) to branch agent\/mine /.exec(toolResults(afterCreate?.items ?? []).at(-1) ?? '');
    assert.ok(created !== null);
    assert.match(toolResults(afterMove?.items ?? []).at(-1) ?? '', /^Ok: Pushed commit [0-9a-f]{40} to branch agent\/mine /);
    assert.deepEqual(gitText(repo.bare, ['log', '--format=%H', 'agent/mine', '-3']).split('\n').slice(1), [created[1], tip]);
    // No request asked the remote to move main.
    for (const request of server.requests) {
      if (request.url.endsWith('/git-receive-pack')) assert.equal(new TextDecoder().decode(request.body.subarray(0, 300)).includes('refs/heads/main\0'), false);
    }
  } finally {
    await opened.workspace.terminate();
  }
});

test('24.1 and K1: a push whose answer is lost is found when it is tried again, and makes no second commit', async () => {
  const { repo, tip } = project();
  let lost = 0;
  // The remote takes the push, and its answer never arrives.
  const server = serve(repo, {
    afterServed: (request) => {
      if (request.url.endsWith('/git-receive-pack') && lost === 0) {
        lost += 1;
        throw new Error('the connection was reset');
      }
    },
  });
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' })),
    reply(call('c2r', 'read_file', { path: 'project/README.md' }), call('c2', 'write_file', { path: 'project/README.md', content: 'changed once\n' })),
    reply(call('c3', 'git_push', { directory: 'project', branch: 'agent/once', message: 'Change it once' })),
    reply(call('c4', 'git_push', { directory: 'project', branch: 'agent/once', message: 'Change it once' })),
    reply(call('c5', 'git_push', { directory: 'project', branch: 'agent/once', message: 'Change it once' })),
    reply(say('Pushed once.')),
  ]);
  const opened = await open(tempDirectory('git-lost'), gitConfig(), scripted.provider, server.fetch, ENVIRONMENT);
  try {
    opened.session.send('Push it.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const [, , , afterLost, afterRetry, afterThird] = scripted.requests;
    const first = toolResults(afterLost?.items ?? []).at(-1) ?? '';
    assert.match(first, /^Error: TransportFailed: .*It is not known whether the remote took commit ([0-9a-f]{40}); calling git_push again with the same branch and message is safe/);
    const commit = /commit ([0-9a-f]{40})/.exec(first)?.[1] ?? '';
    assert.equal(toolResults(afterRetry?.items ?? []).at(-1), `Ok: Commit ${commit} is already on branch agent/once of ${REMOTE}: an earlier push of it arrived. Nothing was sent.`);
    // A third call has nothing to push.
    assert.match(toolResults(afterThird?.items ?? []).at(-1) ?? '', /^Error: NothingToCommit: /);
    assert.equal(lost, 1);
    assert.equal(server.requests.filter((request) => request.url.endsWith('/git-receive-pack')).length, 1, 'the pack was sent once');
    assert.deepEqual(gitText(repo.bare, ['log', '--format=%H', 'agent/once']).split('\n').slice(0, 2), [commit, tip]);
    assert.equal(gitText(repo.bare, ['rev-list', '--count', `${tip}..agent/once`]), '1');
  } finally {
    await opened.workspace.terminate();
  }
});

test('24.1: a remote that sends a pack with a wrong checksum, or more than the limit, fails the fetch and leaves no directory', async () => {
  const { repo } = project();
  let calls = 0;
  const server = serve(repo, {
    tamper: (request, answer) => {
      if (!request.url.endsWith('/git-upload-pack') || !new TextDecoder().decode(request.body).includes('command=fetch')) return answer;
      calls += 1;
      if (calls > 1) return answer;
      // The first fetch: one byte of the pack is changed on its way.
      const changed = answer.slice();
      const at = changed.length - 30;
      changed[at] = (changed[at] ?? 0) ^ 0x55;
      return changed;
    },
  });
  const config = JSON.parse(gitConfig());
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' })),
    reply(call('c2', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' })),
    reply(say('Fetched at the second try.')),
  ]);
  const opened = await open(tempDirectory('git-hostile'), JSON.stringify(config), scripted.provider, server.fetch, ENVIRONMENT);
  try {
    opened.session.send('Fetch it.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    assert.match(toolResults(scripted.requests[1]?.items ?? []).at(-1) ?? '', /^Error: PackChecksumMismatch: /);
    // Nothing of the first try was left, so the second could use the same directory.
    assert.match(results(scripted).at(-1) ?? '', /^Ok: Fetched branch main/);
    assert.equal(await readFile(opened, '/workspace/project/README.md'), '# Project\n\nA fixture.\n');
  } finally {
    await opened.workspace.terminate();
  }

  // The same repository under a limit smaller than its pack.
  const small = JSON.parse(gitConfig());
  small.git.maxPackBytes = 200;
  const again = scriptedProvider('anthropic', [reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'project' })), reply(say('Too large.'))]);
  const second = await open(tempDirectory('git-large'), JSON.stringify(small), again.provider, serve(repo).fetch, ENVIRONMENT);
  try {
    second.session.send('Fetch it.', 'Next');
    assert.deepEqual((await settled(second)).phase, COMPLETED);
    assert.match(results(again).at(-1) ?? '', /^Error: ResponseTooLarge: .*200 bytes/);
    await assert.rejects(readFile(second, '/workspace/project/README.md'));
  } finally {
    await second.workspace.terminate();
  }
});

test('24.1: a repository whose pack is several megabytes is fetched and a large file pushed back, each within deadlines.runTool, under the shipped limits', { timeout: 300_000 }, async () => {
  // Incompressible files, so the pack is as large as the files: about 8 MiB against the shipped 10 MB limit.
  const repo = repository(tempDirectory('git-large'));
  repo.write('README.md', '# Large\n');
  for (let index = 0; index < 8; index += 1) repo.write(`data/part-${index}.bin`, new Uint8Array(randomBytes(1 << 20)));
  const tip = repo.commit('large');
  repo.publish();
  // The pack git itself makes of the commit and all it holds: what a fetch of it carries.
  const packed = git(repo.bare, ['pack-objects', '--stdout', '--revs', '-q'], new TextEncoder().encode(`${tip}\n`)).length;
  const shipped = JSON.parse(exampleConfig(DEFAULT_EXAMPLE)) as { git: { maxPackBytes: number }; deadlines: { runTool: number } };
  assert.ok(packed > 8_000_000 && packed < shipped.git.maxPackBytes, `the remote's pack is ${packed} bytes`);

  // About 3 MB of text the agent writes, which deflates to about 2.3 MB in the pack it pushes.
  const written = randomBytes(2_250_000).toString('base64');
  const server = serve(repo);
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: MAIN, directory: 'large' })),
    reply(call('c2', 'write_file', { path: 'large/data/added.txt', content: written })),
    reply(call('c3', 'git_push', { directory: 'large', branch: 'agent/large', message: 'Add a large file' })),
    reply(say('Pushed.')),
  ]);
  const opened = await open(tempDirectory('git-large-session'), gitConfig(), scripted.provider, server.fetch, ENVIRONMENT);
  try {
    opened.session.send('Add the file and push it.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const results = toolResults(scripted.requests.at(-1)?.items ?? []);
    assert.match(results[0] ?? '', new RegExp(`^Ok: Fetched branch main of ${REMOTE} into /workspace/large: commit ${tip}, 9 files\\.`));
    assert.match(results.at(-1) ?? '', /^Ok: Pushed commit [0-9a-f]{40} to branch agent\/large of /);

    // Each git call's time, from its call to its result in the log, is well inside the deadline.
    const events = log(opened);
    const took = (id: string): number => {
      const called = events.find((event) => event.kind === 'tool_call' && event.ref.kind === 'Model' && event.ref.call === id);
      const answered = events.find((event) => event.kind === 'tool_result' && event.ref.kind === 'Model' && event.ref.call === id);
      assert.ok(called !== undefined && answered !== undefined, id);
      return answered.at - called.at;
    };
    const timings = { fetch: took('c1'), push: took('c3') };
    console.log(`git with a ${packed}-byte pack: ${JSON.stringify(timings)} ms; deadlines.runTool is ${shipped.deadlines.runTool} ms`);
    for (const [what, ms] of Object.entries(timings)) assert.ok(ms < shipped.deadlines.runTool / 2, `${what} took ${ms} ms`);

    // Real git reads the push back: every file, the large ones byte for byte.
    git(repo.bare, ['fsck', '--strict', '--no-dangling']);
    assert.deepEqual(gitText(repo.bare, ['log', '--format=%H', 'agent/large', '-2']).split('\n')[1], tip);
    assert.equal(gitText(repo.bare, ['show', 'agent/large:data/added.txt']), written);
    assert.equal(gitText(repo.bare, ['rev-parse', 'agent/large:data/part-7.bin']), gitText(repo.bare, ['rev-parse', `${tip}:data/part-7.bin`]));
    const receive = server.requests.filter((request) => request.url.endsWith('/git-receive-pack'));
    assert.equal(receive.length, 1, 'one push');
  } finally {
    await opened.workspace.terminate();
  }
});
