// The page of the browser host (7.3). It shows the session with the web
// client's own views (21.4), and it supervises: it starts the agent's Worker,
// makes the sandbox frame the agent asks for, and starts the Worker again when
// it fails (K1). It holds no state of the session: a reload loses nothing.
//
// The page is on the app origin. The frame it makes is on the sandbox origin
// and is given no more than a message port, which the page hands on to the
// agent without reading it.

import { parseJson } from '@fwa/codec';
import { Page, message, need, preparePage, showScreen } from '@fwa/ui-web/page';
import { PATHS, SECRETS_DIRECTORY, fromAgent, toAgent } from '../../messages/messages.ts';
import type { ToAgent } from '../../messages/messages.ts';
import { PortApi } from './client-port.ts';

/** How long the sandbox frame is waited for. */
const FRAME_WAIT_MS = 30_000;
/** How many times in a row the agent's Worker is started again after failing before it had run steadily. */
const MAX_FAILED_STARTS = 3;
/**
 * How long an agent's Worker must have run since it opened the session for its
 * failure to start the count afresh. One that fails sooner, before the session
 * opened or soon after, counts toward the limit: a failure that comes back each
 * time the session opens is a loop like any other.
 */
const STEADY_MS = 60_000;

const gateForm = need('#gate-form', HTMLFormElement);

let worker: Worker | undefined;
let frame: HTMLIFrameElement | undefined;
let failedStarts = 0;
let shown: Page | undefined;

function tell(to: ToAgent, transfer: Transferable[] = []): void {
  worker?.postMessage(toAgent.encode(to), transfer);
}

const api = new PortApi((id, call) => tell({ kind: 'Call', id, call }));

/** Shows one thing in place of the session: why it is not open, or what is needed to open it. */
function showGate(...content: (Node | string)[]): void {
  const heading = document.createElement('h1');
  heading.id = 'gate-heading';
  heading.tabIndex = -1;
  heading.textContent = 'fun-with-agents';
  gateForm.replaceChildren(heading, ...content);
  showScreen('Gate');
  // The focus goes to the first field to fill, or else to the heading, so that what the gate now says is read from its start (A14).
  (gateForm.querySelector('input') ?? heading).focus();
}

function paragraph(text: string, role?: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.textContent = text;
  if (role !== undefined) p.setAttribute('role', role);
  return p;
}

/**
 * Values given in the address, as `#secret.NAME=value`. They are taken out of
 * the address before anything else runs, are given to nothing but the agent's
 * Worker when it asks for them, and are forgotten once the session is open.
 */
function takeSecretsFromAddress(): { name: string; value: string }[] {
  const fragment = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : '');
  const found: { name: string; value: string }[] = [];
  for (const [key, value] of [...fragment]) {
    if (!key.startsWith('secret.')) continue;
    fragment.delete(key);
    if (value !== '') found.push({ name: key.slice('secret.'.length), value });
  }
  if (found.length > 0) {
    const rest = fragment.toString();
    history.replaceState(null, '', `${location.pathname}${location.search}${rest === '' ? '' : `#${rest}`}`);
  }
  return found;
}

let fromAddress = takeSecretsFromAddress();

function askForSecrets(names: readonly string[]): void {
  const given = fromAddress.filter((entry) => names.includes(entry.name));
  if (given.length === names.length) {
    tell({ kind: 'Secrets', values: given });
    return;
  }
  const inputs = names.map((name) => {
    const label = document.createElement('label');
    label.textContent = name;
    const input = document.createElement('input');
    input.className = 'fwa-input';
    input.type = 'password';
    input.autocomplete = 'off';
    input.required = true;
    input.name = name;
    input.value = given.find((entry) => entry.name === name)?.value ?? '';
    label.append(input);
    return { name, label, input };
  });
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'fwa-button fwa-button--primary';
  submit.textContent = 'Keep these and open the session';
  showGate(
    paragraph('This browser runs the agent itself. It needs the values below once; they are kept in this site’s own storage and are given to nothing else in the page.'),
    ...inputs.map((entry) => entry.label),
    submit,
  );
  gateForm.onsubmit = (event) => {
    event.preventDefault();
    gateForm.onsubmit = null;
    tell({ kind: 'Secrets', values: inputs.map((entry) => ({ name: entry.name, value: entry.input.value.trim() })) });
    showGate(paragraph('Opening the session.', 'status'));
  };
}

/** Makes the sandbox frame anew and hands the agent the port to it. Any earlier frame, and the realm in it, is ended first. */
function openSandbox(origin: string, asked: Worker): void {
  frame?.remove();
  if (origin === location.origin) {
    tell({ kind: 'SandboxFailed', detail: 'the sandbox origin is this page’s own origin' });
    return;
  }
  const made = document.createElement('iframe');
  frame = made;
  made.hidden = true;
  made.title = 'workspace sandbox';
  // Scripts, on the frame's own origin, and nothing else: no windows, no forms, no navigating this page.
  made.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  let settled = false;
  const settle = (failure: string | undefined, port?: MessagePort): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    window.removeEventListener('message', ready);
    if (worker !== asked) return;
    if (failure !== undefined || port === undefined) tell({ kind: 'SandboxFailed', detail: failure ?? 'no port' });
    else tell({ kind: 'SandboxOpened' }, [port]);
  };
  const ready = (event: MessageEvent<unknown>): void => {
    if (event.source !== made.contentWindow || event.origin !== origin || event.data !== 'fwa-frame-ready') return;
    const channel = new MessageChannel();
    made.contentWindow?.postMessage('fwa-control', origin, [channel.port2]);
    settle(undefined, channel.port1);
  };
  const timer = setTimeout(() => settle(`the frame at ${origin} did not answer within ${FRAME_WAIT_MS / 1000} seconds`), FRAME_WAIT_MS);
  window.addEventListener('message', ready);
  made.src = `${origin}${PATHS.frame}`;
  document.body.append(made);
}

async function openViews(): Promise<void> {
  showScreen('App');
  // After the agent was started again the views are already there, and follow again by themselves (A4).
  if (shown !== undefined) return;
  const info = await api.session();
  shown = new Page(api, info);
  shown.start();
}

function startAgent(): void {
  const started = new Worker(PATHS.agentWorker, { type: 'module', name: 'agent' });
  worker = started;
  /** When this Worker said the session was open. */
  let readyAt: number | undefined;
  const restart = (why: string): void => {
    if (worker !== started) return;
    started.terminate();
    worker = undefined;
    frame?.remove();
    frame = undefined;
    api.lost(`the agent was started again: ${why}`);
    if (readyAt !== undefined && Date.now() - readyAt >= STEADY_MS) failedStarts = 0;
    failedStarts += 1;
    if (failedStarts > MAX_FAILED_STARTS) {
      showGate(paragraph(`The agent failed ${failedStarts} times in a row, each before it had run for ${STEADY_MS / 1000} seconds with the session open, and is not started again. The last failure: ${why}`, 'alert'));
      return;
    }
    console.warn(`[agent] started again: ${why}`);
    startAgent();
  };
  // An uncaught error leaves an agent nobody can trust: it is ended and started again, and recovers from its log (K1, K2).
  started.addEventListener('error', (fault) => restart(fault.message === '' ? 'its script could not be run' : fault.message));
  started.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (worker !== started) return;
    const parsed = typeof event.data === 'string' ? parseJson(fromAgent, event.data) : undefined;
    if (parsed === undefined || !parsed.ok) {
      restart('it sent a message that does not parse');
      return;
    }
    const from = parsed.value;
    switch (from.kind) {
      case 'Refused':
        showGate(paragraph(`The session cannot be opened: ${from.detail}`, 'alert'));
        return;
      case 'NeedSecrets':
        askForSecrets(from.names);
        return;
      case 'OpenSandbox':
        openSandbox(from.origin, started);
        return;
      case 'Ready':
        readyAt = Date.now();
        fromAddress = [];
        openViews().catch((cause: unknown) => showGate(paragraph(`The session opened and could not be shown: ${message(cause)}`, 'alert')));
        return;
      case 'Reply':
        api.deliver(from.id, from.reply);
        return;
      case 'Diagnostic':
        console.warn(`[agent] ${from.text}`);
        return;
    }
  });
}

/**
 * Forgets the keys, or the relay's token, this origin keeps (24.4), and asks
 * for them again: the way to replace one that was mistyped. The agent's Worker
 * read them when it started, so it is ended first and started anew once the
 * files are gone; it then asks for them as at the first start, and recovers
 * the session from its log (K1).
 */
async function forgetSecrets(): Promise<void> {
  const running = worker;
  worker = undefined;
  running?.terminate();
  frame?.remove();
  frame = undefined;
  api.lost('the stored keys were forgotten, and the agent is started again');
  showGate(paragraph('Forgetting the stored keys.', 'status'));
  try {
    await (await navigator.storage.getDirectory()).removeEntry(SECRETS_DIRECTORY, { recursive: true });
  } catch (cause) {
    if (!(cause instanceof DOMException && cause.name === 'NotFoundError')) {
      showGate(paragraph(`The stored keys could not be forgotten: ${message(cause)}`, 'alert'));
      return;
    }
  }
  failedStarts = 0;
  fromAddress = [];
  startAgent();
}

const forget = document.createElement('button');
forget.type = 'button';
forget.id = 'forget-secrets';
forget.className = 'fwa-button fwa-button--link';
forget.textContent = 'Forget stored keys';
forget.addEventListener('click', () => void forgetSecrets());
need('#identity', HTMLElement).after(forget);

preparePage();
showGate(paragraph('Opening the session.', 'status'));
startAgent();
