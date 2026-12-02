// The theme (DESIGN 32.1): light, dark, or the system's. The stylesheet does
// the work: the root's `color-scheme` is `light dark` unless `data-theme`
// fixes one, and every colour token is a `light-dark()` pair, so the system's
// choice is followed live with no script. The reader's choice is kept in
// `localStorage` when the browser lets the page have it, and a script in the
// page's head (`THEME_BOOT_SCRIPT`) applies it before the first paint.

import { el, uid } from '../dom/dom.ts';
import { THEME_KEY } from '../pure/boot.ts';

export { THEME_BOOT_SCRIPT, THEME_KEY } from '../pure/boot.ts';

export type ThemeChoice = 'light' | 'dark' | 'system';

/** Sent on the document when the choice changes, so that every toggle on the page shows it. */
export const THEME_EVENT = 'fwa-themechange';

function isChoice(value: string | null): value is ThemeChoice {
  return value === 'light' || value === 'dark' || value === 'system';
}

/** The choice kept for this site, or `system` when there is none or storage is not allowed. */
export function storedTheme(): ThemeChoice {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return isChoice(value) ? value : 'system';
  } catch {
    return 'system';
  }
}

/** The choice the page shows now. */
export function currentTheme(): ThemeChoice {
  const value = document.documentElement.getAttribute('data-theme');
  return value === 'light' || value === 'dark' ? value : 'system';
}

/** The theme drawn now: the choice, or the system's. */
export function resolvedTheme(): 'light' | 'dark' {
  const choice = currentTheme();
  if (choice !== 'system') return choice;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** Shows a theme, and keeps the choice when storage is allowed. */
export function setTheme(choice: ThemeChoice, keep = true): void {
  if (choice === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', choice);
  if (keep) {
    try {
      if (choice === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, choice);
    } catch {
      // Storage refused (a private window, or a policy): the choice holds for this page only.
    }
  }
  document.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: choice }));
}

let following = false;

/** Applies a choice made in another tab of the same site. Once per page. */
function followOtherTabs(): void {
  if (following) return;
  following = true;
  window.addEventListener('storage', (event) => {
    if (event.key !== THEME_KEY) return;
    setTheme(isChoice(event.newValue) ? event.newValue : 'system', false);
  });
}

const CHOICES: readonly { readonly value: ThemeChoice; readonly label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
];

/**
 * The theme toggle: three radio buttons in a group named "Theme". Radio
 * buttons give the keyboard model for free (Tab into the group, arrows to
 * choose), and every toggle on the page shows the same choice.
 */
export function themeToggle(): HTMLFieldSetElement {
  followOtherTabs();
  const name = uid('fwa-theme');
  const group = el('fieldset', { class: 'fwa-theme-toggle' }, el('legend', { class: 'fwa-theme-toggle-legend' }, 'Theme'));
  const inputs = CHOICES.map((choice) => {
    const id = `${name}-${choice.value}`;
    const input = el('input', { type: 'radio', name, id, value: choice.value });
    input.addEventListener('change', () => {
      if (input.checked) setTheme(choice.value);
    });
    group.append(el('span', { class: 'fwa-theme-toggle-option' }, input, el('label', { for: id }, choice.label)));
    return input;
  });
  const show = (): void => {
    const choice = currentTheme();
    for (const input of inputs) input.checked = input.value === choice;
  };
  document.addEventListener(THEME_EVENT, show);
  show();
  return group;
}
