// The parts of a conversation (DESIGN 32.1): a message, a tool line and the
// divider that starts a turn. Who wrote a message is shown by its shape (the
// reader's own raised, the agent's plain at body size) and said to a screen
// reader by a heading it does not show.

import { el } from '../dom/dom.ts';
import type { Attributes, Child } from '../dom/dom.ts';
import { uid, visuallyHidden } from '../dom/dom.ts';
import { iconButton, tag } from './button.ts';
import { icon } from './icons.ts';
import { stateDot } from './workbench.ts';

export type MessageRole = 'user' | 'agent';

/** A message: the reader's, raised, or the agent's, plain. */
export function chatMessage(role: MessageRole, content: readonly Child[], attributes: Attributes = {}): HTMLElement {
  const heading = el('h3', { class: 'fwa-visually-hidden' }, role === 'user' ? 'You' : 'Agent');
  return el('article', { class: `fwa-message fwa-message--${role}`, ...attributes }, heading, ...content);
}

export type ToolTone = 'ok' | 'fail' | 'run' | 'muted';

export interface ToolLineOptions {
  /** What the call did, in sans: "Edit", "Read", "Delegate →"; `$` for a shell command, set in mono. */
  readonly verb: string;
  /** What it did it to, in mono: a path, a command. Always shown, never "Ran a command". */
  readonly object?: string;
  /** How it went: ✓ (said "Done"), ✗ "1 failed" in bold, ● "7/20", or a quiet word ("denied"). */
  readonly result?: { readonly tone: ToolTone; readonly text: string };
  /** Short facts after the result, such as "4.2s". */
  readonly meta?: readonly string[];
  /** ↗ to the call's run in the terminal panel; `label` is its name, "Open run: npm test". */
  readonly run?: { readonly label: string; readonly onOpen: () => void };
  /** +N −M, opening a diff; `label` is said after the numbers: "diff of src/retry.ts". */
  readonly diff?: { readonly added: number; readonly removed: number; readonly label: string; readonly onOpen: () => void };
  /** The agent a delegation started, as a link to its chat. */
  readonly agent?: { readonly name: string; readonly onOpen: () => void; readonly decorate?: (link: HTMLButtonElement) => void };
  /** Who asked, when not the model: a program the model ran ("code"), or the agent core ("core"). */
  readonly origin?: 'model' | 'code' | 'system';
  readonly expanded: boolean;
  readonly onToggle: (open: boolean) => void;
  /** What the line shows when open; made the first time it opens. */
  readonly body: () => readonly Node[];
  /** In verbose density, the last lines of output under the line. */
  readonly peek?: string;
  readonly attributes?: Attributes;
}

/**
 * A tool call as one line on a rail (DESIGN 32.4): a disclosure button
 * (`aria-expanded`) holding the verb and the object, then the result, the
 * time, and links to the call's diff, run or agent. Opened, it shows what the
 * call was given and what it gave, inline below.
 */
export function toolLine(options: ToolLineOptions): HTMLLIElement {
  const bodyId = uid('fwa-tool-body');
  const verb = el('span', { class: `fwa-tool-verb${options.verb === '$' ? ' fwa-tool-verb--shell' : ''}` }, options.verb);
  const toggle = el('button', { type: 'button', class: 'fwa-tool-toggle', 'aria-expanded': String(options.expanded), 'aria-controls': bodyId }, icon('chevron'), verb);
  if (options.object !== undefined && options.object !== '') toggle.append(el('span', { class: 'fwa-tool-object', title: options.object }, options.object));
  const line = el('div', { class: 'fwa-tool-line' }, toggle);
  if (options.origin === 'code' || options.origin === 'system') line.append(tag(options.origin === 'code' ? 'code' : 'core'));
  if (options.agent !== undefined) {
    const agent = options.agent;
    const link = el('button', { type: 'button', class: 'fwa-tool-agent' }, agent.name);
    link.addEventListener('click', () => agent.onOpen());
    agent.decorate?.(link);
    line.append(link);
  }
  if (options.result !== undefined) line.append(toolResult(options.result));
  for (const fact of options.meta ?? []) line.append(el('span', { class: 'fwa-tool-meta' }, fact));
  if (options.diff !== undefined) {
    const diff = options.diff;
    // The name starts with what shows (WCAG 2.5.3), then says what it opens.
    const stat = el('button', { type: 'button', class: 'fwa-tool-stat' }, el('span', { class: 'fwa-add' }, `+${diff.added}`), ' ', el('span', { class: 'fwa-del' }, `−${diff.removed}`), visuallyHidden(`, ${diff.label}`));
    stat.addEventListener('click', () => diff.onOpen());
    line.append(stat);
  }
  if (options.run !== undefined) {
    const run = options.run;
    const open = iconButton('external', run.label, { onClick: () => run.onOpen() });
    open.classList.add('fwa-tool-run');
    line.append(open);
  }
  const body = el('div', { id: bodyId, class: 'fwa-tool-body' });
  let made = false;
  const show = (open: boolean): void => {
    if (open && !made) {
      body.append(...options.body());
      made = true;
    }
    body.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  };
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    show(open);
    options.onToggle(open);
  });
  show(options.expanded);
  const item = el('li', { class: `fwa-tool fwa-tool--${options.origin ?? 'model'}`, ...options.attributes }, line);
  if (options.peek !== undefined && options.peek !== '') item.append(el('div', { class: 'fwa-tool-peek', 'aria-hidden': 'true' }, el('pre', {}, options.peek)));
  item.append(body);
  return item;
}

function toolResult(result: { readonly tone: ToolTone; readonly text: string }): HTMLElement {
  const made = el('span', { class: `fwa-tool-result fwa-tool-result--${result.tone}` });
  if (result.tone === 'ok') made.append(stateDot('ok', result.text === '' ? 'Done' : ''));
  if (result.tone === 'fail') made.append(stateDot('fail', ''));
  if (result.tone === 'run') made.append(stateDot('run', result.text === '' ? 'Running' : ''));
  if (result.text !== '') made.append(result.text);
  return made;
}

/** Consecutive tool lines, on one rail. */
export function toolGroup(lines: readonly HTMLLIElement[], attributes: Attributes = {}): HTMLUListElement {
  return el('ul', { class: 'fwa-tools', ...attributes }, ...lines);
}

/** The line that starts a turn: "Turn 2", with the turn's actions (Diff, Rewind…) shown on hover and focus. */
export function turnDivider(text: string, attributes: Attributes = {}, actions: readonly HTMLElement[] = []): HTMLElement {
  const made = el('div', { class: 'fwa-divider', ...attributes }, el('span', { class: 'fwa-divider-text' }, text));
  if (actions.length > 0) made.append(el('span', { class: 'fwa-divider-actions' }, ...actions));
  return made;
}
