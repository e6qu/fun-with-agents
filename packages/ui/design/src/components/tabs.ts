// Tabs (WAI-ARIA APG tabs pattern, automatic activation): one tab in the
// page's tab order, arrows, Home and End move between tabs and show the
// panel, each tab names the panel it controls and each panel is labelled by
// its tab.

import { rovingIndex } from '../pure/keys.ts';
import { el, uid } from '../dom/dom.ts';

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
