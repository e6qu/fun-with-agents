// The page of the browser host as `fwa-browser serve` ships it (7.3): the
// supervision of `host-page.ts`, with the keys asked of a person in the gate
// and kept in the app origin's storage, and a button that forgets them.

import { none } from '@fwa/core';
import { MenuButton, icon, tooltip } from '@fwa/design';
import { message, need, preparePage } from '@fwa/ui-web/page';
import { PATHS, SECRETS_DIRECTORY } from '../../messages/messages.ts';
import { paragraph, showGate, startHostPage } from './host-page.ts';
import type { GivenSecret } from './host-page.ts';

const gateForm = need('#gate-form', HTMLFormElement);

/**
 * Values given in the address, as `#secret.NAME=value`. They are taken out of
 * the address before anything else runs, are given to nothing but the agent's
 * Worker when it asks for them, and are forgotten once the session is open.
 */
function takeSecretsFromAddress(): GivenSecret[] {
  const fragment = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : '');
  const found: GivenSecret[] = [];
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

function askForSecrets(names: readonly string[], give: (values: readonly GivenSecret[], keep: 'Device') => void): void {
  const given = fromAddress.filter((entry) => names.includes(entry.name));
  if (given.length === names.length) {
    give(given, 'Device');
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
  submit.textContent = 'Open';
  tooltip(submit, 'Stored in this browser only.', { role: 'description' });
  showGate(...inputs.map((entry) => entry.label), submit);
  gateForm.onsubmit = (event) => {
    event.preventDefault();
    gateForm.onsubmit = null;
    give(
      inputs.map((entry) => ({ name: entry.name, value: entry.input.value.trim() })),
      'Device',
    );
    showGate(paragraph('Opening…', 'status'));
  };
}

preparePage();
showGate(paragraph('Opening…', 'status'));
const host = startHostPage({
  agentScript: PATHS.agentWorker,
  // `fwa-browser serve` gives the sandbox an origin of its own, which keeps the workspace itself.
  keepWorkspace: none,
  secretsAsked: askForSecrets,
  opened: () => {
    fromAddress = [];
  },
});

/**
 * Forgets the keys, or the relay's token, this origin keeps (24.4), and asks
 * for them again: the way to replace one that was mistyped. The agent's Worker
 * read them when it started, so it is ended first and started anew once the
 * files are gone; it then asks for them as at the first start, and recovers
 * the session from its log (K1).
 */
async function forgetSecrets(): Promise<void> {
  await host.stop('Forgetting…');
  try {
    await (await navigator.storage.getDirectory()).removeEntry(SECRETS_DIRECTORY, { recursive: true });
  } catch (cause) {
    if (!(cause instanceof DOMException && cause.name === 'NotFoundError')) {
      showGate(paragraph(`Couldn't forget keys: ${message(cause)}`, 'alert'));
      return;
    }
  }
  fromAddress = [];
  host.restart();
}

const keys = new MenuButton({
  content: [icon('more')],
  name: 'Keys',
  items: [{ id: 'forget', label: 'Forget keys' }],
  onChoose: () => void forgetSecrets(),
});
keys.button.id = 'host-menu';
need('#identity', HTMLElement).after(keys.element);
