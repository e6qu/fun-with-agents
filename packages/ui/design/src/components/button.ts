// Buttons, badges, the skip link and the visually hidden class: the small
// parts every view is made of.

import { el, visuallyHidden } from '../dom/dom.ts';
import type { Attributes, Child } from '../dom/dom.ts';

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger' | 'link';

export interface ButtonOptions {
  readonly variant?: ButtonVariant;
  readonly type?: 'button' | 'submit';
  /** Further attributes: an id, `aria-describedby`, `aria-pressed`. */
  readonly attributes?: Attributes;
  readonly onClick?: (event: MouseEvent) => void;
}

/** A button. Every variant is at least 24 by 24 pixels and shows its focus. */
export function button(content: Child | readonly Child[], options: ButtonOptions = {}): HTMLButtonElement {
  const children = typeof content === 'string' || content instanceof Node ? [content] : content;
  const made = el('button', { type: options.type ?? 'button', class: `fwa-button fwa-button--${options.variant ?? 'secondary'}`, ...options.attributes }, ...children);
  if (options.onClick !== undefined) made.addEventListener('click', options.onClick);
  return made;
}

/** A button that shows only a symbol: the label is its accessible name and its tooltip. */
export function iconButton(symbol: string, label: string, options: ButtonOptions = {}): HTMLButtonElement {
  const made = button([el('span', { 'aria-hidden': 'true' }, symbol), visuallyHidden(label)], { ...options, variant: options.variant ?? 'quiet' });
  made.classList.add('fwa-button--icon');
  return made;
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
export function skipLink(target: string, text = 'Skip to the main content'): HTMLAnchorElement {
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
