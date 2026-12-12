// The git tools' side of smart HTTP (design 5.1, 24.1), against a remote that
// is the system's own `git upload-pack` and `git receive-pack`. git is run
// here only to make fixtures, to serve them and to check results; see
// support/git-remote.ts. No test opens a connection: the remote is a `fetch`
// function.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { concatBytes, none, some, utf8Encode } from '@fwa/core';
import type { Option } from '@fwa/core';
import { ObjectId, encodeCommit, encodeTree, indexPack, objectId, packBuilder, pktData, pktLine, PKT_FLUSH } from '@fwa/git';
import type { GitRef, PackIndex } from '@fwa/git';
import { describeRemoteFailure, fetchCommit, formatRemote, parseRemote, receivePackState, sendPack } from '../src/git/client.ts';
import type { GitRemote, RemoteContext } from '../src/git/client.ts';
import { git, gitText, remote, repository } from './support/git-remote.ts';
import type { Remote, RemoteOptions, Repository } from './support/git-remote.ts';

const HOST = 'git.fixture.example';
const PATH = '/team/project.git';
const URL_TEXT = `https://${HOST}${PATH}`;
const LIMITS = { maxObjectBytes: 1 << 22, maxUnpackedBytes: 1 << 24, maxDeltaDepth: 50 };

function temp(): string {
  return mkdtempSync(join(tmpdir(), 'fwa-git-client-'));
}

function id(text: string): ObjectId {
  const parsed = ObjectId.parse(text);
  if (!parsed.ok) throw new Error(`not an object id: ${text}`);
  return parsed.value;
}

function parsed(text: string): GitRemote {
  const value = parseRemote(text);
  if (!value.ok) throw new Error(`not a remote: ${value.error}`);
  return value.value;
}

function context(server: Remote, maxResponseBytes = 1 << 24): RemoteContext {
  return { fetch: server.fetch, signal: new AbortController().signal, maxResponseBytes };
}

function indexed(pack: Uint8Array): PackIndex {
  const index = indexPack(pack, LIMITS);
  if (!index.ok) throw new Error(`the pack was refused: ${JSON.stringify(index.error)}`);
  return index.value;
}

/** Three commits on main, a branch, a tag object and a plain tag. Returns the ids. */
function history(): { repo: Repository; first: string; second: string; third: string; side: string } {
  const repo = repository(temp());
  repo.write('README.md', '# Fixture\n');
  repo.write('src/lib.txt', 'one\n');
  const first = repo.commit('first');
  git(repo.work, ['tag', 'light', first]);
  repo.write('src/lib.txt', 'one\ntwo\n');
  const second = repo.commit('second');
  git(repo.work, ['tag', '--annotate', '-m', 'release', 'v1.0', second]);
  repo.write('src/lib.txt', 'one\ntwo\nthree\n');
  const third = repo.commit('third');
  git(repo.work, ['checkout', '--quiet', '-b', 'side', first]);
  repo.write('side.txt', 'on the side\n');
  const side = repo.commit('side work');
  git(repo.work, ['checkout', '--quiet', 'main']);
  repo.publish();
  return { repo, first, second, third, side };
}

function serve(repo: Repository, options: Partial<RemoteOptions> = {}): Remote {
  return remote({ host: HOST, repositories: { [PATH]: repo.bare }, ...options });
}

function commitsIn(index: PackIndex): string[] {
  return [...index.objects.values()].filter((object) => object.type === 'commit').map((object) => object.id);
}

test('24.1 remote: a URL that carries a credential is refused when it is parsed, and the refusal does not repeat it', () => {
  for (const url of ['https://alice:hunter2-s3cret@git.fixture.example/team/project.git', 'https://ghp_hunter2-s3cret@git.fixture.example/team/project.git', 'https://alice:@git.fixture.example/x.git']) {
    const refused = parseRemote(url);
    assert.equal(refused.ok, false, url);
    if (!refused.ok) {
      assert.doesNotMatch(refused.error, /hunter2|alice|ghp_/);
      assert.match(refused.error, /credentials are attached by the egress proxy/);
    }
  }
  for (const url of ['http://git.fixture.example/team/project.git', 'git@git.fixture.example:team/project.git', 'ssh://git.fixture.example/team/project.git', 'https://git.fixture.example', 'https://git.fixture.example/', 'https://git.fixture.example/a.git?token=1']) {
    assert.equal(parseRemote(url).ok, false, url);
  }
  assert.equal(formatRemote(parsed('https://git.fixture.example/team/project.git/')), URL_TEXT);
});

test('24.1 fetch: a branch, a tag object, a plain tag and a commit id each bring the pack of the commit they name', async () => {
  const { repo, first, second, third, side } = history();
  const server = serve(repo);
  const cases: readonly (readonly [GitRef, string])[] = [
    [{ kind: 'Branch', name: 'main' }, third],
    [{ kind: 'Branch', name: 'side' }, side],
    [{ kind: 'Tag', name: 'v1.0' }, second],
    [{ kind: 'Tag', name: 'light' }, first],
    // A commit no branch or tag points at.
    [{ kind: 'Commit', id: id(second) }, second],
  ];
  for (const [ref, commit] of cases) {
    const fetched = await fetchCommit(context(server), parsed(URL_TEXT), ref, 1);
    assert.ok(fetched.ok, `${JSON.stringify(ref)}: ${JSON.stringify(fetched)}`);
    assert.equal(fetched.value.commit, commit);
    const index = indexed(fetched.value.pack);
    // Depth 1: the commit asked for and none of its ancestors.
    assert.deepEqual(commitsIn(index), [commit]);
    // Every object of the commit's tree is there, with the id git gives it.
    const listed = gitText(repo.bare, ['ls-tree', '-r', '-t', commit]).split('\n').map((line) => line.split(/\s+/)[2]);
    for (const object of listed) assert.ok(index.objects.has(id(object ?? '')), `object ${object} of ${commit}`);
  }
  // Every request said protocol version 2, and none was made outside the repository's path.
  for (const request of server.requests) {
    assert.ok(request.url.startsWith(`${URL_TEXT}/`));
    assert.deepEqual(request.headers.filter(([name]) => name === 'git-protocol'), [['git-protocol', 'version=2']]);
    assert.equal(request.headers.some(([name]) => name === 'authorization'), false);
  }
});

test('24.1 fetch: a greater depth brings that many generations and no more', async () => {
  const { repo, second, third } = history();
  const fetched = await fetchCommit(context(serve(repo)), parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 2);
  assert.ok(fetched.ok);
  assert.deepEqual(commitsIn(indexed(fetched.value.pack)).sort(), [second, third].sort());
});

test('24.1 fetch: a pack the remote made with offset deltas is read, object for object, as git reads it', async () => {
  const repo = repository(temp());
  // Two large files that differ a little: git stores one as a delta of the other.
  const lines = Array.from({ length: 4000 }, (_unused, index) => `line ${index} of a file that is long enough to be worth a delta`);
  repo.write('a.txt', `${lines.join('\n')}\n`);
  repo.write('b.txt', `${lines.join('\n')}\nand one more line\n`);
  const commit = repo.commit('two alike');
  repo.publish();
  git(repo.bare, ['repack', '--quiet', '-a', '-d', '-f', '--depth=10', '--window=10']);
  const fetched = await fetchCommit(context(serve(repo)), parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 1);
  assert.ok(fetched.ok);
  const index = indexed(fetched.value.pack);
  assert.ok(index.deltas.offset > 0, 'the remote sent a delta by offset');
  assert.equal(index.deltas.reference, 0);
  const wanted = new Set<ObjectId>();
  for (const object of index.objects.values()) if (object.type === 'blob') wanted.add(object.id);
  const contents = new Map<string, Uint8Array[]>();
  const read = index.read(wanted, (object, _offset, piece) => contents.set(object.id, [...(contents.get(object.id) ?? []), piece.slice()]));
  assert.ok(read.ok);
  assert.equal(wanted.size, 2);
  for (const blob of wanted) assert.deepEqual(concatBytes(contents.get(blob) ?? []), git(repo.bare, ['cat-file', 'blob', blob]));
  assert.ok(index.objects.has(id(commit)));
});

test('24.1 fetch: a ref the remote does not have, a repository it does not have, and a remote that is not git are typed failures', async () => {
  const { repo } = history();
  const server = serve(repo);
  const missing = await fetchCommit(context(server), parsed(URL_TEXT), { kind: 'Branch', name: 'no-such' }, 1);
  assert.deepEqual(missing, { ok: false, error: { kind: 'RefNotFound', ref: 'branch no-such' } });
  // A branch is not found by asking for a tag of its name, nor a longer name by a shorter.
  assert.equal((await fetchCommit(context(server), parsed(URL_TEXT), { kind: 'Tag', name: 'main' }, 1)).ok, false);
  assert.equal((await fetchCommit(context(server), parsed(URL_TEXT), { kind: 'Branch', name: 'mai' }, 1)).ok, false);
  const elsewhere = await fetchCommit(context(server), parsed(`https://${HOST}/team/other.git`), { kind: 'Branch', name: 'main' }, 1);
  // The remote's own text is kept, made safe to show.
  assert.deepEqual(elsewhere, { ok: false, error: { kind: 'HttpStatus', status: 404, request: 'the request for its capabilities', said: some('not found') } });
  const unauthorised: Remote = { fetch: async () => new Response('Invalid username or token.\n\u001b[31mred', { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' } }), requests: [] };
  const refused = await fetchCommit(context(unauthorised), parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 1);
  assert.deepEqual(refused, { ok: false, error: { kind: 'HttpStatus', status: 401, request: 'the request for its capabilities', said: some('Invalid username or token.  [31mred') } });
  assert.match(describeRemoteFailure(refused.ok ? assert.fail() : refused.error), /^the remote answered 401 .* \(it said: "Invalid username or token\.  \[31mred"\)\. The repository may not exist, or the credential may be missing or wrong/);
  const silent: Remote = { fetch: async () => new Response('<html>no</html>', { status: 403, headers: { 'content-type': 'text/html' } }), requests: [] };
  assert.deepEqual(await fetchCommit(context(silent), parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 1), { ok: false, error: { kind: 'HttpStatus', status: 403, request: 'the request for its capabilities', said: none } });
  const page: Remote = { fetch: async () => new Response('<html>hello</html>', { status: 200, headers: { 'content-type': 'text/html' } }), requests: [] };
  const notGit = await fetchCommit(context(page), parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 1);
  assert.equal(!notGit.ok && notGit.error.kind, 'ProtocolError');
  const unknown = await fetchCommit(context(server), parsed(URL_TEXT), { kind: 'Commit', id: id('1234567890123456789012345678901234567890') }, 1);
  assert.equal(unknown.ok, false);
});

test('24.1 fetch: a remote that speaks only the older protocol is refused, not fallen back to', async () => {
  const { repo } = history();
  // The remote ignores the request for version 2, as an old server does.
  const old = remote({ host: HOST, repositories: { [PATH]: repo.bare } });
  const stripped: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.delete('git-protocol');
    return old.fetch(input, { ...init, headers });
  };
  const refused = await fetchCommit({ fetch: stripped, signal: new AbortController().signal, maxResponseBytes: 1 << 24 }, parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 1);
  assert.equal(!refused.ok && refused.error.kind, 'ProtocolError');
  assert.match(refused.ok ? '' : JSON.stringify(refused.error), /version 2/);
  assert.equal(old.requests.length, 1, 'nothing more was asked');
});

test('7.5, 24.2 fetch: a redirect is not followed here but is the failure, saying where it leads; an answer over the limit is a failure, not a shorter pack', async () => {
  const { repo } = history();
  const seen: string[] = [];
  const redirecting =
    (status: number, location: string): typeof fetch =>
    async (input, init) => {
      seen.push(String(input));
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status, headers: { location } });
    };
  const fetchWith = (fetchFn: typeof fetch) => fetchCommit({ fetch: fetchFn, signal: new AbortController().signal, maxResponseBytes: 1 << 24 }, parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 1);
  const moved = await fetchWith(redirecting(301, 'https://elsewhere.example/team/moved.git/info/refs?service=git-upload-pack'));
  assert.deepEqual(moved, {
    ok: false,
    error: { kind: 'Redirected', status: 301, request: 'the request for its capabilities', location: 'https://elsewhere.example/team/moved.git/info/refs?service=git-upload-pack', repository: some('https://elsewhere.example/team/moved.git') },
  });
  assert.equal(
    describeRemoteFailure(moved.ok ? assert.fail() : moved.error),
    'the remote answered the request for its capabilities with a redirect (301) to https://elsewhere.example/team/moved.git/info/refs?service=git-upload-pack. No redirect is followed: if the repository has moved to https://elsewhere.example/team/moved.git, give that as the remote',
  );
  // A relative location is resolved against the request; one that is not the same request elsewhere names no repository.
  assert.deepEqual(await fetchWith(redirecting(307, '/login')), { ok: false, error: { kind: 'Redirected', status: 307, request: 'the request for its capabilities', location: `https://${HOST}/login`, repository: none } });
  assert.equal(seen.length, 2);

  const large = await fetchCommit(context(serve(repo), 300), parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 1);
  assert.deepEqual(large, { ok: false, error: { kind: 'ResponseTooLarge', limit: 300 } });
});

test('24.1 fetch: an error the remote reports, and an answer cut short, are typed failures', async () => {
  const { repo } = history();
  const failing = serve(repo, {
    tamper: (request, answer) => (request.url.endsWith('/git-upload-pack') && new TextDecoder().decode(request.body).includes('command=fetch') ? concatBytes([pktLine('ERR upload-pack: not our ref'), PKT_FLUSH]) : answer),
  });
  const reported = await fetchCommit(context(failing), parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 1);
  assert.deepEqual(reported, { ok: false, error: { kind: 'RemoteError', message: 'upload-pack: not our ref' } });

  const cut = serve(repo, { tamper: (request, answer) => (request.method === 'POST' && new TextDecoder().decode(request.body).includes('command=fetch') ? answer.subarray(0, answer.length - 30) : answer) });
  const short = await fetchCommit(context(cut), parsed(URL_TEXT), { kind: 'Branch', name: 'main' }, 1);
  assert.equal(!short.ok && short.error.kind, 'ProtocolError');
});

/** A commit whose tree is one file, on top of `parent`, as a pack made by the writers under test. */
function newCommit(parent: Option<string>, name: string, content: string): { commit: ObjectId; pack: Uint8Array } {
  const blob = utf8Encode(content);
  const tree = encodeTree([{ name, kind: 'Regular', id: objectId('blob', blob) }]);
  const commit = encodeCommit({
    tree: objectId('tree', tree),
    parents: parent.kind === 'Some' ? [id(parent.value)] : [],
    author: { name: 'Agent', email: 'agent@fixture.example' },
    committer: { name: 'Agent', email: 'agent@fixture.example' },
    seconds: 1_700_000_000,
    message: `add ${name}\n`,
  });
  const pack = packBuilder();
  pack.add('commit', commit);
  pack.add('tree', tree);
  pack.add('blob', blob);
  return { commit: objectId('commit', commit), pack: pack.finish() };
}

test('24.1 push: a commit sent to a new branch, and then one on top of it, are ones git finds sound and reads back', async () => {
  const { repo, third } = history();
  const server = serve(repo);
  const target = parsed(URL_TEXT);

  const state = await receivePackState(context(server), target, 'agent/work');
  assert.ok(state.ok);
  assert.deepEqual(state.value.branchAt, none);
  const one = newCommit(some(third), 'note.txt', 'pushed\n');
  const sent = await sendPack(context(server), target, state.value, { branch: 'agent/work', expected: none, commit: one.commit, pack: one.pack });
  assert.deepEqual(sent, { ok: true, value: true });
  assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/agent/work']), one.commit);
  assert.equal(gitText(repo.bare, ['show', 'agent/work:note.txt']), 'pushed');
  git(repo.bare, ['fsck', '--strict', '--no-dangling']);

  const again = await receivePackState(context(server), target, 'agent/work');
  assert.ok(again.ok);
  assert.deepEqual(again.value.branchAt, some(one.commit));
  const two = newCommit(some(one.commit), 'note.txt', 'pushed twice\n');
  const moved = await sendPack(context(server), target, again.value, { branch: 'agent/work', expected: some(one.commit), commit: two.commit, pack: two.pack });
  assert.deepEqual(moved, { ok: true, value: true });
  assert.deepEqual(gitText(repo.bare, ['log', '--format=%H %s', 'agent/work', '-2']).split('\n'), [`${two.commit} add note.txt`, `${one.commit} add note.txt`]);
  // The other branches are where they were.
  assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/main']), third);
});

test('24.1 push: the update names the value the branch must have, and the remote refuses it when the branch is elsewhere', async () => {
  const { repo, second, third } = history();
  const server = serve(repo);
  const target = parsed(URL_TEXT);
  const state = await receivePackState(context(server), target, 'main');
  assert.ok(state.ok);
  assert.deepEqual(state.value.branchAt, some(id(third)));
  const stale = newCommit(some(second), 'note.txt', 'from an old base\n');

  // Sent as an update from `second`, which main is no longer at: refused by the remote itself.
  const refused = await sendPack(context(server), target, state.value, { branch: 'main', expected: some(id(second)), commit: stale.commit, pack: stale.pack });
  assert.equal(!refused.ok && refused.error.kind, 'PushRejected');
  // Sent as the creation of a branch that exists: refused as well.
  const created = await sendPack(context(server), target, state.value, { branch: 'main', expected: none, commit: stale.commit, pack: stale.pack });
  assert.equal(!created.ok && created.error.kind, 'PushRejected');
  assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/main']), third);

  // What was sent is one command with both ids, and the capability to hear the outcome: nothing that asks for force.
  const post = server.requests.find((request) => request.method === 'POST');
  assert.ok(post !== undefined);
  const head = new TextDecoder().decode(post.body.subarray(0, 200));
  assert.ok(head.includes(`${second} ${stale.commit} refs/heads/main\0 report-status`));
});

test('24.1 push: a pack the remote cannot use, and a remote that does not report, are typed failures', async () => {
  const { repo, third } = history();
  const server = serve(repo);
  const target = parsed(URL_TEXT);
  const state = await receivePackState(context(server), target, 'agent/broken');
  assert.ok(state.ok);
  const good = newCommit(some(third), 'note.txt', 'x\n');
  // The pack does not hold the commit the command names.
  const other = newCommit(some(third), 'other.txt', 'y\n');
  const refused = await sendPack(context(server), target, state.value, { branch: 'agent/broken', expected: none, commit: good.commit, pack: other.pack });
  assert.equal(!refused.ok && refused.error.kind, 'PushRejected');
  assert.equal(gitText(repo.bare, ['branch', '--list', 'agent/broken']), '');

  const silent = serve(repo, { tamper: (request, answer) => (request.url.endsWith('/git-receive-pack') ? concatBytes([pktData(utf8Encode('hello')), PKT_FLUSH]) : answer) });
  const unreported = await sendPack(context(silent), target, state.value, { branch: 'agent/silent', expected: none, commit: good.commit, pack: good.pack });
  assert.equal(!unreported.ok && unreported.error.kind, 'ProtocolError');
});
