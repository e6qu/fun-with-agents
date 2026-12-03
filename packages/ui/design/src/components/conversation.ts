// The parts of a conversation (DESIGN 32.1): a message, a tool card and the
// divider that starts a turn. Who wrote a message is shown by its shape (the
// reader's own raised, the agent's plain at body size) and said to a screen
// reader by a heading it does not show.

import { el } from '../dom/dom.ts';
import type { Attributes, Child } from '../dom/dom.ts';
import { statusBadge, tag } from './button.ts';
import type { Tone } from './button.ts';
import { icon } from './icons.ts';

export type MessageRole = 'user' | 'agent';

/** A message: the reader's, raised, or the agent's, plain. */
export function chatMessage(role: MessageRole, content: readonly Child[], attributes: Attributes = {}): HTMLElement {
  const heading = el('h3', { class: 'fwa-visually-hidden' }, role === 'user' ? 'You' : 'Agent');
  return el('article', { class: `fwa-message fwa-message--${role}`, ...attributes }, heading, ...content);
}

export interface ToolCardOptions {
  /** What the call does, with its subject: "Run ls -la". */
  readonly title: string;
  /** The end of the title a reader would copy, set in mono; empty when there is none. */
  readonly subject: string;
  readonly status: { readonly text: string; readonly tone: Tone };
  /** Who asked: the model; a program the model ran, which is indented under it; or the agent core, which is quieter. */
  readonly origin: 'model' | 'code' | 'system';
  /** Open at first: a call that failed or changed a file needs the reader's eye. */
  readonly open: boolean;
  readonly body: readonly Node[];
  readonly attributes?: Attributes;
}

/**
 * A tool call, collapsed to one line that names what ran and how it went,
 * opened to show what it was given and what it wrote. The whole title is
 * shown, wrapped: a title cut short could only be read in full by hovering.
 */
export function toolCard(options: ToolCardOptions): HTMLDetailsElement {
  const words = options.subject !== '' && options.title.endsWith(options.subject) ? options.title.slice(0, options.title.length - options.subject.length).trimEnd() : options.title;
  const title = el('span', { class: 'fwa-card-title' }, words);
  if (words !== options.title) title.append(' ', el('code', { class: 'fwa-id' }, options.subject));
  const origin = options.origin === 'code' ? tag('from code') : options.origin === 'system' ? tag('by the agent core') : '';
  const summary = el('summary', { class: 'fwa-card-summary' }, icon('chevron'), title, origin, el('span', { class: 'fwa-card-status' }, statusBadge(options.status.text, options.status.tone)));
  const card = el('details', { class: `fwa-card fwa-card--${options.origin}`, ...options.attributes }, summary, ...options.body);
  if (options.open) card.open = true;
  return card;
}

/** The line that starts a turn, with what the agent core did as it started: "Turn 2 · snapshot kept". */
export function turnDivider(text: string, attributes: Attributes = {}): HTMLElement {
  return el('p', { class: 'fwa-divider', ...attributes }, el('span', { class: 'fwa-divider-text' }, text));
}
