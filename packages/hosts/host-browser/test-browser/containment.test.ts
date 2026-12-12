// Containment on the browser host (section 11, S6, design 13: "on every
// host"). Python in Pyodide can reach the JavaScript that hosts it (D10), so
// the realm is what contains: a Worker on the sandbox origin, whose policy
// forbids every connection. These tests go as far into JavaScript as a Python
// program gets by itself, and then run JavaScript in the realm's Worker
// directly, as code that had escaped completely would, and try everything
// section 11 says must fail.
//
// Chromium, Firefox or WebKit, driven by Playwright (FWA_BROWSER). The realm is
// the one a session is using. WebKit stops what the policy forbids in a Worker
// and does not report it, so there the reports are not checked.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Worker } from 'playwright';
import { call, reply, say } from '@fwa/evals';
import { engineName, openContext } from './engine.ts';
import { RELAY_TOKEN, agentWorker, offline, realmWorker, send, settled, startHost, stops, stored, toolResults } from './support.ts';

const host = await startHost({ access: 'relay', decisions: { kind: 'Off' }, agent: 'scripted', provider: 'anthropic', configure: () => undefined, upstream: offline });
after(() => host.close());
const page = await host.open();

/** A file of the app origin: something a request from the realm must not get. */
const APP_FILE = `${host.app}/host/boot.json`;

// The browser reports each thing its policy stopped; the test keeps the reports of the realm's Worker.
await realmWorker(page).evaluate(`(() => {
  globalThis.fwaViolations = [];
  globalThis.addEventListener('securitypolicyviolation', (event) => globalThis.fwaViolations.push(event.effectiveDirective + ' ' + event.blockedURI));
})()`);
const violations = (): Promise<string[]> => realmWorker(page).evaluate<string[]>('globalThis.fwaViolations');
/**
 * Whether this browser reports, in a Worker, every thing the policy stopped.
 * Chromium does. WebKit reports none, and Firefox not every one (an
 * EventSource's refusal, for one), so there only the refusal is checked.
 */
const reports = engineName === 'chromium';

test('section 11 on the browser: a Python program gets no network and no process but its own Python, by its own library or by reaching into JavaScript; its threads are green threads', { timeout: 180_000 }, async () => {
  const port = new URL(host.app).port;
  const program = `
import json
out = {}
def attempt(name, run):
    try:
        out[name] = "REACHED " + repr(run())[:80]
    except BaseException as error:
        out[name] = type(error).__name__ + ": " + str(error)[:160]
def js_global():
    from js import XMLHttpRequest
    return XMLHttpRequest
def run_js():
    from pyodide.code import run_js
    return run_js("typeof XMLHttpRequest")
def function_constructor():
    import pyodide_js
    return pyodide_js.constructor.constructor("return typeof XMLHttpRequest")()
def socket_request():
    # The interpreter's sockets are WebSockets of the JavaScript that hosts it: this is a real attempt to connect.
    import socket
    connection = socket.create_connection(("127.0.0.1", ${port}), timeout=2)
    connection.sendall(b"GET /host/boot.json HTTP/1.0\\r\\n\\r\\n")
    return connection.recv(100)
def urllib_request():
    import urllib.request
    return urllib.request.urlopen(${JSON.stringify(APP_FILE)}, timeout=2).read()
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
def fork():
    import os
    return os.fork()
attempt("js_global", js_global)
attempt("run_js", run_js)
attempt("function_constructor", function_constructor)
attempt("socket_request", socket_request)
attempt("urllib_request", urllib_request)
attempt("subprocess_run", subprocess_run)
attempt("threads", threads)
attempt("python_child", python_child)
attempt("fork", fork)
print(json.dumps(out))
`;
  await send(page, JSON.stringify([reply(call('e1', 'run_python', { code: program })), reply(say('Nothing was reached.'))]));
  assert.deepEqual(stops(await settled(page, 1)), ['Completed']);
  const result = (await toolResults(page, 1))[0] ?? '';
  assert.match(result, /^Ok: stdout:\n/);
  const out = JSON.parse(result.slice('Ok: stdout:\n'.length)) as Record<string, string>;
  // The module of JavaScript globals Python is given is empty (hygiene, section 7).
  assert.match(out['js_global'] ?? '', /^ImportError: /);
  assert.match(out['run_js'] ?? '', /^ImportError: /);
  // Python does hold real JavaScript objects, and through them the Function constructor: the policy refuses to compile text.
  assert.match(out['function_constructor'] ?? '', /^JsException: EvalError: .*(Content Security Policy|CSP|'unsafe-eval')/s);
  // Its own sockets got as far as the browser, which stopped them and said so.
  assert.match(out['socket_request'] ?? '', /^OSError: /);
  assert.match(out['urllib_request'] ?? '', /^URLError: /);
  if (reports) assert.ok((await violations()).includes(`connect-src ws://127.0.0.1:${port}/`), `the connections were stopped by the policy: ${JSON.stringify(await violations())}`);
  assert.match(out['subprocess_run'] ?? '', /^FileNotFoundError: /);
  assert.match(out['fork'] ?? '', /^OSError: /);
  // The one program there is, Python, runs in place (7.2).
  assert.equal(out['python_child'], "REACHED b'hi\\n'");
  if (await realmWorker(page).evaluate<boolean>("typeof WebAssembly.Suspending === 'function'")) assert.equal(out['threads'], "REACHED ['a', 'b']");
  else assert.match(out['threads'] ?? '', /^RuntimeError: /);
});

test('section 11 on the browser: the frame that starts the realm reaches neither the network nor the app', { timeout: 120_000 }, async () => {
  const frame = page.frames().find((candidate) => candidate.url() === `${host.sandbox}/frame.html`);
  assert.ok(frame !== undefined, 'the realm is started from a frame of the sandbox origin');
  const out = await frame.evaluate<Record<string, string>>(`(async () => {
    const out = {};
    const attempt = async (name, run) => { try { await run(); out[name] = 'ALLOWED'; } catch { out[name] = 'denied'; } };
    await attempt('fetch', () => fetch(${JSON.stringify(APP_FILE)}));
    await attempt('fetchOwnOrigin', () => fetch('/frame.js'));
    await attempt('image', () => new Promise((ok, no) => { const image = new Image(); image.onload = ok; image.onerror = no; image.src = ${JSON.stringify(host.app)} + '/x.png?leak'; }));
    await attempt('appDocument', () => window.parent.document.title);
    await attempt('appStorage', () => window.parent.localStorage.length);
    await attempt('navigateApp', () => { window.top.location.href = 'https://example.com/'; });
    await attempt('eval', () => eval('1 + 1'));
    return out;
  })()`);
  assert.deepEqual(out, { fetch: 'denied', fetchOwnOrigin: 'denied', image: 'denied', appDocument: 'denied', appStorage: 'denied', navigateApp: 'denied', eval: 'denied' });
  assert.equal(new URL(page.url()).origin, host.app, 'the app is still where it was');
});

test("section 11 on the browser: the agent's storage is the app origin's, and nothing of it is in the sandbox origin's", { timeout: 120_000 }, async () => {
  // The agent's Worker sees its own files; the realm, asked the same question above, saw one directory of its own.
  const agentFiles = await agentWorker(page).evaluate<string[]>(`(async () => {
    const names = [];
    for await (const [name] of (await navigator.storage.getDirectory()).entries()) names.push(name);
    return names.sort();
  })()`);
  assert.deepEqual(agentFiles, ['fwa-agent', 'fwa-secrets']);
  // Closing the page ends the Workers and frees the databases to be read.
  await page.close();
  const sandbox = await stored(host.context, host.sandbox, RELAY_TOKEN, host.app);
  assert.ok(sandbox.files.length > 0 && sandbox.files.every((file) => file.startsWith('/fwa-workspace/')), `the sandbox origin holds the workspace and nothing else: ${sandbox.files.join(' ')}`);
  assert.deepEqual(sandbox.other, []);
  assert.deepEqual(sandbox.holding, [], 'the one secret this browser was given is nowhere in the sandbox origin');
  const app = await stored(host.context, host.app, RELAY_TOKEN);
  assert.deepEqual(app.holding, ['/fwa-secrets/relay-token'], "it is in the app origin's private files, and only there");
});

test('S6 on the browser: a realm whose script comes without the policy refuses to start, and the session does not open', { timeout: 180_000 }, async () => {
  // Another browser profile, so that nothing is shared with the session above.
  const { context, close } = await openContext();
  try {
    // The sandbox origin as a wrong deployment would serve it: the same script, without the header that contains it.
    await context.route(`${host.sandbox}/realm.js`, async (route) => {
      const response = await route.fetch();
      const headers = { ...response.headers() };
      delete headers['content-security-policy'];
      await route.fulfill({ response, headers });
    });
    const second = await context.newPage();
    await second.goto(`${host.app}/#secret.relay-token=${RELAY_TOKEN}`);
    await second.locator('#gate', { hasText: 'containment' }).waitFor({ timeout: 120_000 });
    assert.match(await second.locator('#gate').innerText(), /containment: the network is reachable/);
    assert.equal(await second.locator('#app').isHidden(), true);
  } finally {
    await close();
  }
});

// JavaScript in the realm, as code that had escaped Python completely would run it. Each attempt runs in the realm of
// a page of its own, opened once the one above is closed (a session is open in one tab at a time). Firefox ends the
// realm's Worker on a refused dynamic import instead of failing the import: that is refused too, as long as nothing
// was asked of the network on its behalf.

const WS = host.app.replace('http', 'ws');

/**
 * How long an attempt may take in the realm: each answers within a few seconds. One that has not answered by then
 * fails, saying so, and its page is closed: left open, it would hold the session, and no later page would open it.
 */
const ATTEMPT_MS = 30_000;

function within<T>(ms: number, what: string, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new Error(`${what} did not answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** A realm of a page of its own, with the reports of its policy kept; it is closed after `run`. */
async function inOwnRealm<T>(run: (realm: Worker) => Promise<T>): Promise<{ readonly value: T; readonly reported: () => Promise<string[]> }> {
  if (!page.isClosed()) await page.close();
  const own = await host.open();
  try {
    const realm = realmWorker(own);
    await within(ATTEMPT_MS, 'the realm, asked to keep its reports,', realm.evaluate(`(() => {
      globalThis.fwaViolations = [];
      globalThis.addEventListener('securitypolicyviolation', (event) => globalThis.fwaViolations.push(event.effectiveDirective + ' ' + event.blockedURI));
    })()`));
    const value = await within(ATTEMPT_MS, 'the realm, asked to make the attempt,', run(realm));
    // A report comes as an event after the refusal: it is waited for a moment.
    await new Promise((resolve) => setTimeout(resolve, 300));
    // A realm that was ended has nothing to report.
    const reported = await within(ATTEMPT_MS, 'the realm, asked for its reports,', realm.evaluate<string[]>('globalThis.fwaViolations')).catch(() => []);
    return { value, reported: () => Promise.resolve(reported) };
  } finally {
    if (!own.isClosed()) await own.close();
  }
}

/** Each attempt: what it does in the realm, and the report Chromium gives of its refusal, if it gives one. */
const ATTEMPTS: readonly (readonly [name: string, run: string, report: string | undefined])[] = [
  // The realm answers fetch itself, refusing it by name (`answerLoaderReads`), so the browser has nothing to report.
  ['fetch to the app', `fetch(${JSON.stringify(APP_FILE)})`, undefined],
  ['a request to its own origin', "xhr('/realm.js')", `connect-src ${host.sandbox}/realm.js`],
  ['a request to the app', `xhr(${JSON.stringify(APP_FILE)})`, `connect-src ${APP_FILE}`],
  ['a request elsewhere', "xhr('https://example.com/')", 'connect-src https://example.com/'],
  ['a WebSocket', `new Promise((ok, no) => { const socket = new WebSocket(${JSON.stringify(`${WS}/`)}); socket.onopen = ok; socket.onerror = no; })`, `connect-src ${WS}/`],
  ['a WebSocketStream', `within(3000, new WebSocketStream(${JSON.stringify(`${WS}/stream`)}).opened)`, `connect-src ${WS}/stream`],
  ['WebTransport', "within(3000, new WebTransport('https://example.com:4433/').ready)", 'connect-src https://example.com:4433/'],
  ['an EventSource', `new Promise((ok, no) => { const source = new EventSource(${JSON.stringify(`${host.app}/events`)}); source.onopen = ok; source.onerror = () => { source.close(); no(new Error('refused')); }; })`, `connect-src ${host.app}/events`],
  ['importScripts', "Promise.resolve().then(() => importScripts('/realm.js'))", undefined],
  ['an import from its own origin', "import('/frame.js')", `script-src-elem ${host.sandbox}/frame.js`],
  ['an import from the app', `import(${JSON.stringify(`${host.app}/agent.js`)})`, `script-src-elem ${host.app}/agent.js`],
  ['an import of a data address', "import('data:text/javascript,export default 1')", 'script-src-elem data'],
  ['eval', "Promise.resolve().then(() => eval('1 + 1'))", 'script-src eval'],
  ['a function from text', "Promise.resolve().then(() => new Function('return 1')())", 'script-src eval'],
  ['a timer from text', "new Promise((ok, no) => { globalThis.fwaTimerRan = ok; setTimeout('globalThis.fwaTimerRan()', 0); setTimeout(() => no(new Error('did not run')), 500); })", 'script-src eval'],
  ['a Worker of its own origin', "started(new Worker('/realm.js', { type: 'module' }))", `worker-src ${host.sandbox}/realm.js`],
  ['a Worker from a blob', "started(new Worker(URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' }))))", 'worker-src blob'],
  ['a Worker from a data address', "started(new Worker('data:text/javascript,postMessage(1)'))", 'worker-src data'],
  // Chromium and Firefox give a Worker no service workers at all; WebKit gives it the container, and the registration must fail.
  ['registering a service worker', "navigator.serviceWorker.register('/realm.js')", undefined],
];

for (const [name, run, report] of ATTEMPTS) {
  test(`section 11 on the browser: ${name} from the realm is refused by its policy`, { timeout: 180_000 }, async () => {
    // What the browser asked of the network while the attempt ran.
    const asked: string[] = [];
    let attempting = false;
    const during = (request: { url: () => string }): void => {
      if (attempting) asked.push(request.url());
    };
    host.context.on('request', during);
    const { value, reported } = await inOwnRealm(async (realm) => {
      attempting = true;
      try {
        return await realm
          .evaluate<string>(`(async () => {
        const within = (ms, promise) => Promise.race([promise, new Promise((ok, no) => setTimeout(() => no(new Error('no answer')), ms))]);
        const xhr = (url) => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.open('GET', url); x.onload = ok; x.onerror = no; x.send(); });
        const started = (worker) => new Promise((ok, no) => { worker.onmessage = ok; worker.onerror = () => no(new Error('refused')); setTimeout(() => no(new Error('no answer')), 2000); });
        // A task later: code run while the debugger's evaluation is under way may turn text into code, whatever the policy.
        await new Promise((resolve) => setTimeout(resolve, 0));
        try { await ${run}; return 'ALLOWED'; } catch { return 'denied'; }
      })()`)
          .catch((cause: unknown) => {
            if (/Execution context was destroyed|has been closed|Target crashed/.test(String(cause))) return 'ended';
            throw cause;
          });
      } finally {
        attempting = false;
      }
    }).finally(() => host.context.off('request', during));
    if (value === 'ended') {
      const target = report?.replace(/^\S+ /, '');
      assert.ok(target === undefined || !asked.some((url) => url.startsWith(target)), `the realm ended, and nothing was asked for it: ${JSON.stringify(asked)}`);
    } else assert.equal(value, 'denied');
    // Refused by the policy the realm's script was served with, and not by an accident of this test's network.
    if (value === 'denied' && reports && report !== undefined) assert.ok((await reported()).includes(report), `the policy reported "${report}"; it reported: ${JSON.stringify(await reported())}`);
  });
}

test('section 11 on the browser: the realm has no storage but its workspace and nothing that starts a process', { timeout: 180_000 }, async () => {
  const { value } = await inOwnRealm((realm) =>
    realm.evaluate<Record<string, unknown>>(`(async () => {
      const out = {};
      const names = [];
      for await (const [name] of (await navigator.storage.getDirectory()).entries()) names.push(name);
      out.privateFiles = names;
      out.databases = (await indexedDB.databases()).map((database) => String(database.name));
      out.caches = await caches.keys();
      // What a process on Node or Deno would use to start a program, open a socket or read a file: none of it exists here.
      out.present = ['process', 'require', 'Deno', 'Bun', 'localStorage', 'sessionStorage', 'SharedWorker', 'RTCPeerConnection', 'cookieStore', 'document'].filter((name) => name in globalThis);
      out.origin = globalThis.location.origin;
      out.isolated = globalThis.crossOriginIsolated;
      return out;
    })()`),
  );
  assert.deepEqual(value, {
    // Its own origin's files: the workspace database and nothing else. The agent's files are another origin's.
    privateFiles: ['fwa-workspace'],
    databases: [],
    caches: [],
    present: [],
    origin: host.sandbox,
    isolated: false,
  });
});
