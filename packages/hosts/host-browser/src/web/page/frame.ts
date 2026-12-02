// The frame on the sandbox origin (7.3, section 11). A Worker has the origin
// of the document that starts it, so the realm's Worker is started from here,
// a document of the sandbox origin, and never from the app's page.
//
// The frame does three things: it takes one port from the page that embeds it,
// starts a realm when the agent asks over that port, and ends the realm when
// asked. Ending is `terminate`, which stops the Worker whatever it is doing:
// that is the hard kill (7.1). Nothing committed is lost, because the next
// realm opens the same database.

import { PATHS, REALM_INIT_BINARIES, fromFrame, readRealmInitTools } from '../../messages/messages.ts';
import type { FromFrame } from '../../messages/messages.ts';

const meta = document.querySelector('meta[name="fwa-app-origin"]');
const appOrigin = meta instanceof HTMLMetaElement ? meta.content : '';
if (appOrigin === '') throw new Error('the frame was served without the app origin it belongs to');
if (appOrigin === location.origin) throw new Error("the sandbox frame is on the app's own origin");
if (window.parent === window) throw new Error('the sandbox frame is not inside the app');

let control: MessagePort | undefined;
let running: { readonly generation: number; readonly worker: Worker } | undefined;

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
  const worker = new Worker(PATHS.realmWorker, { type: 'module', name: `realm-${generation}` });
  running = { generation, worker };
  // An uncaught error leaves a realm nobody can trust to answer: it is ended, and the agent starts another (K1).
  worker.addEventListener('error', (fault) => {
    if (running?.worker === worker) end(`the realm failed: ${fault.message === '' ? 'its script could not be run' : fault.message}`);
  });
  const init: unknown = Reflect.get(data, 'init');
  worker.postMessage({ appOrigin, init }, [port, ...buffersOf(init)]);
}

window.addEventListener('message', (event) => {
  // Only the page this frame sits in, on the origin this frame was served for, is listened to, and once.
  if (event.source !== window.parent || event.origin !== appOrigin || control !== undefined) return;
  const port = event.ports[0];
  if (port === undefined) return;
  control = port;
  port.onmessage = onControl;
});

window.parent.postMessage('fwa-frame-ready', appOrigin);
