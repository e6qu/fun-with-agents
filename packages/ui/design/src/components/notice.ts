// The notice and the empty state (DESIGN 32.1): the two shared ways a view
// says something about itself, rather than each surface drawing its own.

import { el } from '../dom/dom.ts';
import type { Attributes, Child } from '../dom/dom.ts';
import { button } from './button.ts';
import { icon } from './icons.ts';

export type NoticeTone = 'info' | 'warning' | 'error';

/** A button on a notice or an empty state: what the reader can do about it. */
export interface Action {
  readonly label: string;
  readonly onClick: (event: MouseEvent) => void;
  /** Further attributes of the button: an id, a `data-key`. */
  readonly attributes?: Attributes;
}

export interface NoticeOptions {
  readonly tone: NoticeTone;
  readonly action?: Action;
  /** More that most readers do not need, behind a disclosure: a provider's own words, a code. */
  readonly more?: { readonly summary: string; readonly text: string };
  /** Further attributes of the notice: an id, a role of `status` or `alert` when it is announced. */
  readonly attributes?: Attributes;
}

/**
 * A notice: a line or two about the view, in a tone, with an icon. The words
 * say the tone too ("Stopped", "Connection lost"); the icon and the colour
 * only repeat it (WCAG 1.4.1). A notice is not announced unless the caller
 * gives it a live role, since most are drawn with the page.
 */
export function notice(content: Child | readonly Child[], options: NoticeOptions): HTMLDivElement {
  const children = typeof content === 'string' || content instanceof Node ? [content] : content;
  const body = el('div', { class: 'fwa-notice-body' }, el('p', { class: 'fwa-notice-text' }, ...children));
  if (options.more !== undefined) {
    body.append(el('details', { class: 'fwa-notice-more' }, el('summary', {}, options.more.summary), el('p', {}, options.more.text)));
  }
  const made = el('div', { class: `fwa-notice fwa-notice--${options.tone}`, ...options.attributes }, icon(options.tone), body);
  if (options.action !== undefined) made.append(actionButton(options.action));
  return made;
}

export interface EmptyStateOptions {
  /** What the view would show, and that there is none yet. */
  readonly title: string;
  /** How to start. */
  readonly body: string;
  readonly action?: Action;
  readonly attributes?: Attributes;
}

/** An empty state: what would be here, how to start, and at most one button to start with. */
export function emptyState(options: EmptyStateOptions): HTMLDivElement {
  const made = el('div', { class: 'fwa-empty', ...options.attributes }, el('p', { class: 'fwa-empty-title' }, options.title), el('p', { class: 'fwa-empty-body' }, options.body));
  if (options.action !== undefined) made.append(actionButton(options.action));
  return made;
}

function actionButton(action: Action): HTMLButtonElement {
  return button(action.label, { onClick: action.onClick, ...(action.attributes === undefined ? {} : { attributes: action.attributes }) });
}
