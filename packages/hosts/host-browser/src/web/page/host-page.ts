// The page of the browser host (7.3), as the shipped page (`main.ts`) and the
// demo (`../demo/demo-page.ts`) both run it. It shows the session with the web
// client's own views (21.4), and it supervises: it starts the agent's Worker,
// makes the sandbox frame the agent asks for, and starts the Worker again when
// it fails (K1). It holds no state of the session: a reload loses nothing.
//
// The page is on the app origin. The frame it makes is on the sandbox origin
// and is given no more than a message port, which the page hands on to the
// agent without reading it. On a static host the frame's origin is an opaque
// one (`browser.sandboxOrigin` "null"): the page then also hands the frame the
// realm's script, which such a frame cannot load itself, and the workspace is
// in the realm's memory. The page may keep that workspace for the realm
// (`keepWorkspace`, the demo): it hands the realm what it kept, and keeps each
// database the realm sends. An agent that fails is not started again, since
// its realm cannot be.

import type { Option } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { Page, message, need, showScreen } from '@fwa/ui-web/page';
import type { HomeApi } from '@fwa/ui-web/page';
import { PATHS, fromAgent, readWorkspaceSave, toAgent } from '../../messages/messages.ts';
import type { SecretKeeping, ToAgent, WorkspaceSaved } from '../../messages/messages.ts';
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
/** How long the agent's Worker is given to answer `Close` before it is ended all the same. */
const CLOSE_WAIT_MS = 5_000;
/**
 * How long one step of opening the session (`Opening`) may go on before the
 * page gives up on the agent, ends it and says which step it was at. Nothing
 * else bounds some of them: without this, an agent waiting for an answer that
 * never comes leaves the page at "Opening…" for ever, saying nothing.
 */
const OPEN_STEP_WAIT_MS = 60_000;

/** The sandbox origin of a static host: an opaque origin, which is how the browser writes one. */
export const OPAQUE_ORIGIN = 'null';

const gateForm = need('#gate-form', HTMLFormElement);

/** Shows one thing in place of the session: why it is not open, or what is needed to open it. */
export function showGate(...content: (Node | string)[]): void {
  const heading = document.createElement('h1');
  heading.id = 'gate-heading';
  heading.tabIndex = -1;
  heading.textContent = 'fun-with-agents';
  gateForm.onsubmit = null;
  gateForm.replaceChildren(heading, ...content);
  showScreen('Gate');
  // The focus goes to the first field to fill, or else to the heading, so that what the gate now says is read from its start (A14).
  (gateForm.querySelector('input') ?? heading).focus();
}

export function paragraph(text: string, role?: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.textContent = text;
  if (role !== undefined) p.setAttribute('role', role);
  return p;
}

/** One secret's value, by the name the agent stores it under. */
export interface GivenSecret {
  readonly name: string;
  readonly value: string;
}

/** Where a page keeps the workspace of an opaque realm between visits. */
export interface WorkspaceKeeper {
  /** The database kept before, read when the sandbox is opened. */
  readonly stored: () => Promise<Option<ArrayBuffer>>;
  /** Keeps a database the realm has committed, and says whether it did. It says why not itself, and does not fail. */
  readonly save: (database: ArrayBuffer) => Promise<WorkspaceSaved['kept']>;
}

export interface HostPageOptions {
  /** The script of the agent's Worker, relative to the page. */
  readonly agentScript: string;
  /** Who keeps an opaque realm's workspace: no one, or the page (the demo). */
  readonly keepWorkspace: Option<WorkspaceKeeper>;
  /**
   * What the page does when the agent asks for secrets it does not hold: the
   * shipped page asks the person in the gate; the demo hands over the key the
   * visitor gave. `give` is called once, with a value for each name.
   */
  readonly secretsAsked: (names: readonly string[], give: (values: readonly GivenSecret[], keep: SecretKeeping) => void) => void;
  /** Told when the session opens, after the views are shown. */
  readonly opened: () => void;
  /** A first message the empty session offers as a button (the demo's); none when absent. */
  readonly suggestion?: string;
  /** The sessions this page's session is one of (the demo's), shown in the Sessions side bar; none when absent. */
  readonly home?: HomeApi;
  /** Told each message the visitor sent that the agent accepted. */
  readonly sent?: (text: string) => void;
}

export interface HostPage {
  /**
   * Ends the agent's Worker and its realm, and says why in the gate. The
   * Worker is first asked to close (`Close`), so that it is not ended while
   * it opens its database files; it settles once the Worker is ended.
   */
  readonly stop: (why: string) => Promise<void>;
  /**
   * Ends the agent's Worker and its realm, as `stop` does, and removes the
   * session's views without showing the gate, so that this document can show
   * another session. Nothing of this one draws on the page afterwards.
   */
  readonly close: () => Promise<void>;
  /** Starts the agent's Worker anew, as at the first start; it recovers the session from its log (K1). */
  readonly restart: () => void;
}

/**
 * Asks the browser once to keep this origin's storage, the session's log and
 * memory, when it runs short of space rather than clearing it as it may clear
 * a cache. Whether it does is the browser's choice: some decide by how the site
 * is used, Firefox asks the user. The answer is logged and nothing waits for
 * it. The sandbox origin's storage is embedded in this page and asks nothing.
 */
let persistenceAsked = false;
function askToKeepStorage(): void {
  if (persistenceAsked) return;
  persistenceAsked = true;
  const storage = typeof navigator.storage?.persist === 'function' ? navigator.storage : undefined;
  if (storage === undefined) return;
  storage
    .persisted()
    .then((already) => already || storage.persist())
    .then(
      (kept) => console.info(kept ? "[storage] the browser keeps this site's storage when space runs short" : "[storage] the browser may clear this site's storage when space runs short"),
      () => undefined,
    );
}

/** Starts the agent's Worker and supervises it. */
export function startHostPage(options: HostPageOptions): HostPage {
  let worker: Worker | undefined;
  let frame: HTMLIFrameElement | undefined;
  let failedStarts = 0;
  let shown: Page | undefined;
  /** Set by `close`: from then on this host page shows nothing. */
  let closed = false;
  /** Whether the sandbox is an opaque frame, whose realm holds the workspace in memory. */
  let opaqueSandbox = false;

  function tell(to: ToAgent, transfer: Transferable[] = []): void {
    worker?.postMessage(toAgent.encode(to), transfer);
  }

  const api = new PortApi((id, call) => tell({ kind: 'Call', id, call }), options.sent);

  /**
   * What the frame is handed with its port: nothing more, or, in an opaque
   * origin, the realm's script, and, when this page keeps the workspace, what
   * it kept and the port the realm sends its database on.
   */
  async function frameGift(origin: string): Promise<{ readonly data: unknown; readonly transfer: Transferable[] }> {
    if (origin !== OPAQUE_ORIGIN) return { data: 'fwa-control', transfer: [] };
    const response = await fetch(PATHS.realmWorker, { cache: 'no-cache', credentials: 'omit' });
    if (!response.ok) throw new Error(`${PATHS.realmWorker} could not be read: ${response.status}`);
    const realmScript = await response.arrayBuffer();
    if (options.keepWorkspace.kind === 'None') return { data: { realmScript }, transfer: [realmScript] };
    const keeper = options.keepWorkspace.value;
    const stored = await keeper.stored();
    const saves = new MessageChannel();
    // One save at a time: the realm sends the next only once this one is answered. What it sends is untrusted.
    saves.port1.onmessage = (event: MessageEvent<unknown>) => {
      const save = readWorkspaceSave(event.data);
      if (save === undefined) {
        console.warn('[sandbox] the realm sent a save that does not parse');
        return;
      }
      void keeper.save(save.database).then((kept) => {
        const answer: WorkspaceSaved = { kind: 'Saved', sequence: save.sequence, kept };
        saves.port1.postMessage(answer);
      });
    };
    const kept = stored.kind === 'Some' ? [stored.value] : [];
    return { data: { realmScript, stored: kept[0] }, transfer: [realmScript, ...kept, saves.port2] };
  }

  /** Makes the sandbox frame anew and hands the agent the port to it. Any earlier frame, and the realm in it, is ended first. */
  function openSandbox(origin: string, asked: Worker): void {
    frame?.remove();
    if (origin === location.origin) {
      tell({ kind: 'SandboxFailed', detail: 'the sandbox origin is this page’s own origin' });
      return;
    }
    opaqueSandbox = origin === OPAQUE_ORIGIN;
    const made = document.createElement('iframe');
    frame = made;
    made.hidden = true;
    made.title = 'workspace sandbox';
    // Scripts, on the frame's own origin, and nothing else: no windows, no forms, no navigating this page.
    // A static host has one origin, so there the frame is given none: it runs in an opaque origin of its own.
    made.setAttribute('sandbox', opaqueSandbox ? 'allow-scripts' : 'allow-scripts allow-same-origin');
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
    const gift = frameGift(origin);
    // Its failure is reported once the frame is ready; a frame that never answers is reported by the timer, so it is not left unhandled.
    gift.catch(() => undefined);
    const ready = (event: MessageEvent<unknown>): void => {
      if (event.source !== made.contentWindow || event.origin !== origin || event.data !== 'fwa-frame-ready') return;
      window.removeEventListener('message', ready);
      gift.then(
        ({ data, transfer }) => {
          const channel = new MessageChannel();
          // An opaque origin cannot be named as the target: the message goes to the document this frame was just heard from.
          made.contentWindow?.postMessage(data, opaqueSandbox ? '*' : origin, [channel.port2, ...transfer]);
          settle(undefined, channel.port1);
        },
        (cause: unknown) => settle(`the realm's script could not be read: ${message(cause)}`),
      );
    };
    const timer = setTimeout(() => settle(`the frame at ${origin} did not answer within ${FRAME_WAIT_MS / 1000} seconds`), FRAME_WAIT_MS);
    window.addEventListener('message', ready);
    made.src = opaqueSandbox ? PATHS.frame : `${origin}/${PATHS.frame}`;
    document.body.append(made);
  }

  async function openViews(): Promise<void> {
    showScreen('App');
    // After the agent was started again the views are already there, and follow again by themselves (A4).
    if (shown !== undefined) return;
    const info = await api.session();
    if (closed) return;
    shown = new Page(api, info, { ...(options.suggestion === undefined ? {} : { suggestion: options.suggestion }), ...(options.home === undefined ? {} : { home: options.home }) });
    shown.start();
  }

  function end(why: string): void {
    const running = worker;
    worker = undefined;
    running?.terminate();
    frame?.remove();
    frame = undefined;
    api.lost(why);
  }

  /**
   * Asks `running` to close, and settles when it answers, fails, or has not
   * answered in CLOSE_WAIT_MS. Ended while it opens its database files, it
   * could leave a file of SQLite's in the origin's storage (`sqlite.ts`).
   */
  function closeAgent(running: Worker): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        running.removeEventListener('message', heard);
        running.removeEventListener('error', done);
        resolve();
      };
      const heard = (event: MessageEvent<unknown>): void => {
        const parsed = typeof event.data === 'string' ? parseJson(fromAgent, event.data) : undefined;
        if (parsed !== undefined && parsed.ok && parsed.value.kind === 'Closed') done();
      };
      const timer = setTimeout(() => {
        console.warn(`[agent] did not answer Close in ${CLOSE_WAIT_MS / 1000} seconds, and is ended all the same`);
        done();
      }, CLOSE_WAIT_MS);
      running.addEventListener('message', heard);
      running.addEventListener('error', done);
      running.postMessage(toAgent.encode({ kind: 'Close' }));
    });
  }

  function startAgent(): void {
    // A classic script, not a module: see `ScriptKind` in the build.
    const started = new Worker(options.agentScript, { name: 'agent' });
    worker = started;
    /** When this Worker said the session was open. */
    let readyAt: number | undefined;
    /** The step of opening it is at, and the timer that gives up on it (`OPEN_STEP_WAIT_MS`); none while a person is asked for keys or once it is open. */
    let step = "starting the agent's Worker";
    let stepTimer: ReturnType<typeof setTimeout> | undefined;
    const unwatched = (): void => {
      clearTimeout(stepTimer);
      stepTimer = undefined;
    };
    const watched = (now: string): void => {
      step = now;
      clearTimeout(stepTimer);
      stepTimer = setTimeout(() => abandon(`nothing happened for ${OPEN_STEP_WAIT_MS / 1000} seconds while ${step}`), OPEN_STEP_WAIT_MS);
    };
    /** Ends an agent that is stuck opening the session, and says where it was stuck. It is not started again: it would be stuck again. */
    const abandon = (why: string): void => {
      if (worker !== started) return;
      worker = undefined;
      const sandbox = frame;
      frame = undefined;
      console.error(`[agent] ${why}`);
      showGate(paragraph(`Couldn't open session: ${why}`, 'alert'));
      api.lost(why);
      // Asked to close first, so that it is not ended while it opens its database files.
      void closeAgent(started).then(() => {
        started.terminate();
        sandbox?.remove();
      });
    };
    watched(step);
    const restart = (why: string): void => {
      if (worker !== started) return;
      unwatched();
      end(`the agent was started again: ${why}`);
      if (opaqueSandbox) {
        showGate(paragraph(`Agent stopped: ${why}. Reload.`, 'alert'));
        return;
      }
      if (readyAt !== undefined && Date.now() - readyAt >= STEADY_MS) failedStarts = 0;
      failedStarts += 1;
      if (failedStarts > MAX_FAILED_STARTS) {
        showGate(paragraph(`Agent keeps failing: ${why}`, 'alert'));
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
          unwatched();
          showGate(paragraph(`Couldn't open session: ${from.detail}`, 'alert'));
          return;
        case 'NeedSecrets':
          // A person may take their time.
          unwatched();
          options.secretsAsked(from.names, (values, keep) => {
            if (worker !== started) return;
            watched('keeping the keys given');
            tell({ kind: 'Secrets', values, keep });
          });
          return;
        case 'Opening':
          watched(from.step);
          return;
        case 'OpenSandbox':
          watched(`waiting for the sandbox frame at ${from.origin}`);
          openSandbox(from.origin, started);
          return;
        case 'Ready':
          unwatched();
          readyAt = Date.now();
          askToKeepStorage();
          openViews().then(
            () => {
              if (!closed) options.opened();
            },
            (cause: unknown) => {
              if (!closed) showGate(paragraph(`Couldn't open session: ${message(cause)}`, 'alert'));
            },
          );
          return;
        case 'Reply':
          api.deliver(from.id, from.reply);
          return;
        case 'Diagnostic':
          console.warn(`[agent] ${from.text}`);
          return;
        case 'Closed':
          // Heard by `closeAgent`, which asked for it.
          return;
      }
    });
  }

  /** Ends the agent's Worker, once it has closed, and the sandbox frame. */
  async function halt(why: string): Promise<void> {
    const running = worker;
    // From here the Worker is told nothing more and is not started again, whatever it does.
    worker = undefined;
    if (running !== undefined) {
      await closeAgent(running);
      running.terminate();
    }
    end(why);
  }

  startAgent();
  return {
    stop: async (why) => {
      await halt(why);
      showGate(paragraph(why, 'status'));
    },
    close: async () => {
      closed = true;
      // The views go first, so that nothing of this session reacts to its agent ending.
      shown?.dispose();
      shown = undefined;
      await halt('another session is shown');
    },
    restart: () => {
      failedStarts = 0;
      startAgent();
    },
  };
}
