// Buttons, badges, the skip link and the visually hidden class: the small
// parts every view is made of.

import { el } from '../dom/dom.ts';
import type { Attributes, Child } from '../dom/dom.ts';
import { icon } from './icons.ts';
import type { IconName } from './icons.ts';
import { tooltip } from './tooltip.ts';
import type { Tooltip } from './tooltip.ts';

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger' | 'link';

export interface ButtonOptions {
  readonly variant?: ButtonVariant;
  /** Large for the one main action of a page, such as a form's only button. */
  readonly size?: 'regular' | 'large';
  readonly type?: 'button' | 'submit';
  /** Further attributes: an id, `aria-describedby`, `aria-pressed`. */
  readonly attributes?: Attributes;
  readonly onClick?: (event: MouseEvent) => void;
  /** The keys that do the same, as shown ("Ctrl K"); an icon button shows them in its tooltip and sets `aria-keyshortcuts`. */
  readonly keys?: string;
}

/** A button. Every variant is at least 24 by 24 pixels and shows its focus. */
export function button(content: Child | readonly Child[], options: ButtonOptions = {}): HTMLButtonElement {
  const children = typeof content === 'string' || content instanceof Node ? [content] : content;
  const made = el('button', { type: options.type ?? 'button', class: `fwa-button fwa-button--${options.variant ?? 'secondary'}${options.size === 'large' ? ' fwa-button--large' : ''}`, ...options.attributes }, ...children);
  if (options.onClick !== undefined) made.addEventListener('click', options.onClick);
  return made;
}

/**
 * A button that shows only an icon (DESIGN 32.1). Its label is its accessible
 * name and the text of its tooltip, which shows on hover and on focus; the
 * tooltip is returned so that a button whose meaning changes can say so.
 */
export function iconButton(name: IconName, label: string, options: ButtonOptions = {}): HTMLButtonElement {
  const made = button([], { ...options, variant: options.variant ?? 'quiet' });
  makeIconButton(made, name, label, options.keys);
  return made;
}

/**
 * Turns a button already in the page (the web client's markup) into an icon
 * button: its content becomes the icon, and its text the tooltip that names it.
 */
export function makeIconButton(target: HTMLButtonElement, name: IconName, label: string, keys?: string): Tooltip {
  target.classList.add('fwa-button', 'fwa-button--icon');
  target.replaceChildren(icon(name));
  target.removeAttribute('aria-label');
  const made = tooltip(target, label, { role: 'name' });
  if (keys !== undefined) showKeys(target, made, keys);
  return made;
}

/**
 * Shows the keys of a control in its tooltip, as a `<kbd>` that is not read
 * with the name, and says them to assistive technology in `aria-keyshortcuts`
 * ("Ctrl K" becomes "Control+K"). The style sheet draws the keys, from
 * `data-keys`, so that they are not taken for part of the label the tooltip
 * shows (WCAG 2.5.3).
 */
export function showKeys(target: HTMLElement, made: Tooltip, keys: string): void {
  made.element.append(el('kbd', { 'aria-hidden': 'true', 'data-keys': keys }));
  target.setAttribute('aria-keyshortcuts', keyShortcuts(keys));
}

/** "Ctrl Shift `" as `aria-keyshortcuts` says it: "Control+Shift+`". */
export function keyShortcuts(keys: string): string {
  const names: { readonly [word: string]: string } = { Ctrl: 'Control', Esc: 'Escape', Del: 'Delete' };
  return keys
    .split(' / ')
    .map((one) => one.split(' ').map((word) => names[word] ?? word).join('+'))
    .join(' ');
}

export type Tone = 'neutral' | 'info' | 'running' | 'success' | 'warning' | 'danger';

/**
 * A status badge: a dot and the status in words. The words carry the status;
 * the colour only repeats it (WCAG 1.4.1), and in forced colours the dot
 * keeps its colour.
 */
export function statusBadge(text: string, tone: Tone, attributes: Attributes = {}): HTMLSpanElement {
  return el('span', { class: `fwa-badge fwa-tone-${tone}`, ...attributes }, el('span', { class: 'fwa-badge-dot', 'aria-hidden': 'true' }), el('span', { class: 'fwa-badge-text' }, text));
}

/** A small label for a kind of thing, with no status in it. */
export function tag(text: string): HTMLSpanElement {
  return el('span', { class: 'fwa-tag' }, text);
}

/** The first stop of the page: a link past the navigation to the main content (WCAG 2.4.1). Shown when it has the focus. */
export function skipLink(target: string, text = 'Skip to content'): HTMLAnchorElement {
  const link = el('a', { class: 'fwa-skip-link', href: `#${target}` }, text);
  wireSkipLink(link, target);
  return link;
}

/**
 * Makes a skip link written in a page's markup move the focus itself, without
 * following its `#` address: the web client keeps its own state in the
 * address's fragment, which the link would replace.
 */
export function wireSkipLink(link: HTMLAnchorElement, target: string): void {
  link.addEventListener('click', (event) => {
    const into = document.getElementById(target);
    if (into === null) return;
    event.preventDefault();
    if (!into.hasAttribute('tabindex')) into.setAttribute('tabindex', '-1');
    into.focus();
  });
}
