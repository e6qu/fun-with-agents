// The workbench (DESIGN 32.2): the parts of a window that docks its tool
// windows around the work, as JetBrains and VS Code do. A thin activity strip
// of icon toggles, side bars that name themselves once, collapsible sections,
// a status bar of short items, and the small marks they share: the state dot,
// the count badge and the context ring.

import { el, svg, uid, visuallyHidden } from '../dom/dom.ts';
import type { Attributes, Child } from '../dom/dom.ts';
import { icon } from './icons.ts';
import type { IconName } from './icons.ts';
import { showKeys } from './button.ts';
import { tooltip } from './tooltip.ts';
import type { Tooltip } from './tooltip.ts';

// --- the state dot -----------------------------------------------------------------------------------------

/** The states a row can be in: running, done, failed, waiting, and quiet (stopped or idle). */
export type StateKind = 'run' | 'ok' | 'fail' | 'wait' | 'idle';

const STATE_WORDS: { readonly [kind in StateKind]: string } = { run: 'Running', ok: 'Done', fail: 'Failed', wait: 'Waiting', idle: 'Idle' };

/**
 * A state as a shape: a pulsing dot, a check, a cross, a ring, or a grey dot.
 * The shape carries the state, so it never rests on colour alone (WCAG 1.4.1);
 * `said` is read in its place, and is empty when the name already says it.
 */
export function stateDot(kind: StateKind, said: string = STATE_WORDS[kind]): HTMLSpanElement {
  const dot = el('span', { class: `fwa-state fwa-state--${kind}`, 'data-state': kind });
  if (said === '') dot.setAttribute('aria-hidden', 'true');
  else dot.append(visuallyHidden(said));
  return dot;
}

/** The word a state dot says. */
export function stateWord(kind: StateKind): string {
  return STATE_WORDS[kind];
}

// --- the count badge ---------------------------------------------------------------------------------------

/**
 * A small count on a control, such as unseen runs. Hidden at zero; the control's name says the count.
 * The style sheet draws the number (`attr(data-count)`), so that it is not taken for part of the
 * control's visible label (WCAG 2.5.3) when the tooltip that names the control shows beside it.
 */
export function countBadge(count: number): HTMLSpanElement {
  const badge = el('span', { class: 'fwa-count', 'aria-hidden': 'true' });
  setCount(badge, count);
  return badge;
}

/** Sets a count badge's number, and hides it at zero. */
export function setCount(badge: HTMLElement, count: number): void {
  badge.setAttribute('data-count', count > 99 ? '99+' : String(count));
  badge.hidden = count <= 0;
}

// --- the activity strip ------------------------------------------------------------------------------------

export interface StripItem {
  readonly id: string;
  readonly icon: IconName;
  /** The name, also the tooltip: "Agents". */
  readonly label: string;
  /** Shown in the tooltip: "Alt 1". */
  readonly keys?: string;
}

export interface StripButton {
  readonly button: HTMLButtonElement;
  readonly tip: Tooltip;
  readonly badge: HTMLSpanElement;
}

/**
 * The activity strip: a column of icon toggle buttons (`aria-pressed`), the
 * views at the top and the rest at the bottom. Each names itself in its
 * tooltip, with its keys. A bottom item can carry a count.
 */
export function activityStrip(options: {
  readonly label: string;
  readonly views: readonly StripItem[];
  readonly bottom: readonly StripItem[];
  readonly onPress: (id: string) => void;
}): { readonly element: HTMLElement; readonly buttons: ReadonlyMap<string, StripButton> } {
  const buttons = new Map<string, StripButton>();
  const make = (item: StripItem): HTMLButtonElement => {
    const made = el('button', { type: 'button', class: 'fwa-strip-button', 'aria-pressed': 'false', 'data-view': item.id }, icon(item.icon));
    const tip = tooltip(made, item.label, { role: 'name' });
    if (item.keys !== undefined) showKeys(made, tip, item.keys);
    const badge = countBadge(0);
    made.append(badge);
    made.addEventListener('click', () => options.onPress(item.id));
    buttons.set(item.id, { button: made, tip, badge });
    return made;
  };
  const element = el('nav', { class: 'fwa-strip', 'aria-label': options.label }, ...options.views.map(make), el('span', { class: 'fwa-strip-gap' }), ...options.bottom.map(make));
  return { element, buttons };
}

// --- the side bar ------------------------------------------------------------------------------------------

/**
 * A side bar: a complementary landmark named after what it shows, with that
 * one word as its title, tools beside the title, and a body.
 */
export function sideBar(options: { readonly title: string; readonly tools?: readonly HTMLElement[]; readonly body: readonly Child[]; readonly attributes?: Attributes }): HTMLElement {
  const titleId = uid('fwa-side-title');
  return el(
    'section',
    { class: 'fwa-side-view', 'aria-labelledby': titleId, ...options.attributes },
    el('div', { class: 'fwa-side-head' }, el('h2', { id: titleId, class: 'fwa-side-title' }, options.title), ...(options.tools ?? [])),
    ...options.body,
  );
}

// --- the collapsible section -------------------------------------------------------------------------------

export interface CollapsibleSection {
  readonly element: HTMLElement;
  readonly body: HTMLElement;
  /** The text at the right of the header, such as "3 · +22 −6". */
  readonly setMeta: (text: string) => void;
  readonly setOpen: (open: boolean) => void;
}

/**
 * A section with a disclosure header (APG disclosure): a heading holding a
 * button with `aria-expanded`, the section's name and a short meta on the right.
 */
export function collapsibleSection(options: { readonly title: string; readonly open?: boolean; readonly level?: 2 | 3; readonly onToggle?: (open: boolean) => void; readonly attributes?: Attributes }): CollapsibleSection {
  const bodyId = uid('fwa-section');
  const meta = el('span', { class: 'fwa-section-meta' });
  const toggle = el('button', { type: 'button', class: 'fwa-section-toggle', 'aria-expanded': 'true', 'aria-controls': bodyId }, icon('chevron'), el('span', { class: 'fwa-section-title' }, options.title), meta);
  const heading = el(options.level === 3 ? 'h3' : 'h2', { class: 'fwa-section-head' }, toggle);
  const body = el('div', { id: bodyId, class: 'fwa-section-body' });
  const element = el('section', { class: 'fwa-section', ...options.attributes }, heading, body);
  const setOpen = (open: boolean): void => {
    toggle.setAttribute('aria-expanded', String(open));
    body.hidden = !open;
  };
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    setOpen(open);
    options.onToggle?.(open);
  });
  setOpen(options.open ?? true);
  return { element, body, setMeta: (text) => { meta.textContent = text; }, setOpen };
}

// --- the status bar ----------------------------------------------------------------------------------------

/** The status bar: a contentinfo landmark with items on the left and on the right. */
export function statusBar(left: readonly HTMLElement[], right: readonly HTMLElement[], attributes: Attributes = {}): HTMLElement {
  return el('footer', { class: 'fwa-statusbar', ...attributes }, ...left, el('span', { class: 'fwa-statusbar-gap' }), ...right);
}

/** A status-bar item: text, or a button when it opens something. Hidden while it has nothing to say. */
export function statusItem(content: readonly Child[], options: { readonly onClick?: () => void; readonly attributes?: Attributes } = {}): HTMLElement {
  if (options.onClick === undefined) return el('span', { class: 'fwa-statusbar-item', ...options.attributes }, ...content);
  const made = el('button', { type: 'button', class: 'fwa-statusbar-item fwa-statusbar-button', ...options.attributes }, ...content);
  const onClick = options.onClick;
  made.addEventListener('click', () => onClick());
  return made;
}

// --- the context ring --------------------------------------------------------------------------------------

export interface ContextRing {
  readonly element: HTMLElement;
  /** `used` of `limit`, and the text of the tooltip: "Context 82k / 200k". */
  readonly update: (used: number, limit: number, said: string) => void;
}

const RING_R = 6;
const RING_C = 2 * Math.PI * RING_R;

/** How full the context is: a 16px ring and a percentage; the tooltip has the numbers. */
export function contextRing(): ContextRing {
  const fill = svg('circle', { class: 'fwa-ring-fill', cx: '8', cy: '8', r: String(RING_R) });
  const ring = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' }, svg('circle', { class: 'fwa-ring-track', cx: '8', cy: '8', r: String(RING_R) }), fill);
  const percent = el('span', { class: 'fwa-ring-percent' });
  const element = el('span', { class: 'fwa-ring', tabindex: '0', role: 'img' }, ring, percent);
  const tip = tooltip(element, '', { role: 'name' });
  const update = (used: number, limit: number, said: string): void => {
    const share = limit > 0 ? Math.min(1, used / limit) : 0;
    fill.setAttribute('stroke-dasharray', `${(share * RING_C).toFixed(2)} ${RING_C.toFixed(2)}`);
    percent.textContent = `${Math.round(share * 100)}%`;
    element.classList.toggle('fwa-ring--high', share >= 0.8);
    tip.setText(said);
  };
  update(0, 0, 'Context');
  return { element, update };
}
