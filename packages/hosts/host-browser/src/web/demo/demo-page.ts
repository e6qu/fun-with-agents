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
// the session's top bar beside the "Scripted" badge. Used in a session, it
// reloads the page once done, so the next session starts in a clean one.

import { button, el, icon, iconButton, notice, openDialog, statusBadge, Toaster, tooltip } from '@fwa/design';
import { parseJson } from '@fwa/codec';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { message, need, preparePage } from '@fwa/ui-web/page';
import { paragraph, showGate, startHostPage } from '../page/host-page.ts';
import type { HostPage } from '../page/host-page.ts';
import { DEMO_BOOT, DEMO_KEY_NAMES, DEMO_SCRIPTS, DEMO_VENDORS, WORKSPACE_ID_PARAMETER, demoSettings } from './boot.ts';
import type { DemoSettings, DemoVendor } from './boot.ts';
import { forgetEverything, forgetKey, forgetSession, holdsAnything, isRemembered, readStored, recordSession, rememberWorkspaceId, rememberedWorkspaceId, workspaceKeeper } from './demo-storage.ts';
import type { DemoAgent, DemoKeeper, SessionRecord, StoreProblem } from './demo-storage.ts';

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

/** Puts "Clear data", and with the scripted demo its badge, in the session's top bar, before the theme button. */
function placeInSession(scripted: boolean): void {
  const bar = need('#app > header', HTMLElement);
  const group = element('div', { className: 'demo-session' });
  if (scripted) group.append(statusBadge('Scripted', 'info', { id: 'demo-scripted-label' }));
  group.append(clearButton);
  clearButton.hidden = false;
  bar.querySelector(':scope > .demo-session')?.remove();
  bar.insertBefore(group, bar.querySelector(':scope > .theme-slot'));
}

// --- the session that runs, and how it is started and ended --------------------------------------------

let settings: DemoSettings | undefined;
let running: { readonly host: HostPage; readonly keeper: DemoKeeper } | undefined;
/** The start under way, which a clear waits for. */
let starting: Promise<unknown> = Promise.resolve();

/** Shows the choice of how the agent gets its model. With `resume`, the session stored is continued, with the same agent. */
function showChooser(problem: string, said: string, resume: Option<Resumed>): void {
  const locked = resume.kind === 'Some' ? resume.value.record.agent : undefined;
  const scripted = element('input', { type: 'radio', name: 'demo-mode', id: 'demo-mode-scripted', value: 'scripted', checked: locked === undefined || locked === 'scripted', disabled: locked !== undefined && locked !== 'scripted' });
  const ownKey = element('input', { type: 'radio', name: 'demo-mode', id: 'demo-mode-key', value: 'key', checked: locked !== undefined && locked !== 'scripted', disabled: locked === 'scripted' });
  const modes = element('fieldset', { className: 'demo-modes' }, element('legend', { className: 'fwa-visually-hidden', textContent: 'Model' }), choice(scripted, 'Scripted demo', 'No key, offline'), choice(ownKey, 'Your API key', 'Claude or OpenAI'));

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
  showGate(
    ...(said === '' ? [] : [notice(said, { tone: 'info', attributes: { id: 'demo-notice' } })]),
    ...(locked === undefined ? [] : [notice('Resume with your key, or clear data', { tone: 'info', attributes: { id: 'demo-resume' } })]),
    modes,
    keyFields,
    problemLine,
    element('button', { type: 'submit', className: 'fwa-button fwa-button--primary fwa-button--large demo-start', textContent: locked === undefined ? 'Start' : 'Continue' }),
    element('div', { className: 'demo-foot' }, about, clearButton),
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
function keyAgentScript(vendor: DemoVendor, workspace: string): string {
  const query = new URLSearchParams({ vendor });
  if (workspace !== '') query.set(WORKSPACE_ID_PARAMETER, workspace);
  return `${DEMO_SCRIPTS.keyAgent}?${query.toString()}`;
}

async function start(chosen: Choice, resume: Option<Resumed>): Promise<void> {
  if (settings === undefined) throw new Error('the demo started before its settings were read');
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
    await forgetSession();
    record = recordSession(agentOf(chosen));
  }
  const keeper = workspaceKeeper(record, settings.storedWorkspaceBytes, resume.kind === 'Some' ? some(resume.value.database) : none, sayStoreProblem);
  if (chosen.kind === 'Scripted') {
    const host = startHostPage({
      agentScript: DEMO_SCRIPTS.scriptedAgent,
      keepWorkspace: some(keeper),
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
    agentScript: keyAgentScript(chosen.vendor, chosen.workspace),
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

/** What a clear says, kept across the reload that follows it when a session was shown. */
interface Cleared {
  readonly problem: string;
  readonly said: string;
}

/** Where the outcome of a clear waits for the reload; read once, and removed as it is read. */
const CLEARED_KEY = 'fwa-demo.cleared';

function takeCleared(): Cleared {
  const kept = sessionStorage.getItem(CLEARED_KEY);
  sessionStorage.removeItem(CLEARED_KEY);
  if (kept === null) return { problem: '', said: '' };
  const parsed: unknown = JSON.parse(kept);
  if (typeof parsed !== 'object' || parsed === null || !('problem' in parsed) || !('said' in parsed) || typeof parsed.problem !== 'string' || typeof parsed.said !== 'string') throw new Error(`${CLEARED_KEY} is not what a clear writes`);
  return { problem: parsed.problem, said: parsed.said };
}

/** Ends the session, removes everything the demo stored, and offers a new start. */
async function clearStored(): Promise<void> {
  await starting;
  const ended = running;
  running = undefined;
  // The agent is ended once it has closed: one ended while it opens its database could leave a file behind.
  await ended?.host.stop('Clearing…');
  // The last save is let finish, so that nothing is written after the removal.
  await ended?.keeper.close();
  let outcome: Cleared;
  try {
    await forgetEverything();
    outcome = { problem: '', said: 'Stored data cleared' };
  } catch (cause) {
    outcome = { problem: `Partly cleared: ${message(cause)}`, said: '' };
  }
  if (ended !== undefined) {
    // The web client's page is made once per document: a second session in this one would share its
    // controls with the first. A reload starts the next from a clean page, and says the outcome there.
    sessionStorage.setItem(CLEARED_KEY, JSON.stringify(outcome));
    location.reload();
    return;
  }
  if (outcome.problem === '') clearButton.hidden = true;
  showChooser(outcome.problem, outcome.said, none);
}

clearButton.addEventListener('click', () => {
  void openDialog({
    title: 'Clear stored data?',
    body: [el('p', {}, 'Deletes the session, saved key and settings.')],
    actions: [
      { label: 'Cancel', value: 'cancel' },
      { label: 'Clear', value: 'clear', variant: 'danger' },
    ],
    initial: 'cancel',
  }).then((answer) => {
    if (answer !== 'clear') return;
    clearButton.disabled = true;
    clearStored()
      .catch((cause: unknown) => showChooser(`Couldn't clear: ${message(cause)}`, '', none))
      .finally(() => {
        clearButton.disabled = false;
      });
  });
});

/** Reads the demo's settings, then continues the stored session when nothing need be asked, and offers the choice otherwise. */
async function open(): Promise<void> {
  const response = await fetch(DEMO_BOOT.settings, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`${DEMO_BOOT.settings} could not be read: ${response.status}`);
  const parsed = parseJson(demoSettings, await response.text());
  if (!parsed.ok) throw new Error(`${DEMO_BOOT.settings} does not parse at ${parsed.error.path}`);
  settings = parsed.value;
  const cleared = takeCleared();
  const found = await readStored();
  // Before anything is shown, so that the chooser does not change under the visitor.
  await showClear();
  switch (found.kind) {
    case 'Nothing':
      showChooser(cleared.problem, cleared.said, none);
      return;
    case 'Unusable':
      // Never a mix of two sessions: what cannot be continued whole is removed whole, and the visitor is told.
      await forgetSession();
      await showClear();
      showChooser(cleared.problem, `Earlier session couldn't resume: ${found.why}`, none);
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

gateForm.classList.add('demo-card');
document.body.append(toaster.element);
preparePage();
open().catch((cause: unknown) => {
  showGate(paragraph(`Couldn't start: ${message(cause)}`, 'alert'));
});
