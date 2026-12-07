// The frame on the sandbox origin (7.3, section 11). A Worker has the origin
// of the document that starts it, so the realm's Worker is started from here,
// a document of the sandbox origin, and never from the app's page.
//
// The frame does three things: it takes one port from the page that embeds it,
// starts a realm when the agent asks over that port, and ends the realm when
// asked. Ending is `terminate`, which stops the Worker whatever it is doing:
// that is the hard kill (7.1). Nothing committed is lost, because the next
// realm opens the same database.
//
// On a static host there is one origin, so the frame is sandboxed without its
// origin and runs in an opaque one (`browser.sandboxOrigin` "null"). Such a
// document may not start a Worker from a URL of the server, and has no
// storage: the page hands it the realm's script, the realm is started from
// that, and its workspace is in its memory. A page that keeps the workspace
// (the demo) also hands over what it kept and a port to keep it through, which
// go to the realm. A second realm would not find the first one's workspace, so
// this frame starts one and refuses the next.

import { PATHS, REALM_INIT_BINARIES, REALM_LISTENING, fromFrame, readRealmInitTools } from '../../messages/messages.ts';
import type { FromFrame } from '../../messages/messages.ts';

const meta = document.querySelector('meta[name="fwa-app-origin"]');
const appOrigin = meta instanceof HTMLMetaElement ? meta.content : '';
if (appOrigin === '') throw new Error('the frame was served without the app origin it belongs to');
// The origin this document runs with: an opaque one when the page sandboxed it so, whatever its address says.
const opaque = self.origin === 'null';
if (appOrigin === self.origin) throw new Error("the sandbox frame is on the app's own origin");
if (window.parent === window) throw new Error('the sandbox frame is not inside the app');

/**
 * How long a realm's Worker is given to run its script and say it listens
 * (`REALM_LISTENING`). One that has not by then is ended, saying so: the agent
 * would otherwise wait for its answer for ever, and the page show "Opening…".
 */
const REALM_LISTEN_WAIT_MS = 30_000;

let control: MessagePort | undefined;
let running: { readonly generation: number; readonly worker: Worker } | undefined;
/**
 * In an opaque origin: where the realm's script is, made from the bytes the
 * page gave; whether a realm was started; and, when the page keeps the
 * workspace, the port to it and the database it kept.
 */
let opaqueRealm: { readonly url: string; started: boolean; readonly saves: MessagePort | undefined; readonly stored: ArrayBuffer | undefined } | undefined;

function report(message: FromFrame): void {
  control?.postMessage(fromFrame.encode(message));
}

function end(detail: string): void {
  const realm = running;
  if (realm === undefined) return;
  running = undefined;
  realm.worker.terminate();
  report({ kind: 'Ended', generation: realm.generation, detail });
}

function buffersOf(init: unknown): ArrayBuffer[] {
  if (typeof init !== 'object' || init === null) return [];
  const found: ArrayBuffer[] = [];
  for (const name of REALM_INIT_BINARIES) {
    const value: unknown = Reflect.get(init, name);
    if (value instanceof ArrayBuffer) found.push(value);
  }
  for (const tool of readRealmInitTools(Reflect.get(init, 'wasiTools')) ?? []) found.push(tool.wasm);
  return found;
}

function onControl(event: MessageEvent<unknown>): void {
  const data = event.data;
  if (typeof data !== 'object' || data === null) return;
  const kind: unknown = Reflect.get(data, 'kind');
  const generation: unknown = Reflect.get(data, 'generation');
  if (typeof generation !== 'number') return;
  if (kind === 'Kill') {
    if (running?.generation === generation) end('killed');
    return;
  }
  if (kind !== 'Start') return;
  // One realm at a time: the database has one owner.
  end('replaced by a new realm');
  const port = event.ports[0];
  if (port === undefined) {
    report({ kind: 'Ended', generation, detail: 'the start message carried no port for the realm' });
    return;
  }
  let worker: Worker;
  let kept: { readonly ports: MessagePort[]; readonly stored: ArrayBuffer[] } = { ports: [], stored: [] };
  if (opaqueRealm === undefined) {
    worker = new Worker(PATHS.realmWorker, { type: 'module', name: `realm-${generation}` });
  } else {
    if (opaqueRealm.started) {
      report({ kind: 'Ended', generation, detail: 'the workspace was held in the memory of the realm that ended, and is gone: this deployment has no storage for it, so no realm is started again' });
      return;
    }
    opaqueRealm.started = true;
    if (opaqueRealm.saves !== undefined) kept = { ports: [opaqueRealm.saves], stored: opaqueRealm.stored === undefined ? [] : [opaqueRealm.stored] };
    // A classic script: a module Worker cannot be started from a blob in an opaque origin.
    worker = new Worker(opaqueRealm.url, { name: `realm-${generation}` });
  }
  running = { generation, worker };
  // An uncaught error leaves a realm nobody can trust to answer: it is ended, and the agent starts another (K1).
  worker.addEventListener('error', (fault) => {
    if (running?.worker === worker) end(`the realm failed: ${fault.message === '' ? 'its script could not be run' : fault.message}`);
  });
  const init: unknown = Reflect.get(data, 'init');
  // The start is sent once the realm says it listens: posted before its script has run, it can be lost (WebKit, a module Worker).
  const timer = setTimeout(() => {
    if (running?.worker === worker) end(`the realm's Worker did not run its script within ${REALM_LISTEN_WAIT_MS / 1000} seconds of being started`);
  }, REALM_LISTEN_WAIT_MS);
  const listening = (heard: MessageEvent<unknown>): void => {
    if (heard.data !== REALM_LISTENING) return;
    worker.removeEventListener('message', listening);
    clearTimeout(timer);
    if (running?.worker !== worker) return;
    worker.postMessage({ appOrigin, init, stored: kept.stored[0] }, [port, ...kept.ports, ...buffersOf(init), ...kept.stored]);
  };
  worker.addEventListener('message', listening);
}

window.addEventListener('message', (event) => {
  // Only the page this frame sits in, on the origin this frame was served for, is listened to, and once.
  if (event.source !== window.parent || event.origin !== appOrigin || control !== undefined) return;
  const port = event.ports[0];
  if (port === undefined) return;
  if (opaque) {
    const gift = (name: string): unknown => (typeof event.data === 'object' && event.data !== null ? Reflect.get(event.data, name) : undefined);
    const script = gift('realmScript');
    const stored = gift('stored');
    if (!(script instanceof ArrayBuffer)) throw new Error('the page gave this opaque frame no script for the realm');
    opaqueRealm = { url: URL.createObjectURL(new Blob([script], { type: 'text/javascript' })), started: false, saves: event.ports[1], stored: stored instanceof ArrayBuffer ? stored : undefined };
  }
  control = port;
  port.onmessage = onControl;
});

window.parent.postMessage('fwa-frame-ready', appOrigin);
