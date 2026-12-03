// The demo's page (`/demo/` on the project's site): the browser host from
// static files, with no server behind it. The visitor chooses how the agent
// gets its model, then the page supervises the agent as the shipped page does
// (`../page/host-page.ts`):
//
//   the demo agent   a fixed script plays the model, with no key and no
//                    network (`scripted-agent.ts`);
//   your own key     the shipped agent with the vendors' SDKs, which calls
//                    Claude or OpenAI from this browser through its egress
//                    proxy (`key-agent.ts`).
//
// A key is held as the shipped page holds one: the agent asks the page for it
// (`NeedSecrets`) and keeps it where it is told. Here that is the agent's
// memory unless the visitor ticks "remember", and then the app origin's
// storage, the one place the shipped page keeps keys (24.4). It is never put
// in the address, the log or anything the page writes itself.
//
// The site has one origin, so the sandbox is an opaque frame and the realm's
// workspace is in its memory (`browser.sandboxOrigin` "null"). The page keeps
// it in this browser beside the agent's log (`demo-storage.ts`), so a reload
// continues the session. It does so without asking when nothing has to be
// asked: with the demo agent, or a remembered key. "Clear stored data", at the
// top of the page, removes all of it.

import { el, iconButton, notice, openDialog } from '@fwa/design';
import { parseJson } from '@fwa/codec';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { message, need, preparePage } from '@fwa/ui-web/page';
import { paragraph, showGate, startHostPage } from '../page/host-page.ts';
import type { HostPage } from '../page/host-page.ts';
import { DEMO_BOOT, DEMO_KEY_NAMES, DEMO_SCRIPTS, DEMO_VENDORS, WORKSPACE_ID_PARAMETER, demoSettings } from './boot.ts';
import type { DemoSettings, DemoVendor } from './boot.ts';
import { forgetEverything, forgetKey, forgetSession, holdsAnything, isRemembered, readStored, recordSession, rememberWorkspaceId, rememberedWorkspaceId, workspaceKeeper } from './demo-storage.ts';
import type { DemoAgent, DemoKeeper, SessionRecord } from './demo-storage.ts';

const VENDOR_LABELS: { readonly [vendor in DemoVendor]: string } = { claude: 'Claude (Anthropic)', openai: 'OpenAI' };
const API_HOSTS: { readonly [vendor in DemoVendor]: string } = { claude: 'api.anthropic.com', openai: 'api.openai.com' };
const WORKSPACES_PAGE = 'https://platform.claude.com/settings/workspaces';
/** The first message the empty demo session offers. */
const SUGGESTION = 'Show me what you can do.';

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

function help(id: string, ...content: (Node | string)[]): HTMLParagraphElement {
  return element('p', { id, className: 'fwa-field-help' }, ...content);
}

/** A radio button or a check box with its label and what it means. */
function choice(input: HTMLInputElement, label: string, meaning: HTMLParagraphElement): HTMLDivElement {
  input.setAttribute('aria-describedby', meaning.id);
  return element('div', { className: 'demo-choice' }, input, element('label', { htmlFor: input.id, textContent: label }), meaning);
}

function agentOf(chosen: Choice): DemoAgent {
  return chosen.kind === 'Scripted' ? 'scripted' : chosen.vendor;
}

// --- the header: what is stored, the button that removes it, and the theme button -------------------------

const storedStatus = element('p', { id: 'demo-stored', className: 'demo-stored' });
storedStatus.setAttribute('role', 'status');
// Shown only once something is stored: before that it offers to remove nothing.
const clearButton = iconButton('trash', 'Clear stored data', { variant: 'secondary', attributes: { id: 'demo-clear', hidden: '' } });

function sayStored(text: string): void {
  storedStatus.textContent = text;
  if (text !== '') clearButton.hidden = false;
}

/** Shows "Clear stored data" when the demo holds anything in this browser, and hides it otherwise. */
async function showClear(): Promise<void> {
  clearButton.hidden = !(await holdsAnything());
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
  const modes = element(
    'fieldset',
    { className: 'demo-modes' },
    element('legend', { textContent: 'How the agent gets its model' }),
    choice(scripted, 'Demo agent, no key', help('demo-mode-scripted-help', 'A fixed script plays the model. It is scripted, not a real model, and sends nothing anywhere. It writes a small Python program, runs it, changes it and shows the diff.')),
    choice(ownKey, 'Your own key, for Claude or OpenAI', help('demo-mode-key-help', 'The agent calls the model you choose, from this browser, with your key.')),
  );

  const vendor = element('select', { id: 'demo-vendor', className: 'fwa-select', disabled: locked !== undefined }, ...DEMO_VENDORS.map((entry) => element('option', { value: entry, textContent: VENDOR_LABELS[entry], selected: entry === locked })));
  const key = element('input', { id: 'demo-key-input', className: 'fwa-input', type: 'password', autocomplete: 'off', spellcheck: false });
  key.setAttribute('aria-describedby', 'demo-key-status demo-key-notice');
  const status = help('demo-key-status', '');
  const forget = element('button', { type: 'button', id: 'demo-forget', className: 'fwa-button', textContent: 'Forget the remembered key', hidden: true });
  const workspace = element('input', { id: 'demo-workspace-input', className: 'fwa-input', type: 'text', autocomplete: 'off', spellcheck: false });
  workspace.setAttribute('aria-describedby', 'demo-workspace-help');
  const workspaceField = element(
    'div',
    { className: 'demo-workspace-field' },
    element('label', { htmlFor: workspace.id, className: 'fwa-field-label', textContent: 'Workspace ID (optional)' }),
    workspace,
    help('demo-workspace-help', "Optional. Use it to pick a workspace other than your key's default. The IDs are at ", element('a', { href: WORKSPACES_PAGE, textContent: 'platform.claude.com/settings/workspaces' }), '.'),
  );
  const remember = element('input', { type: 'checkbox', id: 'demo-remember' });
  const keyFields = element(
    'div',
    { id: 'demo-key-fields', className: 'demo-key-fields', hidden: true },
    element('label', { htmlFor: vendor.id, className: 'fwa-field-label', textContent: 'Model provider' }),
    vendor,
    element('label', { htmlFor: key.id, className: 'fwa-field-label', textContent: 'API key' }),
    key,
    status,
    forget,
    workspaceField,
    notice(
      `Your key is sent only to the provider's API host (${API_HOSTS.claude} or ${API_HOSTS.openai}), directly from this browser. No other server sees it. A key in a web page can be read by any script that runs in the page. This page runs only its own scripts, but use a key with low spending limits that you can revoke, not your main one.`,
      { tone: 'warning', attributes: { id: 'demo-key-notice' } },
    ),
    choice(
      remember,
      'Remember the key on this device',
      help(
        'demo-remember-help',
        `Unticked, the key is held only in this tab's memory and is gone when you reload or close it. Ticked, it is written to this site's private storage in this browser, with the workspace ID, and used again on your next visit, until you forget it here or clear the stored data. That storage is shared by every page under ${location.host}.`,
      ),
    ),
  );

  const problemLine = element('p', { id: 'demo-problem', textContent: problem });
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
    workspaceField.hidden = chosen !== 'claude';
    let held: boolean;
    try {
      held = await isRemembered(DEMO_KEY_NAMES[chosen]);
    } catch (cause) {
      problemLine.textContent = `This browser's storage could not be read, and the agent keeps its session there: ${message(cause)}`;
      return;
    }
    forget.hidden = !held;
    if (held && chosen === 'claude' && workspace.value === '') workspace.value = rememberedWorkspaceId();
    status.textContent = held
      ? `A key for ${VENDOR_LABELS[chosen]} is remembered on this device. Leave the field empty to use it, or paste another to replace it.`
      : 'The key is used for this session and, unless you tick the box below, kept nowhere.';
  };
  scripted.addEventListener('change', () => void refresh());
  ownKey.addEventListener('change', () => void refresh());
  vendor.addEventListener('change', () => void refresh());
  forget.addEventListener('click', () => {
    forgetKey(selectedVendor(vendor)).then(
      () => {
        status.textContent = 'The remembered key was forgotten.';
        forget.hidden = true;
        workspace.value = '';
        key.focus();
      },
      (cause: unknown) => {
        problemLine.textContent = `The key could not be forgotten: ${message(cause)}`;
      },
    );
  });

  const lockedLabel = locked === undefined ? '' : locked === 'scripted' ? 'the demo agent' : VENDOR_LABELS[locked];
  showGate(
    paragraph(
      "This page runs the agent in your browser, from static files: there is no server behind it. The session, with its files and the agent's log, is stored in this browser, so a reload continues it. The button \"Clear stored data\", at the top right of the page, removes it.",
    ),
    ...(said === '' ? [] : [notice(said, { tone: 'info', attributes: { id: 'demo-notice' } })]),
    ...(locked === undefined ? [] : [notice(`A session with ${lockedLabel} is stored in this browser. Give the key again to continue it, or clear the stored data to start a new one.`, { tone: 'info', attributes: { id: 'demo-resume' } })]),
    modes,
    keyFields,
    element('button', { type: 'submit', className: 'fwa-button fwa-button--primary fwa-button--large', textContent: locked === undefined ? 'Start the demo' : 'Continue the session' }),
    problemLine,
    element(
      'nav',
      { className: 'demo-links', ariaLabel: 'Project' },
      element('a', { href: '../index.html', textContent: 'Project site' }),
      element('a', { href: '../docs/index.html', textContent: 'Documentation' }),
    ),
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
      wrong(workspace, 'A workspace ID has no spaces and only the letters, digits and signs shown on the workspaces page.');
      return;
    }
    isRemembered(DEMO_KEY_NAMES[chosen]).then(
      (held) => {
        if (typed === '' && !held) {
          wrong(key, `Paste an API key for ${VENDOR_LABELS[chosen]}${locked === undefined ? ', or choose the demo agent' : ''}.`);
          return;
        }
        begin({ kind: 'OwnKey', vendor: chosen, key: typed, remember: remember.checked || (typed === '' && held), workspace: id }, resume);
      },
      (cause: unknown) => {
        problemLine.textContent = `This browser's storage could not be read: ${message(cause)}`;
      },
    );
  };
}

function selectedVendor(select: HTMLSelectElement): DemoVendor {
  const found = DEMO_VENDORS.find((vendor) => vendor === select.value);
  if (found === undefined) throw new Error(`the demo has no vendor ${select.value}`);
  return found;
}

/** Says in the session's sidebar that the model is a script, for as long as the session is shown. */
function labelScripted(): void {
  need('#identity', HTMLElement).after(notice('Scripted demo: a fixed script plays the model, not a real model.', { tone: 'info', attributes: { id: 'demo-scripted-label' } }));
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
    paragraph(resume.kind === 'Some' ? 'Continuing the session stored in this browser. Loading Python and its tools can take a minute.' : 'Opening a new session. Loading Python and its tools can take a minute the first time.', 'status'),
    // No value: how far the loading is cannot be known, so the bar says only that it goes on.
    el('progress', { 'aria-label': 'Opening the session' }),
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
  const keeper = workspaceKeeper(record, settings.storedWorkspaceBytes, resume.kind === 'Some' ? some(resume.value.database) : none, sayStored);
  sayStored('This session is stored in this browser: a reload continues it.');
  if (chosen.kind === 'Scripted') {
    const host = startHostPage({
      agentScript: DEMO_SCRIPTS.scriptedAgent,
      keepWorkspace: some(keeper),
      secretsAsked: (names) => showGate(paragraph(`The demo agent asked for secrets it should not need: ${names.join(', ')}`, 'alert')),
      opened: labelScripted,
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
        showGate(paragraph(`The agent asked for ${names.join(', ')}, and the page holds no such key. Reload the page to start again.`, 'alert'));
        return;
      }
      give([{ name, value: key }], chosen.remember ? 'Device' : 'Memory');
      // The agent holds it now, where the visitor said; the page lets go of it.
      key = '';
    },
    opened: () => undefined,
    suggestion: SUGGESTION,
  });
  running = { host, keeper };
}

function begin(chosen: Choice, resume: Option<Resumed>): void {
  const started = start(chosen, resume).catch((cause: unknown) => {
    sayStored('');
    showChooser(`The demo could not start: ${message(cause)}`, '', resume);
  });
  starting = started;
}

/** Ends the session, removes everything the demo stored, and offers a new start. */
async function clearStored(): Promise<void> {
  await starting;
  const ended = running;
  running = undefined;
  // The agent is ended once it has closed: one ended while it opens its database could leave a file behind.
  await ended?.host.stop('Deleting what this demo stored in this browser.');
  // The last save is let finish, so that nothing is written after the removal.
  await ended?.keeper.close();
  sayStored('');
  try {
    await forgetEverything();
  } catch (cause) {
    showChooser(`Not everything this demo stored could be deleted: ${message(cause)}`, '', none);
    return;
  }
  clearButton.hidden = true;
  showChooser('', 'Everything this demo stored in this browser was deleted. A new session starts from here.', none);
}

clearButton.addEventListener('click', () => {
  void openDialog({
    title: 'Clear stored data?',
    body: [
      el('p', {}, 'This deletes everything this demo stored in this browser:'),
      el(
        'ul',
        {},
        el('li', {}, "the session: its conversation, the agent's log and the workspace's files;"),
        el('li', {}, 'any API key you asked to be remembered, and its workspace ID;'),
        el('li', {}, "the demo's own settings."),
      ),
      el('p', {}, 'The light or dark theme you chose is kept: the project\'s other pages share it. The session ends now, and you choose how to start a new one.'),
    ],
    actions: [
      { label: 'Cancel', value: 'cancel' },
      { label: 'Clear stored data', value: 'clear', variant: 'danger' },
    ],
    initial: 'cancel',
  }).then((answer) => {
    if (answer !== 'clear') return;
    clearButton.disabled = true;
    clearStored()
      .catch((cause: unknown) => showChooser(`Clearing stopped: ${message(cause)}`, '', none))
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
  const found = await readStored();
  // Before anything is shown, so that the header does not change under the visitor.
  await showClear();
  switch (found.kind) {
    case 'Nothing':
      showChooser('', '', none);
      return;
    case 'Unusable':
      // Never a mix of two sessions: what cannot be continued whole is removed whole, and the visitor is told.
      await forgetSession();
      await showClear();
      showChooser('', `An earlier session stored in this browser could not be continued, because ${found.why}, so it was deleted. A new session starts from here.`, none);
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

// The demo's own bar holds the theme button, beside the clear button, so the gate's and the session's places for one are not used.
for (const slot of document.querySelectorAll('.theme-slot')) slot.remove();
document.body.insertBefore(el('section', { class: 'demo-header', 'aria-label': 'Stored data and theme' }, storedStatus, clearButton, el('div', { class: 'theme-slot' })), need('#gate', HTMLElement));
preparePage();
open().catch((cause: unknown) => {
  showGate(paragraph(`The demo could not open: ${message(cause)}`, 'alert'));
});
