// The demo's page (`/demo/` on the project's site): the browser host from
// static files, with no server behind it. The visitor chooses how the agent
// gets its model, then the page supervises the agent as the shipped page does
// (`../page/host-page.ts`):
//
//   the scripted demo  a fixed script plays the model, with no key and no
//                      network (`scripted-agent.ts`);
//   your API key       the shipped agent with the vendors' SDKs, which calls
//                      Claude or OpenAI from this browser through its egress
//                      proxy (`key-agent.ts`).
//
// The chooser shows two choices and Start; the key's fields appear only when
// "Your API key" is chosen, and help is in a tooltip or a `<details>`, so the
// first screen is a choice and one button.
//
// A key is held as the shipped page holds one: the agent asks the page for it
// (`NeedSecrets`) and keeps it where it is told. Here that is the agent's
// memory unless the visitor ticks "Remember key", and then the app origin's
// storage, the one place the shipped page keeps keys (24.4). It is never put
// in the address, the log or anything the page writes itself.
//
// The site has one origin, so the sandbox is an opaque frame and the realm's
// workspace is in its memory (`browser.sandboxOrigin` "null"). The page keeps
// it in this browser beside the agent's log (`demo-storage.ts`), so a reload
// continues the session. It does so without asking when nothing has to be
// asked: with the scripted demo, or a remembered key. "Clear data" removes all
// of it: one button, in the chooser's footer and, while a session is shown, in
// the session's top bar beside the "Scripted" badge.
//
// The demo keeps many sessions (design 32.6), each with a workspace of its own
// (28.9): `?session=<name>` opens one, and a visit without it opens the one
// opened last. The Sessions side bar lists them, pins them and makes new ones;
// `?sessions` lists them alone, as a phone shows them. Another session is shown
// in the same document, with no reload: the one shown is closed, its views
// removed, and the address changed as a link would change it, so that Back
// returns to it. A new session is named for the visitor and started as the one
// before it was, when nothing need be asked: the scripted demo, or a remembered
// key. The top bar also offers the other way to get a model, in a new session.
//
// A call to the vendor's API goes from this browser to another origin, which a
// browser allows only when that API says so (CORS). The chooser says what that
// takes, and that a backend between the page and the vendor is what works in
// practice.

import { button, el, icon, iconButton, notice, openDialog, statusBadge, Toaster, tooltip } from '@fwa/design';
import { client, parseJson } from '@fwa/codec';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { freshSessionName } from '@fwa/ui-web';
import { SessionsView, message, need, preparePage } from '@fwa/ui-web/page';
import type { HomeApi } from '@fwa/ui-web/page';
import { paragraph, showGate, startHostPage } from '../page/host-page.ts';
import type { HostPage } from '../page/host-page.ts';
import { DEMO_BOOT, DEMO_KEY_NAMES, DEMO_SCRIPTS, DEMO_VENDORS, LOG_PARAMETER, WORKSPACE_ID_PARAMETER, demoSettings } from './boot.ts';
import type { DemoSettings, DemoVendor } from './boot.ts';
import {
  FIRST_SESSION,
  changeListed,
  forgetEverything,
  forgetKey,
  forgetSession,
  holdsAnything,
  isRemembered,
  lastOpened,
  placeOf,
  readListed,
  readStored,
  recordSession,
  rememberWorkspaceId,
  rememberedWorkspaceId,
  setLastOpened,
  unlist,
  workspaceKeeper,
} from './demo-storage.ts';
import type { DemoAgent, DemoKeeper, SessionPlace, SessionRecord, StoreProblem } from './demo-storage.ts';

const VENDOR_LABELS: { readonly [vendor in DemoVendor]: string } = { claude: 'Claude (Anthropic)', openai: 'OpenAI' };
const API_HOSTS: { readonly [vendor in DemoVendor]: string } = { claude: 'api.anthropic.com', openai: 'api.openai.com' };
const WORKSPACES_PAGE = 'https://platform.claude.com/settings/workspaces';
/** The first message the empty demo session offers. */
const SUGGESTION = 'Show me what you can do.';
/** How long a warning that the workspace is no longer stored stays, unless the pointer or the focus holds it. */
const STORE_WARNING_MS = 20_000;

type Choice =
  | { readonly kind: 'Scripted' }
  | { readonly kind: 'OwnKey'; readonly vendor: DemoVendor; readonly key: string; readonly remember: boolean; readonly workspace: string };

/** A session stored in this browser, to be continued. */
interface Resumed {
  readonly record: SessionRecord;
  readonly database: ArrayBuffer;
}

const gateForm = need('#gate-form', HTMLFormElement);

// --- which session, and the list of them (design 32.6) -------------------------------------------------------

/** What the address asks for: the list alone (`?sessions`), or a session, the one it names or else the one opened last. */
function addressed(): { readonly listing: boolean; readonly session: string } {
  const address = new URLSearchParams(location.search);
  return { listing: address.has('sessions'), session: address.get('session') ?? lastOpened() };
}

const first = addressed();
/** `?sessions`: the list alone, with no session started. */
let listing = first.listing;
/** The session this page shows. */
let current = first.session;
/** Where it is kept. Worked out when it is first needed, so that a name no session can have stops it before anything is stored. */
let place: SessionPlace | undefined;

function here(): SessionPlace {
  place ??= placeOf(current);
  return place;
}

function sessionAddress(name: string): string {
  return `?session=${encodeURIComponent(name)}`;
}

/**
 * Names `session` in the address, when the address names none (the demo's
 * own address opens the session opened last), so that Back to this entry
 * shows it, whichever was opened last since. Called when the session is
 * chosen, never after a wait: an address that names a session, or the list,
 * is left as it is, being this entry's own or, after a Back, another's.
 */
function nameAddress(session: string): void {
  const address = new URLSearchParams(location.search);
  if (address.has('session') || address.has('sessions')) return;
  history.replaceState(history.state, '', `${sessionAddress(session)}${location.hash}`);
}

/** The start of a message as a session's title: one line, cut at the length the list shows. */
function titleOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= client.MAX_SESSION_TITLE ? flat : `${flat.slice(0, client.MAX_SESSION_TITLE - 1)}…`;
}

/** The sessions this browser keeps, as the Sessions side bar and `?sessions` show them. Each has a workspace of its own. */
const demoHome: HomeApi = {
  get current() {
    return listing ? undefined : current;
  },
  homeAddress: '?sessions',
  home: () => Promise.resolve(listedHome()),
  ask: (request) => Promise.resolve(askHome(request)),
  open: (name) => void showSession(name, none).catch(couldNotShow),
};

function listedHome(): client.Home {
  return {
    sessions: readListed().map((entry) => ({
      name: entry.name,
      open: !listing && entry.name === current ? 'Here' : 'Closed',
      atRest: true,
      lastAt: entry.lastAt,
      title: entry.title,
      workspace: none,
      pinned: entry.pinned,
    })),
    workspaces: { kind: 'NotOffered', reason: 'each session in the demo has a workspace of its own' },
  };
}

function askHome(request: client.HomeRequest): client.HomeAnswer {
  const refused = (reason: string): client.HomeAnswer => ({ kind: 'Refused', reason });
  try {
    switch (request.kind) {
      case 'NewSession': {
        const problem = client.homeNameProblem('session', request.name);
        if (problem.kind === 'Some') return refused(problem.value);
        if (request.workspace.kind === 'Some') return refused('each session in the demo has a workspace of its own');
        if (readListed().some((entry) => entry.name === request.name)) return refused(`there is already a session called ${request.name}`);
        // Listed now, empty: the chooser starts it when it is opened.
        changeListed(request.name, (entry) => entry);
        break;
      }
      case 'NewWorkspace':
        return refused('each session in the demo has a workspace of its own');
      case 'Pin': {
        const { target, pinned } = request;
        if (target.kind !== 'Session') return refused('the demo has no workspaces to pin');
        if (!readListed().some((entry) => entry.name === target.name)) return refused(`there is no session called ${target.name}`);
        changeListed(target.name, (entry) => ({ ...entry, pinned }));
        break;
      }
    }
  } catch (cause) {
    return refused(message(cause));
  }
  return { kind: 'Done', home: listedHome() };
}

/** The list `?sessions` shows, while it is shown: it ends at the next switch, and a dialog it opened closes then. */
let listShown: AbortController | undefined;

/** `?sessions`: the list, alone in the gate, with "Clear data" below it. */
function showSessions(): void {
  listShown = new AbortController();
  const view = new SessionsView(demoHome, { say: (text, problem) => toaster.show({ text, tone: problem ? 'danger' : 'info' }), lifetime: listShown.signal });
  view.show(listedHome());
  showGate(view.element, element('div', { className: 'demo-foot' }, element('a', { href: './', textContent: 'Back to the demo' }), clearButton));
  document.title = 'Sessions · fun-with-agents demo';
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, properties: Partial<HTMLElementTagNameMap[K]>, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const made = Object.assign(document.createElement(tag), properties);
  made.append(...children);
  return made;
}

/** One of the two ways the agent gets its model: a radio button named by its first line and described by its second. */
function choice(input: HTMLInputElement, name: string, meta: string): HTMLLabelElement {
  const nameId = `${input.id}-name`;
  const metaId = `${input.id}-meta`;
  input.setAttribute('aria-labelledby', nameId);
  input.setAttribute('aria-describedby', metaId);
  return element(
    'label',
    { className: 'demo-choice', htmlFor: input.id },
    input,
    element('span', { className: 'demo-choice-text' }, element('span', { id: nameId, className: 'demo-choice-name', textContent: name }), element('span', { id: metaId, className: 'demo-choice-meta', textContent: meta })),
  );
}

/** Text with `code` spans, as `parts` alternate plain text and code. */
function withCode(...parts: string[]): HTMLParagraphElement {
  return element('p', {}, ...parts.map((part, index) => (index % 2 === 1 ? element('code', { textContent: part }) : part)));
}

/**
 * Why a call with the visitor's key may fail, and what works in practice. The
 * page calls the vendor's API on another origin, which a browser allows only
 * when that API answers its preflight saying so (CORS).
 */
function corsNote(): HTMLDetailsElement {
  return element(
    'details',
    { id: 'demo-cors', className: 'demo-more' },
    element('summary', { textContent: 'Needs CORS; a backend works better' }),
    element(
      'div',
      { className: 'demo-more-body' },
      element('p', { textContent: "This page calls the provider's API from your browser. A browser lets a page call an API on another origin only when the API allows it (CORS); otherwise the call fails with a network error." }),
      withCode('The API must answer the preflight ', 'OPTIONS', ' request with ', `Access-Control-Allow-Origin: ${location.origin}`, ' (or ', '*', '), ', 'Access-Control-Allow-Methods: POST', ', and ', 'Access-Control-Allow-Headers', " listing the headers the call sends: ", 'content-type', ', the key\'s header (', 'x-api-key', ' or ', 'authorization', "), and the provider's version and idempotency headers."),
      withCode("Anthropic's API allows it for a call marked ", 'anthropic-dangerous-direct-browser-access: true', ', which this page sends. An API, gateway or proxy in between that does not answer so cannot be used from here.'),
      element('p', { textContent: 'In practice, put a backend between the page and the provider: a proxy on your own server that holds the key and answers CORS for this page alone. Then no key is in the browser either. fwa relay is such a proxy (Docs, the browser host).' }),
    ),
  );
}

function agentOf(chosen: Choice): DemoAgent {
  return chosen.kind === 'Scripted' ? 'scripted' : chosen.vendor;
}

// --- Clear data: one button, in the chooser's footer or in the session's top bar ----------------------------

// Shown only once something is stored: before that it offers to remove nothing.
const clearButton = iconButton('trash', 'Clear data', { attributes: { id: 'demo-clear', hidden: '' } });
const toaster = new Toaster();

/** Says that the workspace is no longer kept in this browser, or could not be. */
function sayStoreProblem(problem: StoreProblem): void {
  toaster.show(
    problem.kind === 'NotStored'
      ? { text: `Workspace not saved: ${problem.why}. A reload starts a new session.`, tone: 'warning', durationMs: STORE_WARNING_MS }
      : { text: `Couldn't save workspace: ${problem.why}. Clear data before you reload.`, tone: 'danger' },
  );
}

/** Shows "Clear data" when the demo holds anything in this browser, and hides it otherwise. */
async function showClear(): Promise<void> {
  clearButton.hidden = !(await holdsAnything());
}

/**
 * Puts "Clear data", and with the scripted demo its badge, in the session's
 * top bar, before the theme button; with them, the other way to get a model,
 * which starts a new session, since a session keeps the way it was started.
 */
function placeInSession(scripted: boolean): void {
  const bar = need('#app > header', HTMLElement);
  const group = element('div', { className: 'demo-session' });
  if (scripted) group.append(statusBadge('Scripted', 'info', { id: 'demo-scripted-label' }));
  const other: Mode = scripted ? 'Key' : 'Scripted';
  group.append(button(scripted ? 'Use your API key' : 'Scripted demo', { variant: 'quiet', attributes: { id: 'demo-switch-mode', title: 'In a new session' }, onClick: () => void newSession(other).catch(couldNotShow) }));
  group.append(clearButton);
  clearButton.hidden = false;
  bar.querySelector(':scope > .demo-session')?.remove();
  bar.insertBefore(group, bar.querySelector(':scope > .theme-slot'));
}

// --- the session that runs, and how it is started and ended --------------------------------------------

let settings: DemoSettings | undefined;
let running: { readonly host: HostPage; readonly keeper: DemoKeeper } | undefined;
/** How the session shown last was started, which a new one follows when nothing need be asked. */
let lastChoice: Choice | undefined;

/** The two ways the agent gets its model, as a visitor picks them. */
type Mode = 'Scripted' | 'Key';
/** The start under way, which a clear waits for. */
let starting: Promise<unknown> = Promise.resolve();
/** The switch under way: the last of the chain of switches, each run once the one before has ended. */
let switches: Promise<void> = Promise.resolve();

/**
 * Runs a switch of what the page shows once every earlier one has finished:
 * a switch closes what is shown and opens another, and two that overlapped
 * could leave two agents on one session's log, or one session's views over
 * another's (Back pressed twice).
 */
function switching(work: () => Promise<void>): Promise<void> {
  const run = switches.then(work);
  switches = run.catch(() => undefined);
  return run;
}

/**
 * Shows the choice of how the agent gets its model, with `preferred` chosen.
 * With `resume`, the session stored is continued, with the same agent.
 */
function showChooser(problem: string, said: string, resume: Option<Resumed>, preferred: Mode = 'Scripted'): void {
  const locked = resume.kind === 'Some' ? resume.value.record.agent : undefined;
  const keyFirst = locked === undefined ? preferred === 'Key' : locked !== 'scripted';
  const scripted = element('input', { type: 'radio', name: 'demo-mode', id: 'demo-mode-scripted', value: 'scripted', checked: !keyFirst, disabled: locked !== undefined && locked !== 'scripted' });
  const ownKey = element('input', { type: 'radio', name: 'demo-mode', id: 'demo-mode-key', value: 'key', checked: keyFirst, disabled: locked === 'scripted' });
  const modes = element('fieldset', { className: 'demo-modes' }, element('legend', { className: 'fwa-visually-hidden', textContent: 'Model' }), choice(scripted, 'Scripted demo', 'No key, offline'), choice(ownKey, 'Your API key', 'Claude or OpenAI; needs CORS'));

  const vendor = element('select', { id: 'demo-vendor', className: 'fwa-select', disabled: locked !== undefined }, ...DEMO_VENDORS.map((entry) => element('option', { value: entry, textContent: VENDOR_LABELS[entry], selected: entry === locked })));
  const key = element('input', { id: 'demo-key-input', className: 'fwa-input', type: 'password', autocomplete: 'off', spellcheck: false });
  // Where the key goes is said in the info button's tooltip, which the field is described by too.
  const info = button(icon('info'), { variant: 'quiet', attributes: { id: 'demo-key-info', 'aria-label': 'About the key' } });
  info.classList.add('fwa-button--icon');
  const keyHelp = tooltip(info, '', { role: 'description' });
  const status = element('p', { id: 'demo-key-status', className: 'demo-key-status' });
  status.setAttribute('role', 'status');
  key.setAttribute('aria-describedby', `${keyHelp.element.id} ${status.id}`);
  const forget = button('Forget key', { variant: 'quiet', attributes: { id: 'demo-forget', hidden: '' } });
  const remember = element('input', { type: 'checkbox', id: 'demo-remember' });
  const rememberRow = element('div', { className: 'demo-check' }, remember, element('label', { htmlFor: remember.id, textContent: 'Remember key' }));
  const rememberHelp = tooltip(rememberRow, 'Stored in this browser.', { role: 'description' });
  remember.setAttribute('aria-describedby', rememberHelp.element.id);
  const workspace = element('input', { id: 'demo-workspace-input', className: 'fwa-input', type: 'text', autocomplete: 'off', spellcheck: false });
  workspace.setAttribute('aria-label', 'Workspace ID');
  const workspaceField = element(
    'details',
    { id: 'demo-workspace-field', className: 'demo-more' },
    element('summary', { textContent: 'Workspace ID' }),
    element('div', { className: 'demo-more-body' }, workspace, element('a', { href: WORKSPACES_PAGE, textContent: 'Find your ID' })),
  );
  const keyFields = element(
    'div',
    { id: 'demo-key-fields', className: 'demo-key-fields', hidden: true },
    element('label', { htmlFor: vendor.id, className: 'fwa-field-label', textContent: 'Provider' }),
    vendor,
    element('div', { className: 'demo-label-row' }, element('label', { htmlFor: key.id, className: 'fwa-field-label', textContent: 'API key' }), info),
    element('div', { className: 'demo-key-row' }, key, forget),
    status,
    rememberRow,
    workspaceField,
    corsNote(),
  );

  const problemLine = element('p', { id: 'demo-problem', className: 'demo-problem', textContent: problem });
  problemLine.setAttribute('role', 'alert');
  /** Says what is wrong with a field: the field is marked, and the problem line describes it (WCAG 3.3.1). */
  const wrong = (field: HTMLInputElement, text: string): void => {
    problemLine.textContent = text;
    field.setAttribute('aria-invalid', 'true');
    const described = (field.getAttribute('aria-describedby') ?? '').split(' ').filter((id) => id !== '' && id !== problemLine.id);
    field.setAttribute('aria-describedby', [...described, problemLine.id].join(' '));
    field.focus();
  };
  for (const field of [key, workspace]) {
    const described = field.getAttribute('aria-describedby');
    field.addEventListener('input', () => {
      if (field.getAttribute('aria-invalid') !== 'true') return;
      field.removeAttribute('aria-invalid');
      if (described === null) field.removeAttribute('aria-describedby');
      else field.setAttribute('aria-describedby', described);
    });
  }

  const refresh = async (): Promise<void> => {
    keyFields.hidden = !ownKey.checked;
    const chosen = selectedVendor(vendor);
    keyHelp.setText(`Sent only to ${API_HOSTS[chosen]}. Use a key with a low spending limit.`);
    workspaceField.hidden = chosen !== 'claude';
    let held: boolean;
    // Busy while the saved key is looked for: until then, Forget key and the placeholder are not yet right.
    keyFields.setAttribute('aria-busy', 'true');
    try {
      held = await isRemembered(DEMO_KEY_NAMES[chosen]);
    } catch (cause) {
      problemLine.textContent = `Couldn't read browser storage: ${message(cause)}`;
      return;
    } finally {
      keyFields.removeAttribute('aria-busy');
    }
    forget.hidden = !held;
    key.placeholder = held ? 'Using the saved key' : '';
    if (held && chosen === 'claude' && workspace.value === '') workspace.value = rememberedWorkspaceId();
    if (workspace.value !== '') workspaceField.open = true;
  };
  scripted.addEventListener('change', () => void refresh());
  ownKey.addEventListener('change', () => void refresh());
  vendor.addEventListener('change', () => {
    status.textContent = '';
    void refresh();
  });
  forget.addEventListener('click', () => {
    forgetKey(selectedVendor(vendor)).then(
      () => {
        status.textContent = 'Key forgotten';
        workspace.value = '';
        key.focus();
        void refresh();
      },
      (cause: unknown) => {
        problemLine.textContent = `Couldn't forget key: ${message(cause)}`;
      },
    );
  });

  const about = element(
    'details',
    { className: 'demo-more demo-about' },
    element('summary', { textContent: 'About the demo' }),
    element(
      'div',
      { className: 'demo-more-body' },
      element('p', { textContent: 'Runs in your browser, with no server. The session stays here until you clear it.' }),
      element('p', { className: 'demo-links' }, element('a', { href: '../index.html', textContent: 'Site' }), element('a', { href: '../docs/index.html', textContent: 'Docs' })),
    ),
  );
  const named = current !== FIRST_SESSION || readListed().length > 1;
  showGate(
    ...(named ? [element('p', { id: 'demo-session-line', className: 'demo-session-line', textContent: `Session ${current}` })] : []),
    ...(said === '' ? [] : [notice(said, { tone: 'info', attributes: { id: 'demo-notice' } })]),
    ...(locked === undefined ? [] : [notice('Resume with your key, or clear data', { tone: 'info', attributes: { id: 'demo-resume' } })]),
    modes,
    keyFields,
    problemLine,
    element('button', { type: 'submit', className: 'fwa-button fwa-button--primary fwa-button--large demo-start', textContent: locked === undefined ? 'Start' : 'Continue' }),
    element('div', { className: 'demo-foot' }, about, ...(readListed().length > 0 ? [element('a', { href: '?sessions', id: 'demo-all-sessions', textContent: 'All sessions' })] : []), clearButton),
  );
  void refresh();
  gateForm.onsubmit = (event) => {
    event.preventDefault();
    if (scripted.checked) {
      begin({ kind: 'Scripted' }, resume);
      return;
    }
    const chosen = selectedVendor(vendor);
    const typed = key.value.trim();
    const id = chosen === 'claude' ? workspace.value.trim() : '';
    // A header value is one line of visible characters; the agent checks it again as it checks every configuration.
    if (!/^[\x21-\x7e]*$/.test(id)) {
      workspaceField.open = true;
      wrong(workspace, 'Workspace ID has spaces or symbols. Copy it again.');
      return;
    }
    isRemembered(DEMO_KEY_NAMES[chosen]).then(
      (held) => {
        if (typed === '' && !held) {
          wrong(key, locked === undefined ? 'No API key. Paste one, or choose Scripted demo.' : 'No API key. Paste one to continue.');
          return;
        }
        begin({ kind: 'OwnKey', vendor: chosen, key: typed, remember: remember.checked || (typed === '' && held), workspace: id }, resume);
      },
      (cause: unknown) => {
        problemLine.textContent = `Couldn't read browser storage: ${message(cause)}`;
      },
    );
  };
}

function selectedVendor(select: HTMLSelectElement): DemoVendor {
  const found = DEMO_VENDORS.find((vendor) => vendor === select.value);
  if (found === undefined) throw new Error(`the demo has no vendor ${select.value}`);
  return found;
}

/** The agent's script, with the vendor and the workspace ID, which are not secrets, in its address. */
function keyAgentScript(at: SessionPlace, vendor: DemoVendor, workspace: string): string {
  const query = new URLSearchParams({ vendor });
  if (workspace !== '') query.set(WORKSPACE_ID_PARAMETER, workspace);
  return withLog(at, DEMO_SCRIPTS.keyAgent, query);
}

/** An agent's script with its session's log directory in its address; the first session's is the one an agent has without. */
function withLog(at: SessionPlace, script: string, query: URLSearchParams): string {
  if (at.name !== FIRST_SESSION) query.set(LOG_PARAMETER, at.logDirectory);
  const search = query.toString();
  return search === '' ? script : `${script}?${search}`;
}

async function start(chosen: Choice, resume: Option<Resumed>): Promise<void> {
  if (settings === undefined) throw new Error('the demo started before its settings were read');
  // The session this start is for, and where it is kept, as they are now: everything below is for it.
  const session = current;
  const at = here();
  // Before anything is awaited: later, the address may be another entry's.
  nameAddress(session);
  const opening = el(
    'div',
    { id: 'demo-opening', class: 'demo-opening' },
    paragraph('Loading Python…', 'status'),
    // No value: how far the loading is cannot be known, so the bar says only that it goes on.
    el('progress', { 'aria-label': 'Loading' }),
  );
  showGate(opening);
  let record: SessionRecord;
  if (resume.kind === 'Some') {
    if (resume.value.record.agent !== agentOf(chosen)) throw new Error(`the stored session runs ${resume.value.record.agent}, not ${agentOf(chosen)}`);
    record = resume.value.record;
  } else {
    // A new session starts from nothing: whatever an earlier one left is removed before its record is written.
    await forgetSession(at);
    record = recordSession(at, agentOf(chosen));
  }
  changeListed(session, (entry) => entry);
  setLastOpened(session);
  // A key is not kept by the page: a later start asks for it again unless the browser remembers it.
  lastChoice = chosen.kind === 'OwnKey' ? { ...chosen, key: '' } : chosen;
  const kept = workspaceKeeper(at, record, settings.storedWorkspaceBytes, resume.kind === 'Some' ? some(resume.value.database) : none, sayStoreProblem);
  // A workspace kept is the session at work: the list says when it last was.
  const keeper: DemoKeeper = {
    ...kept,
    save: async (database) => {
      const saved = await kept.save(database);
      if (saved === 'Stored') changeListed(session, (entry) => ({ ...entry, lastAt: some(Date.now()) }));
      return saved;
    },
  };
  const sent = (text: string): void => changeListed(session, (entry) => ({ ...entry, title: entry.title === '' ? titleOf(text) : entry.title, lastAt: some(Date.now()) }));
  if (chosen.kind === 'Scripted') {
    const host = startHostPage({
      agentScript: withLog(at, DEMO_SCRIPTS.scriptedAgent, new URLSearchParams()),
      keepWorkspace: some(keeper),
      home: demoHome,
      sent,
      secretsAsked: (names) => showGate(paragraph(`Couldn't start: the scripted agent asked for ${names.join(', ')}.`, 'alert')),
      opened: () => placeInSession(true),
      suggestion: SUGGESTION,
    });
    running = { host, keeper };
    return;
  }
  const name = DEMO_KEY_NAMES[chosen.vendor];
  // A key the visitor pasted replaces one remembered before, with its workspace ID; the agent reads a remembered one without asking.
  if (chosen.key !== '') await forgetKey(chosen.vendor);
  if (chosen.vendor === 'claude' && chosen.remember) rememberWorkspaceId(chosen.workspace);
  let key = chosen.key;
  const host = startHostPage({
    agentScript: keyAgentScript(at, chosen.vendor, chosen.workspace),
    keepWorkspace: some(keeper),
    secretsAsked: (names, give) => {
      if (key === '' || names.length !== 1 || names[0] !== name) {
        showGate(paragraph(`Couldn't start: the agent asked for ${names.join(', ')}. Reload to try again.`, 'alert'));
        return;
      }
      give([{ name, value: key }], chosen.remember ? 'Device' : 'Memory');
      // The agent holds it now, where the visitor said; the page lets go of it.
      key = '';
    },
    opened: () => placeInSession(false),
    suggestion: SUGGESTION,
    home: demoHome,
    sent,
  });
  running = { host, keeper };
}

function begin(chosen: Choice, resume: Option<Resumed>): void {
  const started = start(chosen, resume).catch((cause: unknown) => {
    showChooser(`Couldn't start: ${message(cause)}`, '', resume);
    void showClear();
  });
  starting = started;
}

/** Ends what is shown: the list, at once, and the session, if one is, once its start has settled: its agent is closed and its views removed. */
async function closeShown(): Promise<void> {
  listShown?.abort();
  listShown = undefined;
  await starting;
  const ended = running;
  running = undefined;
  // The agent is ended once it has closed: one ended while it opens its database could leave a file behind.
  await ended?.host.close();
  // The last save is let finish, so that nothing is written after the session is left.
  await ended?.keeper.close();
}

/** Ends the session, removes everything the demo stored, and offers a new start at the demo's own address. */
async function clearStored(): Promise<void> {
  await closeShown();
  showGate(paragraph('Clearing…', 'status'));
  let problem = '';
  let said = '';
  try {
    await forgetEverything();
    said = 'Stored data cleared';
  } catch (cause) {
    problem = `Partly cleared: ${message(cause)}`;
  }
  // The session or the list the address named is gone.
  history.replaceState(null, '', location.pathname);
  listing = false;
  current = FIRST_SESSION;
  place = undefined;
  lastChoice = undefined;
  if (problem === '') clearButton.hidden = true;
  showChooser(problem, said, none);
}

/**
 * Shows another session in this document: the one shown is closed, the
 * address changed as a link would change it, so that Back returns, and the
 * session opened as a visit opens one. An empty one is started in `mode`, or
 * else as the one before it was, when nothing need be asked.
 */
function showSession(name: string, mode: Option<Mode>): Promise<void> {
  return switching(async () => {
    await closeShown();
    history.pushState(null, '', sessionAddress(name));
    listing = false;
    current = name;
    place = undefined;
    await openCurrent(mode);
  });
}

/** Makes a session, named for the visitor and titled later by its first message, and shows it started in `mode`. */
async function newSession(mode: Mode): Promise<void> {
  const name = freshSessionName(listedHome());
  changeListed(name, (entry) => entry);
  await showSession(name, some(mode));
}

/** Says why a session could not be shown, in place of it. */
function couldNotShow(cause: unknown): void {
  showGate(paragraph(`Couldn't open session: ${message(cause)}`, 'alert'));
}

/** How an empty session is started without asking: in `mode`, or else as the one before it, when that needs nothing asked. */
async function startWithoutAsking(mode: Option<Mode>): Promise<Option<Choice>> {
  const before = lastChoice;
  const wanted: Mode | undefined = mode.kind === 'Some' ? mode.value : before === undefined ? undefined : before.kind === 'Scripted' ? 'Scripted' : 'Key';
  if (wanted === 'Scripted') return some({ kind: 'Scripted' });
  // A key the visitor did not have remembered is not kept by the page: it is asked for again.
  if (wanted === 'Key' && before?.kind === 'OwnKey' && (await isRemembered(DEMO_KEY_NAMES[before.vendor]))) {
    return some({ kind: 'OwnKey', vendor: before.vendor, key: '', remember: true, workspace: before.vendor === 'claude' ? rememberedWorkspaceId() : '' });
  }
  return none;
}

/** Opens what the address asks for: the list, or the session, continued when nothing need be asked, and offering the choice otherwise. */
async function openCurrent(mode: Option<Mode>): Promise<void> {
  if (listing) {
    await showClear();
    showSessions();
    return;
  }
  const found = await readStored(here());
  // Before anything is shown, so that the chooser does not change under the visitor.
  await showClear();
  switch (found.kind) {
    case 'Nothing': {
      const chosen = await startWithoutAsking(mode);
      if (chosen.kind === 'Some') {
        begin(chosen.value, none);
        return;
      }
      showChooser('', '', none, mode.kind === 'Some' ? mode.value : lastChoice?.kind === 'OwnKey' ? 'Key' : 'Scripted');
      return;
    }
    case 'Unusable':
      // Never a mix of two sessions: what cannot be continued whole is removed whole, and the visitor is told.
      await forgetSession(here());
      // Nothing of it is left to list, nor to open first.
      unlist(current);
      setLastOpened(FIRST_SESSION);
      await showClear();
      showChooser('', `Earlier session couldn't resume: ${found.why}`, none);
      return;
    case 'Session': {
      const resume = some({ record: found.record, database: found.database });
      const agent = found.record.agent;
      if (agent === 'scripted') {
        begin({ kind: 'Scripted' }, resume);
        return;
      }
      if (await isRemembered(DEMO_KEY_NAMES[agent])) {
        begin({ kind: 'OwnKey', vendor: agent, key: '', remember: true, workspace: agent === 'claude' ? rememberedWorkspaceId() : '' }, resume);
        return;
      }
      showChooser('', '', resume);
      return;
    }
  }
}

// Back and Forward between sessions: the address says which, and it is shown. A change of the fragment alone is the session's views' to follow.
// Each goes after the switches before it, and shows what the address says when its turn comes: of two Backs
// pressed quickly, the second's address is shown and the first's is passed over.
window.addEventListener('popstate', () => {
  switching(async () => {
    const wanted = addressed();
    if (!wanted.listing) nameAddress(wanted.session);
    if (wanted.listing === listing && (listing || wanted.session === current)) return;
    await closeShown();
    listing = wanted.listing;
    current = wanted.session;
    place = undefined;
    await openCurrent(none);
  }).catch(couldNotShow);
});

clearButton.addEventListener('click', () => {
  void openDialog({
    title: 'Clear stored data?',
    body: [el('p', {}, 'Deletes every session, saved key and setting.')],
    actions: [
      { label: 'Cancel', value: 'cancel' },
      { label: 'Clear', value: 'clear', variant: 'danger' },
    ],
    initial: 'cancel',
    // The demo's own, not a session's: it outlives a switch, and what it clears is every session.
    until: new AbortController().signal,
  }).then((answer) => {
    if (answer !== 'clear') return;
    clearButton.disabled = true;
    switching(clearStored)
      .catch((cause: unknown) => showChooser(`Couldn't clear: ${message(cause)}`, '', none))
      .finally(() => {
        clearButton.disabled = false;
      });
  });
});

/** Reads the demo's settings, then opens what the address asks for. */
async function open(): Promise<void> {
  const response = await fetch(DEMO_BOOT.settings, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`${DEMO_BOOT.settings} could not be read: ${response.status}`);
  const parsed = parseJson(demoSettings, await response.text());
  if (!parsed.ok) throw new Error(`${DEMO_BOOT.settings} does not parse at ${parsed.error.path}`);
  settings = parsed.value;
  await openCurrent(none);
}

gateForm.classList.add('demo-card');
document.body.append(toaster.element);
preparePage();
// The first opening is a switch too: a Back pressed while it reads the settings waits for it.
switching(open).catch((cause: unknown) => {
  showGate(paragraph(`Couldn't start: ${message(cause)}`, 'alert'));
});
