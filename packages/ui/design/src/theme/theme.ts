// The theme (DESIGN 32.1): light, dark, or the system's. The stylesheet does
// the work: the root's `color-scheme` is `light dark` unless `data-theme`
// fixes one, and every colour token is a `light-dark()` pair, so the system's
// choice is followed live with no script. The reader's choice is kept in
// `localStorage` when the browser lets the page have it, and a script in the
// page's head (`THEME_BOOT_SCRIPT`) applies it before the first paint.

import { THEME_KEY } from '../pure/boot.ts';
import { isThemeChoice, nextTheme, themeButtonLabel } from '../pure/theme-cycle.ts';
import type { ThemeChoice } from '../pure/theme-cycle.ts';
import { button, makeIconButton } from '../components/button.ts';
import type { IconName } from '../components/icons.ts';
import { icon } from '../components/icons.ts';
import { Announcer } from '../components/overlay.ts';

export { THEME_BOOT_SCRIPT, THEME_KEY } from '../pure/boot.ts';
export type { ThemeChoice } from '../pure/theme-cycle.ts';

/** Sent on the document when the choice changes, so that every theme button on the page shows it. */
export const THEME_EVENT = 'fwa-themechange';

/** The choice kept for this site, or `system` when there is none or storage is not allowed. */
export function storedTheme(): ThemeChoice {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return isThemeChoice(value) ? value : 'system';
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
    setTheme(isThemeChoice(event.newValue) ? event.newValue : 'system', false);
  });
}

/** The icon of each choice: a sun for light, a moon for dark, an apple (the fruit) for the system's. */
const ICONS: { readonly [choice in ThemeChoice]: IconName } = { light: 'sun', dark: 'moon', system: 'apple' };

let announcer: Announcer | undefined;

/** Says a change of theme once, politely, through one live region for the page. */
function announce(text: string): void {
  if (announcer === undefined) {
    announcer = new Announcer();
    document.body.append(announcer.element);
  }
  announcer.say(text, 'polite');
}

/**
 * The theme button (DESIGN 32.1): one button that shows the icon of the
 * choice in force and, pressed, moves to the next choice: system, light, dark,
 * and system again. Its name and its tooltip say the choice and what a press
 * does, and the change is said politely. Every theme button on the page shows
 * the same choice.
 */
export function themeButton(): HTMLButtonElement {
  followOtherTabs();
  const made = button([], { variant: 'quiet' });
  made.classList.add('fwa-theme-button');
  const tip = makeIconButton(made, ICONS[currentTheme()], themeButtonLabel(currentTheme()));
  const show = (): void => {
    const choice = currentTheme();
    made.querySelector('svg')?.replaceWith(icon(ICONS[choice]));
    made.setAttribute('data-theme-choice', choice);
    tip.setText(themeButtonLabel(choice));
  };
  made.addEventListener('click', () => {
    const next = nextTheme(currentTheme());
    setTheme(next);
    announce(`Theme: ${next}.`);
  });
  document.addEventListener(THEME_EVENT, show);
  show();
  return made;
}
