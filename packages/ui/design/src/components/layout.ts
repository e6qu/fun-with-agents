// Layout and grouping: the split pane, the toolbar, the data table and the
// form field.

import { rovingIndex } from '../pure/keys.ts';
import { el, uid, visuallyHidden } from '../dom/dom.ts';
import type { Child } from '../dom/dom.ts';

// --- the split pane ----------------------------------------------------------------------------------------

export interface SplitOptions {
  readonly first: HTMLElement;
  readonly second: HTMLElement;
  /** The separator's accessible name, such as "Resize the file list". */
  readonly label: string;
  /** `horizontal`: side by side, with a vertical separator; `vertical`: one above the other. */
  readonly direction: 'horizontal' | 'vertical';
  /** The first pane's share, in percent. */
  readonly initial: number;
  readonly min?: number;
  readonly max?: number;
}

/**
 * Two panes and a separator between them (WAI-ARIA APG window splitter): the
 * separator is focusable, says the first pane's share, and moves with the
 * arrows (5 percent a step), Home and End, or the pointer. Enter, or a click
 * on the separator with no drag, folds the first pane to its least share and
 * opens it again to where it was, so that resizing does not need a drag
 * (WCAG 2.5.7).
 */
export class SplitPane {
  readonly element: HTMLElement;
  private readonly separator: HTMLElement;
  private readonly first: HTMLElement;
  private readonly min: number;
  private readonly max: number;
  private share: number;
  /** The share to open to again, while the first pane is folded. */
  private unfolded: number | undefined;

  constructor(options: SplitOptions) {
    this.first = options.first;
    this.min = options.min ?? 10;
    this.max = options.max ?? 90;
    this.share = options.initial;
    if (options.first.id === '') options.first.id = uid('fwa-pane');
    options.first.classList.add('fwa-split-pane');
    options.second.classList.add('fwa-split-pane', 'fwa-split-pane--rest');
    this.separator = el('div', {
      class: 'fwa-split-separator',
      role: 'separator',
      tabindex: '0',
      'aria-label': options.label,
      'aria-controls': options.first.id,
      // The separator runs across the direction the panes are laid out in.
      'aria-orientation': options.direction === 'horizontal' ? 'vertical' : 'horizontal',
      'aria-valuemin': String(this.min),
      'aria-valuemax': String(this.max),
    });
    this.element = el('div', { class: `fwa-split fwa-split--${options.direction}` }, options.first, this.separator, options.second);
    const grow = options.direction === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
    const shrink = options.direction === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
    this.separator.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.fold();
        return;
      }
      const to = event.key === grow ? this.share + 5 : event.key === shrink ? this.share - 5 : event.key === 'Home' ? this.min : event.key === 'End' ? this.max : undefined;
      if (to === undefined) return;
      event.preventDefault();
      this.set(to);
    });
    this.separator.addEventListener('pointerdown', (event) => {
      this.separator.setPointerCapture(event.pointerId);
      const startX = event.clientX;
      const startY = event.clientY;
      let dragged = false;
      const move = (moved: PointerEvent): void => {
        // A few pixels of a hand's shake are not a drag.
        if (!dragged && Math.abs(moved.clientX - startX) + Math.abs(moved.clientY - startY) < 4) return;
        dragged = true;
        const box = this.element.getBoundingClientRect();
        const at = options.direction === 'horizontal' ? (moved.clientX - box.left) / box.width : (moved.clientY - box.top) / box.height;
        this.set(at * 100);
      };
      const end = (ended: PointerEvent): void => {
        if (ended.type === 'pointerup' && !dragged) this.fold();
        this.separator.removeEventListener('pointermove', move);
        this.separator.removeEventListener('pointerup', end);
        this.separator.removeEventListener('pointercancel', end);
      };
      this.separator.addEventListener('pointermove', move);
      this.separator.addEventListener('pointerup', end);
      this.separator.addEventListener('pointercancel', end);
    });
    this.set(options.initial);
  }

  /** Folds the first pane to its least share, or opens it again to where it was. */
  fold(): void {
    if (this.unfolded !== undefined && this.share === this.min) {
      const to = this.unfolded;
      this.set(to);
      return;
    }
    const was = this.share;
    this.set(this.min);
    this.unfolded = was === this.min ? undefined : was;
  }

  /** Sets the first pane's share, within the bounds. */
  set(share: number): void {
    this.unfolded = undefined;
    this.share = Math.round(Math.min(this.max, Math.max(this.min, share)));
    this.separator.setAttribute('aria-valuenow', String(this.share));
    this.first.style.flexBasis = `${this.share}%`;
  }

  value(): number {
    return this.share;
  }
}

// --- the toolbar -------------------------------------------------------------------------------------------

/**
 * A row of controls (WAI-ARIA APG toolbar): one stop in the tab order, the
 * arrows, Home and End move between the controls.
 */
export function toolbar(label: string, controls: readonly HTMLElement[]): HTMLElement {
  const bar = el('div', { role: 'toolbar', 'aria-label': label, class: 'fwa-toolbar' }, ...controls);
  const items = (): HTMLElement[] => [...bar.children].filter((child): child is HTMLElement => child instanceof HTMLElement && !child.hasAttribute('disabled'));
  const rove = (to: HTMLElement): void => {
    for (const item of items()) item.tabIndex = item === to ? 0 : -1;
  };
  const first = items()[0];
  if (first !== undefined) rove(first);
  bar.addEventListener('focusin', (event) => {
    if (event.target instanceof HTMLElement && event.target.parentElement === bar) rove(event.target);
  });
  bar.addEventListener('keydown', (event) => {
    const all = items();
    const current = all.findIndex((item) => item === document.activeElement);
    if (current < 0) return;
    const next = rovingIndex(all.length, current, event.key, bar.getAttribute('aria-orientation') === 'vertical' ? 'vertical' : 'horizontal');
    const target = next === undefined ? undefined : all[next];
    if (target === undefined) return;
    event.preventDefault();
    rove(target);
    target.focus();
  });
  return bar;
}

// --- the data table ----------------------------------------------------------------------------------------

export interface Column {
  readonly key: string;
  readonly label: string;
  readonly numeric?: boolean;
  /** The header is read and not shown, for a column whose cells say what they are, such as a bar. */
  readonly hideLabel?: boolean;
}

export interface Row {
  readonly key: string;
  /** One cell per column, in order; the first is the row's header. */
  readonly cells: readonly Child[];
  readonly className?: string;
}

/** A table with a caption, column headers and a header cell for each row (WCAG 1.3.1). */
export function dataTable(caption: string, columns: readonly Column[], rows: readonly Row[], options: { readonly captionHidden?: boolean } = {}): HTMLTableElement {
  const table = el(
    'table',
    { class: 'fwa-table' },
    el('caption', options.captionHidden === true ? { class: 'fwa-visually-hidden' } : {}, caption),
    el('thead', {}, el('tr', {}, ...columns.map((column) => el('th', { scope: 'col', class: column.numeric === true ? 'fwa-numeric' : '' }, column.hideLabel === true ? visuallyHidden(column.label) : column.label)))),
  );
  const body = el('tbody');
  for (const row of rows) {
    const cells = columns.map((column, index) => {
      const content = row.cells[index] ?? '';
      const attributes = { class: column.numeric === true ? 'fwa-numeric' : '' };
      return index === 0 ? el('th', { ...attributes, scope: 'row' }, content) : el('td', attributes, content);
    });
    body.append(el('tr', { 'data-key': row.key, class: row.className ?? '' }, ...cells));
  }
  table.append(body);
  return table;
}

/**
 * A table too wide for its place scrolls sideways inside a box of its own,
 * so that no word or number is broken to fit (WCAG 1.4.10 allows a table two
 * dimensions). The box is a named region the keyboard can reach and scroll.
 */
export function tableScroller(table: HTMLElement, label: string): HTMLElement {
  return el('div', { class: 'fwa-table-scroll', role: 'region', 'aria-label': label, tabindex: '0' }, table);
}

// --- form fields -------------------------------------------------------------------------------------------

export interface FieldOptions {
  readonly label: string;
  /** Help shown under the field and read with it (`aria-describedby`), never a placeholder. */
  readonly description?: string;
  readonly type?: 'text' | 'password' | 'search';
  readonly name?: string;
  readonly required?: boolean;
  readonly autocomplete?: string;
  readonly multiline?: boolean;
}

/** A labelled text field, with its help text tied to it. */
export function textField(options: FieldOptions): { readonly element: HTMLElement; readonly input: HTMLInputElement | HTMLTextAreaElement } {
  const id = uid('fwa-field');
  const describedBy = options.description === undefined ? undefined : `${id}-help`;
  const attributes: { [name: string]: string } = { id, class: 'fwa-input' };
  if (options.name !== undefined) attributes['name'] = options.name;
  if (options.autocomplete !== undefined) attributes['autocomplete'] = options.autocomplete;
  if (describedBy !== undefined) attributes['aria-describedby'] = describedBy;
  if (options.required === true) attributes['required'] = '';
  const input = options.multiline === true ? el('textarea', { ...attributes, rows: '3' }) : el('input', { ...attributes, type: options.type ?? 'text' });
  const element = el('div', { class: 'fwa-field' }, el('label', { for: id, class: 'fwa-field-label' }, options.label), input);
  if (describedBy !== undefined) element.append(el('p', { id: describedBy, class: 'fwa-field-help' }, options.description ?? ''));
  return { element, input };
}
