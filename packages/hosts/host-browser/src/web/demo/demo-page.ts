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
// The site has one origin, so the sandbox is an opaque frame and the workspace
// is in the realm's memory (`browser.sandboxOrigin` "null"). Each start begins
// a new session: the agent's log of an earlier visit would speak of a
// workspace that is gone, so it is removed first.

import { message, need, preparePage } from '@fwa/ui-web/page';
import { SECRETS_DIRECTORY } from '../../messages/messages.ts';
import { paragraph, showGate, startHostPage } from '../page/host-page.ts';
import { DEMO_KEY_NAMES, DEMO_SCRIPTS, DEMO_VENDORS } from './boot.ts';
import type { DemoVendor } from './boot.ts';

/** The directory of the agent's databases in the app origin's private file system (`agent.ts`). */
const AGENT_DIRECTORY = 'fwa-agent';

const VENDOR_LABELS: { readonly [vendor in DemoVendor]: string } = { claude: 'Claude (Anthropic)', openai: 'OpenAI' };
const API_HOSTS: { readonly [vendor in DemoVendor]: string } = { claude: 'api.anthropic.com', openai: 'api.openai.com' };

type Choice = { readonly kind: 'Scripted' } | { readonly kind: 'OwnKey'; readonly vendor: DemoVendor; readonly key: string; readonly remember: boolean };

const gateForm = need('#gate-form', HTMLFormElement);

function isDomError(cause: unknown, name: string): boolean {
  return cause instanceof DOMException && cause.name === name;
}

async function secretsDirectory(): Promise<FileSystemDirectoryHandle | undefined> {
  try {
    return await (await navigator.storage.getDirectory()).getDirectoryHandle(SECRETS_DIRECTORY);
  } catch (cause) {
    if (isDomError(cause, 'NotFoundError')) return undefined;
    throw cause;
  }
}

/** Whether a key is remembered on this device under `name`. */
async function isRemembered(name: string): Promise<boolean> {
  const directory = await secretsDirectory();
  if (directory === undefined) return false;
  try {
    return (await (await directory.getFileHandle(name)).getFile()).size > 0;
  } catch (cause) {
    if (isDomError(cause, 'NotFoundError')) return false;
    throw cause;
  }
}

async function forgetKey(name: string): Promise<void> {
  const directory = await secretsDirectory();
  if (directory === undefined) return;
  try {
    await directory.removeEntry(name);
  } catch (cause) {
    if (!isDomError(cause, 'NotFoundError')) throw cause;
  }
}

/** Removes the agent's databases of an earlier visit. They are held open while an agent runs, in this tab or another. */
async function forgetEarlierSession(): Promise<void> {
  try {
    await (await navigator.storage.getDirectory()).removeEntry(AGENT_DIRECTORY, { recursive: true });
  } catch (cause) {
    if (isDomError(cause, 'NotFoundError')) return;
    if (isDomError(cause, 'NoModificationAllowedError') || isDomError(cause, 'InvalidModificationError')) {
      throw new Error('the demo is open in another tab of this browser, which holds its session. Close that tab, then start again here');
    }
    throw cause;
  }
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, properties: Partial<HTMLElementTagNameMap[K]>, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const made = Object.assign(document.createElement(tag), properties);
  made.append(...children);
  return made;
}

function help(id: string, text: string): HTMLParagraphElement {
  return element('p', { id, className: 'fwa-field-help', textContent: text });
}

/** A radio button or a check box with its label and what it means. */
function choice(input: HTMLInputElement, label: string, meaning: HTMLParagraphElement): HTMLDivElement {
  input.setAttribute('aria-describedby', meaning.id);
  return element('div', { className: 'demo-choice' }, input, element('label', { htmlFor: input.id, textContent: label }), meaning);
}

/** Shows the choice of how the agent gets its model, and calls `start` with what the visitor chose. */
function showChooser(start: (choice: Choice) => void, problem: string): void {
  const scripted = element('input', { type: 'radio', name: 'demo-mode', id: 'demo-mode-scripted', value: 'scripted', checked: true });
  const ownKey = element('input', { type: 'radio', name: 'demo-mode', id: 'demo-mode-key', value: 'key' });
  const modes = element(
    'fieldset',
    { className: 'demo-modes' },
    element('legend', { textContent: 'How the agent gets its model' }),
    choice(scripted, 'Demo agent, no key', help('demo-mode-scripted-help', 'A fixed script plays the model. It is scripted, not a real model, and sends nothing anywhere. It writes a small Python program, runs it, changes it and shows the diff.')),
    choice(ownKey, 'Your own key, for Claude or OpenAI', help('demo-mode-key-help', 'The agent calls the model you choose, from this browser, with your key.')),
  );

  const vendor = element('select', { id: 'demo-vendor', className: 'fwa-select' }, ...DEMO_VENDORS.map((entry) => element('option', { value: entry, textContent: VENDOR_LABELS[entry] })));
  const key = element('input', { id: 'demo-key-input', className: 'fwa-input', type: 'password', autocomplete: 'off', spellcheck: false });
  key.setAttribute('aria-describedby', 'demo-key-status demo-key-notice');
  const status = help('demo-key-status', '');
  const forget = element('button', { type: 'button', id: 'demo-forget', className: 'fwa-button', textContent: 'Forget the remembered key', hidden: true });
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
    element(
      'div',
      { id: 'demo-key-notice', className: 'demo-notice' },
      element('p', { textContent: `Your key is sent only to the provider's API host (${API_HOSTS.claude} or ${API_HOSTS.openai}), directly from this browser. No other server sees it.` }),
      element('p', { textContent: 'A key in a web page can be read by any script that runs in the page. This page runs only its own scripts, but use a key with low spending limits that you can revoke, not your main one.' }),
    ),
    choice(
      remember,
      'Remember the key on this device',
      help(
        'demo-remember-help',
        `Unticked, the key is held only in this tab's memory and is gone when you reload or close it. Ticked, it is written to this site's private storage in this browser and used again on your next visit, until you forget it here. That storage is shared by every page under ${location.host}.`,
      ),
    ),
  );

  const problemLine = element('p', { id: 'demo-problem', textContent: problem });
  problemLine.setAttribute('role', 'alert');

  const refresh = async (): Promise<void> => {
    keyFields.hidden = !ownKey.checked;
    const name = DEMO_KEY_NAMES[selectedVendor(vendor)];
    let held: boolean;
    try {
      held = await isRemembered(name);
    } catch (cause) {
      problemLine.textContent = `This browser's storage could not be read, and the agent keeps its session there: ${message(cause)}`;
      return;
    }
    forget.hidden = !held;
    status.textContent = held
      ? `A key for ${VENDOR_LABELS[selectedVendor(vendor)]} is remembered on this device. Leave the field empty to use it, or paste another to replace it.`
      : 'The key is used for this session and, unless you tick the box below, kept nowhere.';
  };
  scripted.addEventListener('change', () => void refresh());
  ownKey.addEventListener('change', () => void refresh());
  vendor.addEventListener('change', () => void refresh());
  forget.addEventListener('click', () => {
    forgetKey(DEMO_KEY_NAMES[selectedVendor(vendor)]).then(
      () => {
        status.textContent = 'The remembered key was forgotten.';
        forget.hidden = true;
        key.focus();
      },
      (cause: unknown) => {
        problemLine.textContent = `The key could not be forgotten: ${message(cause)}`;
      },
    );
  });

  showGate(
    paragraph(`This page runs the agent in your browser, from static files: there is no server behind it. The agent's workspace is held in memory, so reloading the page starts a new session and its files are gone.`),
    modes,
    keyFields,
    element('button', { type: 'submit', className: 'fwa-button fwa-button--primary', textContent: 'Start the demo' }),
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
      start({ kind: 'Scripted' });
      return;
    }
    const chosen = selectedVendor(vendor);
    const typed = key.value.trim();
    isRemembered(DEMO_KEY_NAMES[chosen]).then(
      (held) => {
        if (typed === '' && !held) {
          problemLine.textContent = `Paste an API key for ${VENDOR_LABELS[chosen]}, or choose the demo agent.`;
          key.focus();
          return;
        }
        start({ kind: 'OwnKey', vendor: chosen, key: typed, remember: remember.checked });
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
  const label = element('p', { id: 'demo-scripted-label', className: 'demo-scripted-label', textContent: 'Scripted demo: a fixed script plays the model, not a real model.' });
  need('#identity', HTMLElement).after(label);
}

async function start(chosen: Choice): Promise<void> {
  showGate(paragraph('Opening the session. The sandbox loads Python and its tools, which takes a few seconds.', 'status'));
  await forgetEarlierSession();
  if (chosen.kind === 'Scripted') {
    startHostPage({
      agentScript: DEMO_SCRIPTS.scriptedAgent,
      secretsAsked: (names) => showGate(paragraph(`The demo agent asked for secrets it should not need: ${names.join(', ')}`, 'alert')),
      opened: labelScripted,
    });
    return;
  }
  const name = DEMO_KEY_NAMES[chosen.vendor];
  // A key the visitor pasted replaces one remembered before; the agent reads a remembered one without asking.
  if (chosen.key !== '') await forgetKey(name);
  let key = chosen.key;
  startHostPage({
    agentScript: `${DEMO_SCRIPTS.keyAgent}?vendor=${chosen.vendor}`,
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
  });
}

function begin(chosen: Choice): void {
  start(chosen).catch((cause: unknown) => showChooser(begin, `The demo could not start: ${message(cause)}`));
}

preparePage();
showChooser(begin, '');
