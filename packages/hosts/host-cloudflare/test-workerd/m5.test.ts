// M5 on the Cloudflare host (design 14: "same task passes on every host"),
// in local workerd: the agent object runs the same session as Node, Deno and
// the browser, its workspace is a facet loaded with no outbound network, the
// egress Worker is the only way out, and clients speak the protocol of 21.4
// over a WebSocket the object accepts for hibernation. The tasks are the ones
// the other hosts pass: edit files, code mode, the shell, Python and its
// tests, numpy, an egress denial, and a kill in the middle of a tool call; and
// a message with a large image.
//
// The model is scripted. The internet is a server of this file that knows the
// wheel server's two wheels; nothing leaves the machine. Local workerd does
// not enforce the platform's limits (V2, V10): what is shown is behaviour,
// not fit.

import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, before, test } from 'node:test';
import { hashBytes } from '@fwa/core';
import { call, reply, say } from '@fwa/evals';
import { CLIENT_TOKEN, NUMPY_WHEEL, SLOW_URL, SessionClient, WHEEL_BASE, connectPath, openSocket, startHost, stops } from './support/host.ts';
import type { Host, LoggedEvent } from './support/host.ts';
import { sessionTicket } from '../src/agent/session-ticket.ts';
import { CLOUDFLARE_NO_TYPECHECK } from '../src/agent/no-typecheck.ts';
import { CLOUDFLARE_MAX_IMAGE_BYTES } from '../src/agent/stored-values.ts';

let host: Host;
let client: SessionClient;

before(async () => {
  host = await startHost('m5', 'scripted');
  client = await SessionClient.connect(host.origin(), 'm5');
});

after(async () => {
  client?.close();
  await host?.close();
});

/** The events from the last user message whose text is `text` onwards. */
function since(log: readonly LoggedEvent[], text: string): LoggedEvent[] {
  return log.slice(log.findLastIndex((event) => event.kind === 'user_message' && event['text'] === text));
}

/** Waits until the agent has stopped after the user message `text`, and returns the events from that message on. */
async function settledAfter(text: string, timeoutMs: number): Promise<LoggedEvent[]> {
  const log = await client.logWhen('the turn to end', (events) => since(events, text).some((event) => event.kind === 'stopped'), timeoutMs).catch((cause: unknown) => {
    throw new Error(`${cause instanceof Error ? cause.message : String(cause)}\n${host.errors().slice(-3000)}`);
  });
  return since(log, text);
}

/** Sends a script and waits for the turn it starts to end. */
async function run(script: readonly object[], timeoutMs = 120_000): Promise<LoggedEvent[]> {
  const text = JSON.stringify(script);
  await client.send(text);
  const log = await settledAfter(text, timeoutMs);
  assert.equal(stops(log).at(-1), 'Completed');
  return log;
}

const ref = (event: LoggedEvent): { readonly kind: string; readonly call?: string; readonly index?: number } => event['ref'] as { kind: string; call?: string; index?: number };

/** What the model was told a call of its own came to: the outcome's kind and its text. */
function result(log: readonly LoggedEvent[], callId: string): string {
  const event = log.findLast((entry) => entry.kind === 'tool_result' && ref(entry).kind === 'Model' && ref(entry).call === callId);
  if (event === undefined) throw new Error(`no result for ${callId}: ${log.map((entry) => JSON.stringify(entry).slice(0, 200)).join('\n')}`);
  const outcome = event['outcome'] as { kind: string; content: { text: string } };
  return `${outcome.kind}: ${outcome.content.text}`;
}

test('M5 on Cloudflare: the agent edits files, and calls from code go through the same policy path (T3)', { timeout: 180_000 }, async () => {
  // TypeScript: the realm removes the types before QuickJS runs it, with the type remover built in as a module.
  const program = [
    'const add = (a: number, b: number): number => a + b;',
    'await tools.write_file({ path: "data.json", content: JSON.stringify({ n: [1, 2, 3] }) });',
    'const denied = await tools.write_file({ path: "/self/x", content: "no" });',
    'const listing = await tools.list_dir({ path: "." });',
    'return { sum: add(2, 3), denied: denied.kind, entries: listing.entries.map((e: { path: string }) => e.path) };',
  ].join('\n');
  const log = await run([
    reply(call('f1', 'write_file', { path: 'notes.txt', content: 'alpha\nbeta\n' })),
    reply(call('f2', 'edit_file', { path: 'notes.txt', old_text: 'beta', new_text: 'gamma' })),
    reply(call('f3', 'read_file', { path: 'notes.txt' })),
    reply(call('j1', 'run_code', { code: program })),
    reply(call('j2', 'shell', { command: 'mkdir -p src && printf "alpha\\nbeta\\nalpha\\n" > src/words.txt && sort src/words.txt | uniq -c | sort -rn | head -n 1' })),
    reply(call('j3', 'run_command', { command: 'awk', args: ['1'] })),
    reply(call('j4', 'typecheck', { files: ['notes.ts'] })),
    reply(say('Done.')),
  ]);
  assert.equal(result(log, 'f3'), 'Succeeded: alpha\ngamma\n');
  assert.match(result(log, 'j1'), /^Succeeded: .*"sum":5,"denied":"Denied","entries":\["\/workspace\/data.json","\/workspace\/notes.txt"\]/s);
  assert.match(result(log, 'j2'), /^Succeeded: .*2 alpha/s);
  // P7: WASI tools are not in this host's manifest (7.1), so the tool that runs them is not one of its tools.
  assert.match(result(log, 'j3'), /^Failed: .*run_command/s);
  // P7, 30.3: `typecheck` stays one of the tools here, and the call says why it does not run.
  assert.equal(result(log, 'j4'), `Failed: typecheck does not run on this host: ${CLOUDFLARE_NO_TYPECHECK}.`);
  assert.equal(log.filter((event) => event.kind === 'tool_call' && ref(event).kind === 'Code').length, 2, 'the allowed calls from code were issued; the denied one never was');
  assert.equal(log.filter((event) => event.kind === 'policy_denied' && ref(event).kind === 'Code').length, 1);
});

/** A PNG's signature and then `size` bytes that do not repeat: as much as the session checks of an image, and nothing a store could shorten. */
function largeImage(size: number): Uint8Array {
  const image = new Uint8Array(8 + size);
  image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let state = 0x2545f491;
  for (let index = 8; index < image.length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    image[index] = state & 0xff;
  }
  return image;
}

test('PJ3 on Cloudflare: a message with an image as large as the host takes is kept in the object\'s SQLite and reaches the model\'s request intact', { timeout: 180_000 }, async () => {
  // The signature's 8 bytes and the rest: exactly the largest image the configuration allows.
  const image = largeImage(CLOUDFLARE_MAX_IMAGE_BYTES - 8);
  assert.equal(image.length, CLOUDFLARE_MAX_IMAGE_BYTES);
  const text = JSON.stringify([reply(say('Seen.'))]);
  await client.sendWithImages(text, [image]);
  const log = await settledAfter(text, 120_000);
  assert.deepEqual(stops(log), ['Completed'], 'the scripted model read the bytes the log names, or the call would have failed');
  assert.deepEqual(log[0]?.['images'], [{ mediaType: 'image/png', hash: hashBytes(image), size: image.length }]);
  assert.ok(log.some((event) => event.kind === 'assistant_message' && JSON.stringify(event).includes('Seen.')));
});

test('M5 on Cloudflare: the agent writes, runs and tests Python in the facet, on the workspace in its SQLite', { timeout: 180_000 }, async () => {
  const tests = [
    'import sys, unittest',
    'sys.path.insert(0, "/workspace")',
    'import calc',
    'class CalcTest(unittest.TestCase):',
    '    def test_mean(self):',
    '        self.assertEqual(calc.mean([1, 2, 3]), 2)',
    '    def test_empty(self):',
    '        with self.assertRaises(ValueError):',
    '            calc.mean([])',
    'result = unittest.TextTestRunner(stream=sys.stdout, verbosity=0).run(unittest.defaultTestLoader.loadTestsFromTestCase(CalcTest))',
    'print("tests", result.testsRun, "ok", result.wasSuccessful())',
    'open("/workspace/report.txt", "w").write(sys.version.split()[0])',
  ].join('\n');
  const log = await run([
    reply(call('p1', 'write_file', { path: 'calc.py', content: 'def mean(values):\n    if not values:\n        raise ValueError("no values")\n    return sum(values) / len(values)\n' })),
    reply(call('p2', 'run_python', { code: tests })),
    reply(call('p3', 'read_file', { path: 'report.txt' })),
    reply(say('Done.')),
  ]);
  assert.match(result(log, 'p2'), /tests 2 ok True\n$/);
  assert.equal(result(log, 'p3'), 'Succeeded: 3.14.2', 'a file the Python program wrote is in the workspace');
});

test('M5, S10, V10 on Cloudflare: numpy, built into the deployment, is installed through the egress Worker and used; a compiled package not built in is refused', { timeout: 300_000 }, async () => {
  const log = await run(
    [
      reply(call('i1', 'install', { packages: ['numpy'] })),
      reply(call('i2', 'run_python', { code: 'import numpy\nimport numpy.linalg, numpy.fft\nprint(numpy.arange(10).sum(), numpy.linalg.det(numpy.eye(3)), numpy.fft.fft(numpy.ones(4)).real.tolist())' })),
      reply(call('i3', 'install', { packages: ['NumPy'] })),
      reply(call('i4', 'install', { packages: ['pyyaml'] })),
      reply(say('Done.')),
    ],
    240_000,
  );
  assert.match(result(log, 'i1'), /numpy 2\.4\.6: installed/);
  assert.equal(result(log, 'i2'), 'Succeeded: stdout:\n45 1.0 [4.0, 0.0, 0.0, 0.0]\n');
  assert.match(result(log, 'i3'), /numpy 2\.4\.6: already installed/);
  assert.match(result(log, 'i4'), /^Failed: .*package_not_bundled: pyyaml is a compiled package.*numpy 2\.4\.6/s);
  assert.deepEqual(host.upstream.asked, [`GET ${WHEEL_BASE}${NUMPY_WHEEL}`], 'one download, from the egress Worker; nothing was fetched for the refused package');
  // The egress Worker decided and sent the request; its record is an event of the agent's own log (E8).
  const records = log.filter((event) => event.kind === 'egress_request').map((event) => event['record'] as { rule: unknown; host: string });
  assert.deepEqual(
    records.map((record) => [record.host, record.rule]),
    [['cdn.jsdelivr.net', { kind: 'Matched', id: 'python-wheels' }]],
  );
});

test('24.4 on Cloudflare: a request the rules do not allow is denied by the egress Worker, and the denial is an event of the agent', { timeout: 180_000 }, async () => {
  const before = host.upstream.asked.length;
  const log = await run([reply(call('d1', 'web_fetch', { url: 'https://example.org/anything' })), reply(say('It was denied.'))]);
  const denied = log.find((event) => event.kind === 'policy_denied' && ref(event).call === 'd1')?.['denial'] as { kind: string; denial: { kind: string } };
  assert.deepEqual([denied.kind, denied.denial.kind], ['Egress', 'NoRule']);
  assert.equal(host.upstream.asked.length, before, 'nothing was sent');
  const record = log.filter((event) => event.kind === 'egress_request').at(-1)?.['record'] as { host: string; rule: unknown; disposition: { kind: string } };
  assert.equal(record.host, 'example.org');
  assert.deepEqual(record.rule, { kind: 'NoRule' });
  assert.equal(record.disposition.kind, 'Denied');
});

test('21.4, A4 on Cloudflare: a client follows the main conversation live over the WebSocket, as fast as it gives credit', { timeout: 180_000 }, async () => {
  const main = await client.main();
  const end = (await client.log()).length;
  // Credit for the stored events from `end` (none), `CaughtUp`, and the few events of one short turn, and no more.
  const follow = await client.follow(main, end, 6);
  const text = JSON.stringify([reply(call('l1', 'write_file', { path: 'live.txt', content: 'live' })), reply(say('Written.'))]);
  await client.send(text);
  await settledAfter(text, 60_000);
  const frames = follow.received.map((received) => (received.kind === 'Frame' ? (JSON.parse(received.frame) as { kind: string; event?: { event: { kind: string; seq: number } } }) : undefined));
  assert.equal(frames[0]?.kind, 'CaughtUp');
  const events = frames.slice(1).map((frame) => frame?.event?.event);
  assert.equal(events[0]?.kind, 'user_message', 'the first event followed is the message sent');
  assert.deepEqual(
    events.map((event) => event?.seq),
    events.map((_, index) => end + index),
    'every event once, in order, from where the client asked',
  );
  assert.ok(follow.received.length <= 6, 'no frame beyond the credit given');
  client.post({ kind: 'Credit', follow: follow.id, frames: 100 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const all = follow.received.map((received) => (received.kind === 'Frame' ? (JSON.parse(received.frame) as { kind: string; event?: { event: { kind: string } } }) : undefined));
  assert.ok(all.some((frame) => frame?.event?.event.kind === 'stopped'), 'with more credit, the rest of the turn arrives');
  client.post({ kind: 'Unfollow', follow: follow.id });
});

/** Sends `messages` on a fresh socket to `session`, and says how the socket ended, or that it was still open after a while, and what came back. */
async function bareSocket(session: string, messages: readonly string[]): Promise<{ readonly closed: number | 'open'; readonly received: string[] }> {
  const socket = await openSocket(host.origin(), session);
  const received: string[] = [];
  socket.addEventListener('message', (event) => received.push(String(event.data)));
  const closed = new Promise<number>((resolve) => socket.addEventListener('close', (event) => resolve(event.code)));
  for (const message of messages) socket.send(message);
  const ended = await Promise.race([closed, new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 3000))]);
  socket.close();
  return { closed: ended, received };
}

test('21.4 on Cloudflare: a client must present the token first; without it, or from another origin, nothing is read and nothing is opened (second review, W8)', { timeout: 180_000 }, async () => {
  const before = (await client.log()).length;
  const send = JSON.stringify({ id: 1, call: { kind: 'Send', body: JSON.stringify({ text: 'from nobody', images: [], priority: 'Next' }) } });
  const session = JSON.stringify({ id: 2, call: { kind: 'Session' } });
  // No Hello: the call is not answered and the socket is closed as a policy violation.
  assert.deepEqual(await bareSocket('m5', [send, session]), { closed: 1008, received: [] });
  // The wrong token, then calls.
  assert.deepEqual(await bareSocket('m5', [JSON.stringify({ kind: 'Hello', token: 'not-the-token-not-the-token-not-the-token' }), send, session]), { closed: 1008, received: [] });
  // Nothing of it reached the agent.
  assert.equal((await client.log()).length, before);
  // A page of another origin is refused before the upgrade.
  const crossOrigin = await new Promise<number>((resolve, reject) => {
    const target = new URL(`${host.origin()}/sessions/m5/connect`);
    const asked = request({ host: target.hostname, port: target.port, path: target.pathname, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', origin: 'https://attacker.example' } });
    asked.on('response', (response) => resolve(response.statusCode ?? 0));
    asked.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    asked.on('error', reject);
    asked.end();
  });
  assert.equal(crossOrigin, 403);
  // With the token, the calls behind it are answered.
  const admitted = await bareSocket('m5', [JSON.stringify({ kind: 'Hello', token: CLIENT_TOKEN }), session]);
  assert.equal(admitted.closed, 'open');
  assert.match(admitted.received[0] ?? '', /^\{"id":2,"reply":\{"kind":"Ok"/);
});

/** Opens a socket to `session` and notes how it closes. */
async function watchedSocket(session: string): Promise<{ readonly socket: WebSocket; readonly closed: Promise<{ readonly code: number; readonly reason: string }> }> {
  const socket = await openSocket(host.origin(), session);
  const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason })));
  return { socket, closed };
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | 'open'> {
  return Promise.race([promise, new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), ms))]);
}

test('21.4 on Cloudflare: at most sixteen sockets wait for their token, the upgrade of one more is refused with 503, and one that has not presented it in ten seconds is closed with 1008, as on Node (third review, S1)', { timeout: 120_000 }, async () => {
  // A session of its own, so that nothing else waits there.
  const waiting = await Promise.all(Array.from({ length: 16 }, () => watchedSocket('waiting')));
  try {
    // One more is refused before the handshake.
    await assert.rejects(openSocket(host.origin(), 'waiting'), /could not connect to the session waiting/);
    const path = await connectPath('waiting');
    const refused = await new Promise<number>((resolve, reject) => {
      const target = new URL(`${host.origin()}${path}`);
      const asked = request({ host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
      asked.on('response', (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      asked.on('upgrade', (response, socket) => {
        socket.destroy();
        resolve(response.statusCode ?? 0);
      });
      asked.on('error', reject);
      asked.end();
    });
    assert.equal(refused, 503);
    // None of the sixteen has sent anything: each is closed at the deadline. The object closes them ten seconds
    // after they were accepted, but a socket's 'close' event here fires only when local workerd ends the
    // connection, about ten seconds after the closing handshake (measured), so it comes some twenty seconds
    // in. The bound leaves room for a loaded machine.
    const ends = await within(Promise.all(waiting.map((entry) => entry.closed)), 40_000);
    assert.notEqual(ends, 'open', 'the sockets that sent nothing were closed');
    for (const end of ends === 'open' ? [] : ends) assert.deepEqual(end, { code: 1008, reason: 'no Hello with the token within 10000 ms' });
    // They no longer count: another socket is let wait.
    const next = await watchedSocket('waiting');
    assert.equal(await within(next.closed, 1_000), 'open');
    next.socket.close();
  } finally {
    for (const entry of waiting) entry.socket.close();
  }
});

/** The status an upgrade to `path` is answered with, when it is not upgraded: what the Worker refuses it with. */
function upgradeStatus(path: string, headers: { readonly [name: string]: string }): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const target = new URL(`${host.origin()}${path}`);
    const asked = request({
      host: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
    });
    asked.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    asked.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    asked.on('error', reject);
    asked.end();
  });
}

test('21.4 on Cloudflare: the Worker names no Durable Object for a request without the ticket of its session, so a caller without the token creates none (third review, browser); nor for a deployment whose token is too short', { timeout: 60_000 }, async () => {
  const objects = async (): Promise<{ readonly named: readonly string[]; readonly reached: number }> => (await (await fetch(`${host.origin()}/test/objects`)).json()) as { named: string[]; reached: number };
  const before = await objects();
  const ticketOf = async (session: string): Promise<string> => new URL(`http://x${await connectPath(session)}`).searchParams.get('ticket') ?? '';
  // No ticket, a ticket that is not one, a ticket of another session, and one made with another token.
  assert.equal(await upgradeStatus('/sessions/stranger-one/connect', {}), 401);
  assert.equal(await upgradeStatus('/sessions/stranger-two/connect?ticket=AAAA', {}), 401);
  assert.equal(await upgradeStatus('/sessions/stranger-three/connect?ticket=%2B%2F%3D', {}), 401);
  assert.equal(await upgradeStatus(`/sessions/stranger-four/connect?ticket=${await ticketOf('m5')}`, {}), 401);
  assert.equal(await upgradeStatus(`/sessions/stranger-five/connect?ticket=${await sessionTicket('another-token-another-token-another-token', 'stranger-five')}`, {}), 401);
  // With its ticket, but no upgrade, or from another origin; and an address that names no session.
  assert.equal((await fetch(`${host.origin()}${await connectPath('stranger-six')}`)).status, 426);
  assert.equal(await upgradeStatus(await connectPath('stranger-seven'), { origin: 'https://attacker.example' }), 403);
  assert.equal(await upgradeStatus('/sessions/../connect', {}), 404);
  assert.equal(await upgradeStatus('/elsewhere', {}), 404);
  // A deployment given a client token too short to be its secret: a ticket made with that very token opens nothing.
  const short = 'short-token';
  assert.equal(await upgradeStatus(`/sessions/stranger-eight/connect?ticket=${await sessionTicket(short, 'stranger-eight')}`, { 'fwa-test-client-token': short }), 500);
  // Not one of them reached the namespace: no name was made into an id, and no object was sent a request.
  assert.deepEqual(await objects(), before);

  // With its ticket, the upgrade reaches the session's object: what is counted does count.
  const socket = await openSocket(host.origin(), 'counted');
  socket.close();
  const after = await objects();
  assert.equal(after.reached, before.reached + 1);
  assert.deepEqual(after.named, [...new Set([...before.named, 'counted'])].sort());
});

test('21.4 on Cloudflare: a binary message is answered by closing with 1003, and a call that does not parse by closing with 1008, so that the client does not wait for an answer (third review, S2)', { timeout: 60_000 }, async () => {
  const hello = JSON.stringify({ kind: 'Hello', token: CLIENT_TOKEN });
  const binary = await watchedSocket('m5');
  binary.socket.send(hello);
  binary.socket.send(new Uint8Array([1, 2, 3]));
  assert.deepEqual(await within(binary.closed, 5_000), { code: 1003, reason: 'the client protocol has no binary messages' });
  const garbled = await watchedSocket('m5');
  garbled.socket.send(hello);
  garbled.socket.send('{"id":1,"call":{"kind":"NoSuchCall"}}');
  const end = await within(garbled.closed, 5_000);
  assert.notEqual(end, 'open', 'a call that does not parse closes the socket');
  assert.equal(end === 'open' ? 0 : end.code, 1008);
  assert.match(end === 'open' ? '' : end.reason, /^a call does not parse at /);
});

test('section 11 on Cloudflare: a Python program reaches no network and no process but its own Python, by its library or by reaching into JavaScript; it starts no thread', { timeout: 180_000 }, async () => {
  const program = `
import json
out = {}
def attempt(name, run):
    try:
        out[name] = "REACHED " + repr(run())[:80]
    except BaseException as error:
        out[name] = type(error).__name__ + ": " + str(error)[:160]
def js_global():
    from js import fetch
    return fetch
def run_js():
    from pyodide.code import run_js
    return run_js("typeof fetch")
def function_constructor():
    import pyodide_js
    return pyodide_js.constructor.constructor("return typeof fetch")()
def urllib_request():
    import urllib.request
    return urllib.request.urlopen("https://example.org/", timeout=2).read()
def subprocess_run():
    import subprocess
    return subprocess.run(["echo", "hi"], capture_output=True).stdout
def threads():
    import queue, threading
    waiting, seen = queue.Queue(), []
    worker = threading.Thread(target=lambda: seen.extend(waiting.get() for _ in range(2)))
    worker.start()
    waiting.put("a")
    waiting.put("b")
    worker.join()
    return seen
def python_child():
    import subprocess, sys
    return subprocess.run([sys.executable, "-c", "print('hi')"], capture_output=True).stdout
attempt("js_global", js_global)
attempt("run_js", run_js)
attempt("function_constructor", function_constructor)
attempt("urllib_request", urllib_request)
attempt("subprocess_run", subprocess_run)
attempt("threads", threads)
attempt("python_child", python_child)
print(json.dumps(out))
`;
  const log = await run([reply(call('e1', 'run_python', { code: program })), reply(say('Nothing was reached.'))]);
  const text = result(log, 'e1');
  assert.match(text, /^Succeeded: stdout:\n/);
  const out = JSON.parse(text.slice('Succeeded: stdout:\n'.length)) as Record<string, string>;
  const { python_child: pythonChild, ...refused } = out;
  for (const [name, outcome] of Object.entries(refused)) assert.doesNotMatch(outcome, /^REACHED/, `${name}: ${outcome}`);
  // The one program there is, Python, runs in place. Pyodide switches no stacks where WebAssembly is not compiled from bytes (7.2).
  assert.equal(pythonChild, "REACHED b'hi\\n'");
  assert.match(out['threads'] ?? '', /^RuntimeError: /);
  // The module of JavaScript globals Python is given is empty (hygiene, 7.2); turning text into code is refused by the platform.
  assert.match(out['js_global'] ?? '', /^ImportError: /);
  assert.match(out['function_constructor'] ?? '', /Code generation from strings disallowed|EvalError/);
});

test('M5, T6, K1 on Cloudflare: a program waiting on a tool call when the whole runtime was killed resumes by replay, without repeating applied effects', { timeout: 300_000 }, async () => {
  // The program waits on a request the stand-in for the internet holds open. A program that computes does not
  // serve here: in local workerd the facet and its agent object share one thread, so the object answers nothing
  // until the program waits (see STATUS).
  const program = [
    'await tools.write_file({ path: "first.txt", content: "one" });',
    // A call that was in flight at the kill resumes as "outcome unknown" (O4): the program is told so and goes on.
    `const fetched = await tools.web_fetch({ url: ${JSON.stringify(SLOW_URL)} }).then(() => "answered", (error) => error.message);`,
    'const seen = await tools.list_dir({ path: "." });',
    'await tools.write_file({ path: "second.txt", content: "first.txt seen: " + seen.entries.some((e) => e.path.endsWith("/first.txt")) });',
    'return "finished; the request: " + fetched;',
  ].join('\n');
  const text = JSON.stringify([reply(call('t1', 'run_code', { code: program })), reply(call('t2', 'read_file', { path: 'second.txt' })), reply(say('All done.'))]);
  await client.send(text);
  const code = (index: number) => (event: LoggedEvent): boolean => ref(event).kind === 'Code' && ref(event).index === index;
  await client.logWhen('the program to wait on its request', (log) => since(log, text).some((event) => event.kind === 'tool_result' && code(0)(event)) && since(log, text).some((event) => event.kind === 'tool_call' && code(1)(event)), 120_000);
  client.close();
  await host.kill();
  await host.restart();
  // Connecting reaches the object, and a new instance opens the session from its log (K2).
  client = await SessionClient.connect(host.origin(), 'm5');
  const log = await settledAfter(text, 240_000);
  assert.equal(stops(log).at(-1), 'Completed');
  assert.equal(log.filter((event) => event.kind === 'tool_call' && code(0)(event)).length, 1, 'the first write was applied once and not repeated on replay');
  assert.ok(log.some((event) => event.kind === 'process_killed'), 'the lost process is on record');
  assert.match(result(log, 't1'), /^Succeeded: returned: "finished; the request: outcome unknown/);
  assert.equal(result(log, 't2'), 'Succeeded: first.txt seen: true');
});
