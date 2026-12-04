// Tabs (WAI-ARIA APG tabs pattern, automatic activation): one tab in the
// page's tab order, arrows, Home and End move between tabs and show the
// panel, each tab names the panel it controls and each panel is labelled by
// its tab.

import { rovingIndex } from '../pure/keys.ts';
import { el, focusedWithin, uid, visuallyHidden } from '../dom/dom.ts';
import { icon } from './icons.ts';
import type { IconName } from './icons.ts';
import { tooltip } from './tooltip.ts';
import { stateDot } from './workbench.ts';
import type { StateKind } from './workbench.ts';

export interface TabsOptions {
  /** Called when the reader chooses a tab, by mouse or key; not when `select` is called. */
  readonly onSelect: (id: string) => void;
  /** Finds a panel by its id; by default in the document. A view built in code passes its own, before it is in the page. */
  readonly panel?: (id: string) => HTMLElement | undefined;
}

export class Tabs {
  readonly tablist: HTMLElement;
  private readonly onSelect: (id: string) => void;
  private readonly findPanel: (id: string) => HTMLElement | undefined;

  /**
   * Takes a tablist already in the page: an element with `role="tablist"` and
   * a name, holding buttons with `role="tab"`, ids, and `aria-controls` naming
   * their panels.
   */
  constructor(tablist: HTMLElement, options: TabsOptions) {
    this.tablist = tablist;
    this.onSelect = options.onSelect;
    this.findPanel = options.panel ?? ((id) => document.getElementById(id) ?? undefined);
    if (tablist.getAttribute('role') !== 'tablist') throw new Error('Tabs needs an element with role="tablist"');
    for (const tab of this.tabs()) {
      const panel = this.panelOf(tab);
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tab.id);
      tab.addEventListener('click', () => this.choose(tab, false));
    }
    tablist.addEventListener('keydown', (event) => {
      const tabs = this.tabs();
      const current = tabs.findIndex((tab) => tab === document.activeElement);
      if (current < 0) return;
      const orientation = tablist.getAttribute('aria-orientation') === 'vertical' ? 'vertical' : 'horizontal';
      const next = rovingIndex(tabs.length, current, event.key, orientation);
      const tab = next === undefined ? undefined : tabs[next];
      if (tab === undefined) return;
      event.preventDefault();
      this.choose(tab, true);
    });
    const selected = this.tabs().find((tab) => tab.getAttribute('aria-selected') === 'true') ?? this.tabs()[0];
    if (selected !== undefined) this.select(selected.id);
  }

  /** Shows a tab and its panel, as the page's state says; the reader's choice goes through `onSelect`. */
  select(id: string): void {
    for (const tab of this.tabs()) {
      const chosen = tab.id === id;
      tab.setAttribute('aria-selected', String(chosen));
      tab.tabIndex = chosen ? 0 : -1;
      this.panelOf(tab).hidden = !chosen;
    }
  }

  private choose(tab: HTMLElement, focus: boolean): void {
    this.select(tab.id);
    if (focus) tab.focus();
    this.onSelect(tab.id);
  }

  private tabs(): HTMLElement[] {
    return [...this.tablist.querySelectorAll<HTMLElement>('[role="tab"]')];
  }

  private panelOf(tab: HTMLElement): HTMLElement {
    const id = tab.getAttribute('aria-controls');
    const panel = id === null ? undefined : this.findPanel(id);
    if (panel === undefined) throw new Error(`the tab ${tab.id} controls no panel in the page`);
    return panel;
  }
}

export interface TabSpec {
  readonly label: string;
  readonly panel: HTMLElement;
}

/** Makes a tablist and its panels, for a view built in code. The panels follow the tablist in the returned element. */
export function createTabs(label: string, specs: readonly TabSpec[], onSelect: (index: number) => void = () => {}): { readonly element: HTMLElement; readonly tabs: Tabs } {
  const tablist = el('div', { role: 'tablist', 'aria-label': label, class: 'fwa-tablist' });
  const ids: string[] = [];
  for (const spec of specs) {
    const id = uid('fwa-tab');
    ids.push(id);
    if (spec.panel.id === '') spec.panel.id = uid('fwa-tabpanel');
    spec.panel.classList.add('fwa-tabpanel');
    if (!spec.panel.hasAttribute('tabindex')) spec.panel.tabIndex = 0;
    tablist.append(el('button', { type: 'button', role: 'tab', id, class: 'fwa-tab', 'aria-controls': spec.panel.id, 'aria-selected': String(ids.length === 1) }, spec.label));
  }
  const byId = new Map(specs.map((spec) => [spec.panel.id, spec.panel]));
  const element = el('div', { class: 'fwa-tabs' }, tablist, ...specs.map((spec) => spec.panel));
  const tabs = new Tabs(tablist, { onSelect: (id) => onSelect(ids.indexOf(id)), panel: (id) => byId.get(id) });
  return { element, tabs };
}

// --- the tab strip -----------------------------------------------------------------------------------------

/** A tab of a `TabStrip`. */
export interface StripTab {
  /** The tab's key, also its element's `data-key`. */
  readonly id: string;
  readonly label: string;
  /** The element ids of the tab and of the panel it controls. */
  readonly tabId: string;
  readonly panelId: string;
  readonly icon?: IconName;
  /** Set in mono: a path or a command. */
  readonly mono?: boolean;
  /** Shows ×; Delete closes it too. A pinned tab has neither. */
  readonly closable?: boolean;
  /** A mark before the label: a state, or `new` for a tab not seen yet. */
  readonly mark?: StateKind | 'new';
  /** Shown after the label as a pin. */
  readonly pinned?: boolean;
  /** Said after the name, such as "Failed, new run". */
  readonly description?: string;
  /** The tooltip, with the whole label or command. */
  readonly tip?: string;
}

export interface TabStripOptions {
  /** The tablist's name. */
  readonly label: string;
  /** A click, an arrow, Home or End (automatic activation). */
  readonly onSelect: (id: string) => void;
  /** × or Delete on a closable tab. */
  readonly onClose?: (id: string) => void;
  /** A double click on a tab, or F2. */
  readonly onRename?: (id: string) => void;
  readonly className?: string;
}

/**
 * A tablist drawn from data (APG tabs, automatic activation), for tabs that
 * come and go: the centre's tabs and the terminal panel's. A closable tab
 * shows × (hidden from assistive technology: Delete closes it from the
 * keyboard). The strip may hold no selected tab, when another strip holds the
 * selection; its tab stop is then its first tab.
 */
export class TabStrip {
  readonly element: HTMLElement;
  private tabs: readonly StripTab[] = [];
  private selected: string | undefined;
  private readonly renamable: boolean;

  constructor(options: TabStripOptions) {
    this.renamable = options.onRename !== undefined;
    this.element = el('div', { role: 'tablist', 'aria-label': options.label, class: `fwa-tabstrip ${options.className ?? ''}`.trim() });
    this.element.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const id = target?.closest('[role="tab"]')?.getAttribute('data-key') ?? undefined;
      if (id === undefined) return;
      if (target?.closest('.fwa-tab-close') != null) {
        event.stopPropagation();
        options.onClose?.(id);
        return;
      }
      // The second click of a double click: the tab is chosen already, and drawing it again would lose the dblclick.
      if (event.detail > 1 && id === this.selected) return;
      options.onSelect(id);
    });
    this.element.addEventListener('dblclick', (event) => {
      const id = event.target instanceof Element ? (event.target.closest('[role="tab"]')?.getAttribute('data-key') ?? undefined) : undefined;
      if (id !== undefined) options.onRename?.(id);
    });
    this.element.addEventListener('keydown', (event) => {
      const all = this.buttons();
      const current = all.findIndex((tab) => tab === document.activeElement);
      if (current < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
      const id = all[current]?.getAttribute('data-key') ?? undefined;
      if (event.key === 'Delete' && id !== undefined && this.tabs.find((tab) => tab.id === id)?.closable === true) {
        event.preventDefault();
        options.onClose?.(id);
        return;
      }
      if (event.key === 'F2' && id !== undefined && options.onRename !== undefined) {
        event.preventDefault();
        options.onRename(id);
        return;
      }
      const next = rovingIndex(all.length, current, event.key, 'horizontal');
      const nextId = next === undefined ? undefined : (all[next]?.getAttribute('data-key') ?? undefined);
      if (nextId === undefined) return;
      event.preventDefault();
      options.onSelect(nextId);
      this.focus(nextId);
    });
  }

  /** Draws the tabs, with `selected` chosen (or none), keeping the focus on the same tab. */
  update(tabs: readonly StripTab[], selected: string | undefined): void {
    const focused = focusedWithin(this.element)?.closest('[role="tab"]')?.getAttribute('data-key') ?? undefined;
    this.tabs = tabs;
    this.selected = tabs.some((tab) => tab.id === selected) ? selected : undefined;
    this.element.replaceChildren(...tabs.map((tab) => this.tab(tab)));
    const stop = this.selected ?? tabs[0]?.id;
    for (const button of this.buttons()) button.tabIndex = button.getAttribute('data-key') === stop ? 0 : -1;
    if (focused !== undefined) this.focus(tabs.some((tab) => tab.id === focused) ? focused : stop);
  }

  /** Moves the focus to a tab. */
  focus(id: string | undefined): void {
    const tab = this.buttons().find((button) => button.getAttribute('data-key') === id);
    if (tab === undefined) return;
    for (const button of this.buttons()) button.tabIndex = button === tab ? 0 : -1;
    tab.focus();
  }

  /** The tab stop, for a caller that moves the focus into the strip. */
  current(): HTMLElement | undefined {
    return this.buttons().find((button) => button.tabIndex === 0);
  }

  private tab(tab: StripTab): HTMLElement {
    const chosen = tab.id === this.selected;
    const made = el('button', { type: 'button', role: 'tab', id: tab.tabId, class: 'fwa-stab', 'data-key': tab.id, 'aria-selected': String(chosen), 'aria-controls': tab.panelId, tabindex: '-1' });
    if (tab.mark !== undefined) made.append(tab.mark === 'new' ? el('span', { class: 'fwa-stab-new', 'aria-hidden': 'true' }) : stateDot(tab.mark, ''));
    if (tab.icon !== undefined) made.append(icon(tab.icon));
    made.append(el('span', { class: `fwa-stab-label${tab.mono === true ? ' fwa-stab-label--mono' : ''}` }, tab.label));
    if (tab.description !== undefined && tab.description !== '') made.append(visuallyHidden(`, ${tab.description}`));
    if (tab.pinned === true) made.append(el('span', { class: 'fwa-stab-pin' }, icon('pin')), visuallyHidden(', pinned'));
    if (tab.closable === true) made.append(el('span', { class: 'fwa-tab-close', 'aria-hidden': 'true' }, icon('close')));
    if (this.renamable) made.setAttribute('aria-keyshortcuts', 'F2');
    if (tab.tip !== undefined) tooltip(made, tab.tip, { role: 'description' });
    return made;
  }

  private buttons(): HTMLElement[] {
    return [...this.element.querySelectorAll<HTMLElement>(':scope > [role="tab"]')];
  }
}
