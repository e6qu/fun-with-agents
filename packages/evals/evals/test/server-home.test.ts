// A server of many sessions (design 32.6), as `fwa serve --sessions` serves
// it: the home's protocol, each session's routes under /sessions/<name>/, and
// the pins kept with the sessions.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { none } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { SessionsHome, openNodeSession, silentTelemetry, summariseSession } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { observer } from '@fwa/runtime';
import { DEFAULT_EXAMPLE, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { TOKEN, openChannel, serveHome, welcomedChannel } from './server-support.ts';
import { offline, tempDirectory } from './support.ts';

const auth = { authorization: `Bearer ${TOKEN}` };

async function readHome(base: string): Promise<client.Home> {
  const response = await fetch(`${base}/v3/home`, { headers: auth });
  assert.equal(response.status, 200);
  const parsed = parseJson(client.home, await response.text());
  assert.ok(parsed.ok);
  return parsed.value;
}

async function ask(base: string, request: client.HomeRequest): Promise<client.HomeAnswer> {
  const response = await fetch(`${base}/v3/home`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: client.homeRequest.encode(request) });
  assert.equal(response.status, 200);
  const parsed = parseJson(client.homeAnswer, await response.text());
  assert.ok(parsed.ok);
  return parsed.value;
}

test('32.6: a session is opened only for a page with the token; one that is not there is not made by asking for it', async () => {
  const served = await serveHome('home-token', scriptedProvider('anthropic', []).provider);
  try {
    mkdirSync(join(served.directory, 'kept'));
    // A directory with no session in it is not one: it is neither listed nor opened.
    assert.deepEqual((await readHome(served.base)).sessions, []);
    const absent = await openChannel(`ws://127.0.0.1:${served.server.port}/sessions/kept/v3/channel`);
    absent.send({ kind: 'Hello', token: TOKEN });
    const refusal = await absent.take((answer) => answer.kind === 'Refused');
    assert.equal(refusal.kind === 'Refused' ? refusal.error.kind : '', 'NotFound');
    assert.equal(existsSync(join(served.directory, 'kept', 'session.sqlite')), false);

  } finally {
    await served.close();
  }
});

test('32.6: the home refuses a wrong token, a name that could leave the directory, a session that exists, a workspace without --sandboxes, and a pin on what is not there; a pin is kept in pins.json and survives a file that does not parse', async () => {
  const served = await serveHome('home-refusals', scriptedProvider('anthropic', []).provider);
  try {
    const homeUrl = `${served.base}/v3/home`;
    const unauthorized = await fetch(homeUrl);
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await fetch(homeUrl, { headers: { authorization: `bearer  ${TOKEN}` } })).status, 200);
    const invalid = new Uint8Array([...new TextEncoder().encode('{"kind":"NewSession","name":"'), 255, ...new TextEncoder().encode('"}')]);
    const badBody = await fetch(homeUrl, { method: 'POST', headers: auth, body: invalid });
    assert.equal(badBody.status, 400);
    assert.match(await badBody.text(), /UTF-8/);
    assert.equal((await fetch(`${served.base}/v3/home`, { headers: { authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await fetch(`${served.base}/v3/session`, { headers: auth })).status, 404, 'the home is no session');
    assert.equal((await fetch(`${served.base}/v3/home`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"kind":"Frob"}' })).status, 400);

    const reasons = async (request: client.HomeRequest): Promise<string> => {
      const answer = await ask(served.base, request);
      return answer.kind === 'Refused' ? answer.reason : 'done';
    };
    assert.match(await reasons({ kind: 'NewSession', name: '../up', workspace: none }), /a session's name is 1 to 64 letters/);
    assert.equal(await reasons({ kind: 'NewSession', name: 'a', workspace: none }), 'done');
    assert.match(await reasons({ kind: 'NewSession', name: 'a', workspace: none }), /there is already a session called a/);
    assert.match(await reasons({ kind: 'NewSession', name: 'b', workspace: { kind: 'Some', value: 'w' } }), /keeps no workspaces/);
    assert.equal(existsSync(join(served.directory, 'b')), false, 'a session that could not be made leaves nothing');
    assert.match(await reasons({ kind: 'NewWorkspace', name: 'w' }), /keeps no workspaces: start it with --sandboxes/);
    assert.match(await reasons({ kind: 'Pin', target: { kind: 'Session', name: 'nobody' }, pinned: true }), /there is no session called nobody/);
    assert.equal(await reasons({ kind: 'Pin', target: { kind: 'Session', name: 'nobody' }, pinned: false }), 'done', 'a pin may be taken off what is gone');

    const pinned = await ask(served.base, { kind: 'Pin', target: { kind: 'Session', name: 'a' }, pinned: true });
    assert.equal(pinned.kind === 'Done' ? pinned.home.sessions.find((entry) => entry.name === 'a')?.pinned : undefined, true);
    assert.deepEqual(JSON.parse(readFileSync(join(served.directory, 'pins.json'), 'utf8')), { sessions: ['a'], workspaces: [] });
    const home = await readHome(served.base);
    assert.deepEqual(home.workspaces, { kind: 'NotOffered', reason: 'the server was started without --sandboxes' });
    assert.equal(home.sessions[0]?.open, 'Here', 'a session made here is open here');

    writeFileSync(join(served.directory, 'pins.json'), '{not json');
    assert.equal((await readHome(served.base)).sessions[0]?.pinned, false, 'pins that do not parse are not believed');
    assert.equal((await ask(served.base, { kind: 'Pin', target: { kind: 'Session', name: 'a' }, pinned: true })).kind, 'Done', 'and the next pin writes the file anew');
    assert.equal((await readHome(served.base)).sessions[0]?.pinned, true);
  } finally {
    await served.close();
  }
});

/** Whether a connection holds the lock on a session directory, as `processLockHeld` looks: one that is held refuses a reader. */
function lockHeld(file: string): boolean {
  if (!existsSync(file)) return false;
  const look = new DatabaseSync(file, { readOnly: true });
  try {
    look.prepare('SELECT count(*) AS n FROM sqlite_master').all();
    return false;
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes('database is locked')) return true;
    throw cause;
  } finally {
    look.close();
  }
}

test('32.6: the sessions, each session and its workspace are the user\'s alone; pins are written as a new file, never through a link left where the partial one goes; a directory of sessions others may change is refused', async () => {
  const served = await serveHome('home-private', scriptedProvider('anthropic', []).provider);
  try {
    const answer = await ask(served.base, { kind: 'NewSession', name: 'a', workspace: none });
    assert.equal(answer.kind, 'Done');
    for (const directory of [served.directory, join(served.directory, 'a'), join(served.directory, 'a', 'workspace')]) {
      assert.equal(statSync(directory).mode & 0o777, 0o700, `${directory} is the user's alone`);
    }

    const outside = join(tempDirectory('home-private-outside'), 'kept.txt');
    writeFileSync(outside, 'not to be written');
    symlinkSync(outside, join(served.directory, `pins.json.${process.pid}.partial`));
    const pinned = await ask(served.base, { kind: 'Pin', target: { kind: 'Session', name: 'a' }, pinned: true });
    assert.equal(pinned.kind, 'Done');
    assert.equal(readFileSync(outside, 'utf8'), 'not to be written', 'the link is removed, not written through');
    const pins = join(served.directory, 'pins.json');
    assert.equal(lstatSync(pins).isFile(), true);
    assert.equal(statSync(pins).mode & 0o077, 0, 'pins.json is the user\'s alone');
  } finally {
    await served.close();
  }

  const home = (sessions: string): SessionsHome =>
    new SessionsHome({
      sessions,
      sandboxes: none,
      token: TOKEN,
      followQueue: 10,
      log: observer(silentTelemetry, 'server', () => Date.now()),
      openSession: () => Promise.reject(new Error('never opened')),
      makeWorkspace: () => Promise.reject(new Error('never made')),
      startWorkspace: () => Promise.reject(new Error('never started')),
    });
  // One left open to others to read, as a umask of 0 would make it, is closed.
  const open = tempDirectory('home-open');
  chmodSync(open, 0o755);
  home(open);
  assert.equal(statSync(open).mode & 0o777, 0o700);
  const shared = tempDirectory('home-shared');
  chmodSync(shared, 0o777);
  assert.throws(() => home(shared), /may be written by other users .* and is not sticky/);
  assert.equal(statSync(shared).mode & 0o777, 0o777, 'a directory refused is left as it was');
});

test('32.6, K2: a session that could not be made lets go of its lock, so one made again with its name takes the lock on the new directory', async () => {
  const directory = tempDirectory('home-made-again');
  let failNext = true;
  const opened: { terminate: () => Promise<void> }[] = [];
  const home = new SessionsHome({
    sessions: directory,
    sandboxes: none,
    token: TOKEN,
    followQueue: 10_000,
    log: observer(silentTelemetry, 'server', () => Date.now()),
    openSession: async (sessionDirectory, _sandbox, notify) => {
      const session = await openNodeSession({ host: hostUnderTest(), directory: sessionDirectory, session: 'test', configText: exampleConfig(DEFAULT_EXAMPLE), environment: {}, fetch: offline, providers: [scriptedProvider('anthropic', []).provider], telemetry: silentTelemetry, evaluation: none, notify });
      if (failNext) {
        // It fails after the session took the lock on its directory, as a session can when a later step of opening it fails.
        failNext = false;
        await session.workspace.terminate();
        throw new Error('it failed after it was opened');
      }
      opened.push(session.workspace);
      return session;
    },
    makeWorkspace: () => Promise.reject(new Error('no workspaces here')),
    startWorkspace: () => Promise.reject(new Error('no workspaces here')),
  });
  try {
    const failed = await home.ask({ kind: 'NewSession', name: 'again', workspace: none });
    assert.match(failed.kind === 'Refused' ? failed.reason : '', /session again could not be made: it failed after it was opened/);
    assert.equal(existsSync(join(directory, 'again')), false, 'nothing of it is kept');

    assert.equal((await home.ask({ kind: 'NewSession', name: 'again', workspace: none })).kind, 'Done');
    assert.equal(lockHeld(join(directory, 'again', 'session.lock')), true, 'the session made again holds the lock on its own directory, not on the one removed');
  } finally {
    for (const workspace of opened) await workspace.terminate();
  }
});

test('32.6, 21.4: each session has its page, protocol and channel under /sessions/<name>/, the token checked before it is opened', async () => {
  const served = await serveHome('home-routes', scriptedProvider('anthropic', [reply(say('Hello.'))]).provider);
  try {
    assert.equal((await ask(served.base, { kind: 'NewSession', name: 'work', workspace: none })).kind, 'Done');
    const bare = await fetch(`${served.base}/sessions/work`, { redirect: 'manual' });
    assert.equal(bare.status, 308);
    assert.equal(bare.headers.get('location'), '/sessions/work/');
    const page = await fetch(`${served.base}/sessions/work/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.equal((await fetch(`${served.base}/sessions/work/elsewhere`)).status, 404);
    assert.equal((await fetch(`${served.base}/sessions/work/v3/session`)).status, 401);

    const info = await fetch(`${served.base}/sessions/work/v3/session`, { headers: { authorization: `bearer ${TOKEN}` } });
    assert.equal(info.status, 200);
    const sent = await fetch(`${served.base}/sessions/work/v3/messages`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: client.sendRequest.encode({ text: 'Say hello\nplease', images: [], priority: 'Next', trace: none }),
    });
    assert.equal(sent.status, 204);

    const wrong = await openChannel(`ws://127.0.0.1:${served.server.port}/sessions/work/v3/channel`);
    wrong.send({ kind: 'Hello', token: 'not the token' });
    const refused = await wrong.take((answer) => answer.kind === 'Refused');
    assert.equal(refused.kind === 'Refused' ? refused.error.kind : '', 'Unauthorized');
    assert.equal((await wrong.closed).code, 1008);
    const { channel, info: welcomed } = await welcomedChannel(`ws://127.0.0.1:${served.server.port}/sessions/work/v3/channel`);
    assert.equal(welcomed.protocol, client.CLIENT_PROTOCOL_VERSION);
    channel.socket.close();

    // The home's own channel is no session's.
    const none_ = await openChannel(`ws://127.0.0.1:${served.server.port}/v3/channel`);
    assert.equal((await none_.closed).code, 1008);

    // The summary reads the first message as one line, and the end of the log.
    for (let tries = 0; tries < 100; tries += 1) {
      if (summariseSession(join(served.directory, 'work'), 120).atRest && summariseSession(join(served.directory, 'work'), 120).title !== '') break;
      await new Promise((done) => setTimeout(done, 50));
    }
    const summary = summariseSession(join(served.directory, 'work'), 120);
    assert.equal(summary.title, 'Say hello please');
    assert.equal(summary.lastAt.kind, 'Some');
    assert.equal(summary.sandbox.kind, 'None');
    assert.equal(summariseSession(join(served.directory, 'work'), 6).title, 'Say h…');
  } finally {
    await served.close();
  }
});

test('the home serves only the exact session directory and regular store, never aliases', async () => {
  const served = await serveHome('home-links', scriptedProvider('anthropic', []).provider);
  try {
    assert.equal((await ask(served.base, { kind: 'NewSession', name: 'work', workspace: none })).kind, 'Done');
    const original = join(served.directory, 'work');
    symlinkSync(original, join(served.directory, 'alias'));
    const externalPins = join(tempDirectory('linked-pins'), 'pins.json');
    writeFileSync(externalPins, JSON.stringify({ sessions: ['work'], workspaces: [] }));
    symlinkSync(externalPins, join(served.directory, 'pins.json'));
    assert.equal((await readHome(served.base)).sessions.find((entry) => entry.name === 'work')?.pinned, false);
    const indirect = join(served.directory, 'indirect');
    mkdirSync(indirect);
    symlinkSync(join(original, 'session.sqlite'), join(indirect, 'session.sqlite'));
    assert.deepEqual((await readHome(served.base)).sessions.map((session) => session.name), ['work']);
    for (const name of ['alias', 'indirect', 'WORK']) {
      const pin = await ask(served.base, { kind: 'Pin', target: { kind: 'Session', name }, pinned: true });
      assert.equal(pin.kind, 'Refused', name);
      assert.equal((await fetch(`${served.base}/sessions/${name}/v3/session`, { headers: auth })).status, 404, name);
    }
  } finally {
    await served.close();
  }
});
