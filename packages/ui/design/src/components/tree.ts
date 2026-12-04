// A tree view (WAI-ARIA APG tree view pattern, single selection): for file
// trees, agent trees and any nested list a reader moves through. One item is
// in the page's tab order; the keys are those of `treeKey`. The view is
// redrawn from data on every change and keeps the focus on the same item.

import { treeKey } from '../pure/keys.ts';
import type { TreeRow } from '../pure/keys.ts';
import { el, focusedWithin, visuallyHidden } from '../dom/dom.ts';
import { iconButton } from './button.ts';
import type { IconName } from './icons.ts';
import { stateDot } from './workbench.ts';
import type { StateKind } from './workbench.ts';

export interface TreeNode {
  readonly id: string;
  readonly label: string;
  /** Short text after the label, such as a size or a state. */
  readonly meta?: string;
  /** Read with the item and not shown, such as what an icon or a colour says. */
  readonly description?: string;
  /**
   * `branch` can be opened; `leaf` cannot; `note` says something about its
   * place in the tree ("Empty.", "Reading…") and does nothing.
   */
  readonly kind: 'branch' | 'leaf' | 'note';
  readonly expanded?: boolean;
  /** A branch's children, shown when it is open. */
  readonly children?: readonly TreeNode[];
  /** The one item chosen (`aria-selected`), such as the file shown. */
  readonly selected?: boolean;
  /** Further classes for the item's row, for a view's own styles and tests. */
  readonly className?: string;
  /** A state dot before the label; say the state in `description` too. */
  readonly state?: StateKind;
  /** A mark for a kind of item: a workflow's diamond. */
  readonly glyph?: 'workflow';
  /** A button at the end of the row, shown on hover and focus, such as Stop. It is a tab stop only on the item that is. */
  readonly action?: { readonly icon: IconName; readonly label: string; readonly onClick: () => void };
}

export interface TreeClasses {
  readonly row?: string;
  readonly label?: string;
  readonly meta?: string;
}

export interface TreeOptions {
  /** The tree's accessible name. */
  readonly label: string;
  /** Enter, Space or a click on an item. */
  readonly onActivate: (id: string) => void;
  /** Right or Left on a branch, or a click on its mark: the caller changes `expanded` and calls `update`. */
  readonly onToggle: (id: string, expand: boolean) => void;
  readonly classes?: TreeClasses;
  /** Called for each item drawn, to add a hover card or a test's hook: the item, its row and its data. */
  readonly decorate?: (item: HTMLLIElement, row: HTMLElement, node: TreeNode) => void;
}

export class TreeView {
  readonly element: HTMLUListElement;
  private readonly options: TreeOptions;
  private nodes: readonly TreeNode[] = [];
  /** The item that is in the tab order, kept across redraws. */
  private active: string | undefined;

  constructor(options: TreeOptions) {
    this.options = options;
    this.element = el('ul', { role: 'tree', class: 'fwa-tree', 'aria-label': options.label });
    this.element.addEventListener('keydown', (event) => this.key(event));
    this.element.addEventListener('focusin', (event) => {
      const item = event.target instanceof Element ? event.target.closest('[role="treeitem"]') : null;
      const id = item?.getAttribute('data-key');
      if (id !== null && id !== undefined) this.makeActive(id);
    });
  }

  update(nodes: readonly TreeNode[]): void {
    this.nodes = nodes;
    const had = focusedWithin(this.element)?.closest('[role="treeitem"]')?.getAttribute('data-key') ?? undefined;
    this.element.replaceChildren(...nodes.map((node) => this.item(node, 1, undefined)));
    const ids = this.visible().map((row) => row.id);
    // Away from the tree, its tab stop follows the selection, so that Tab comes back to the item shown (APG).
    const selected = this.firstSelected(nodes);
    if (had === undefined && selected !== undefined) this.active = selected;
    if (this.active === undefined || !ids.includes(this.active)) this.active = selected ?? ids[0];
    if (this.active !== undefined) this.makeActive(this.active);
    if (had !== undefined) this.focus(ids.includes(had) ? had : this.active);
  }

  /** Moves the focus to an item, as a key would. */
  focus(id: string | undefined): void {
    if (id === undefined) return;
    const item = this.find(id);
    if (item === undefined) return;
    this.makeActive(id);
    item.focus();
  }

  private item(node: TreeNode, level: number, parent: string | undefined): HTMLLIElement {
    const classes = this.options.classes ?? {};
    const twisty = node.kind === 'branch' ? (node.expanded === true ? '▾' : '▸') : '';
    const row = el(
      'span',
      { class: `fwa-tree-row ${classes.row ?? ''} ${node.className ?? ''}`.trim() },
      el('span', { class: 'fwa-tree-twisty', 'aria-hidden': 'true' }, twisty),
      node.glyph === 'workflow' ? el('span', { class: 'fwa-tree-glyph', 'aria-hidden': 'true' }) : '',
      node.state === undefined ? '' : stateDot(node.state, ''),
      el('span', { class: `fwa-tree-label ${classes.label ?? ''}`.trim() }, node.label),
      node.meta === undefined ? '' : el('span', { class: `fwa-tree-meta ${classes.meta ?? ''}`.trim() }, node.meta),
      node.description === undefined ? '' : visuallyHidden(`, ${node.description}`),
    );
    if (node.action !== undefined) {
      const action = node.action;
      const made = iconButton(action.icon, action.label, {
        onClick: (event) => {
          event.stopPropagation();
          action.onClick();
        },
        attributes: { tabindex: '-1' },
      });
      made.classList.add('fwa-tree-action');
      made.addEventListener('keydown', (event) => event.stopPropagation());
      row.append(made);
    }
    const attributes: { [name: string]: string } = { role: 'treeitem', class: `fwa-tree-item fwa-tree-item--${node.kind}`, 'data-key': node.id, 'aria-level': String(level), tabindex: '-1' };
    if (parent !== undefined) attributes['data-parent'] = parent;
    if (node.kind === 'branch') attributes['aria-expanded'] = String(node.expanded === true);
    // A branch may be chosen too, as an agent with children is (32.3); a tree of files leaves its folders unmarked.
    if (node.kind === 'leaf' || (node.kind === 'branch' && node.selected !== undefined)) attributes['aria-selected'] = String(node.selected === true);
    if (node.kind === 'note') attributes['aria-disabled'] = 'true';
    const item = el('li', attributes, row);
    row.addEventListener('click', (event) => {
      event.stopPropagation();
      if (event.target instanceof Element && event.target.closest('.fwa-tree-action') !== null) return;
      this.focus(node.id);
      if (node.kind === 'note') return;
      this.options.onActivate(node.id);
    });
    if (node.kind === 'branch' && node.expanded === true && node.children !== undefined) {
      item.append(el('ul', { role: 'group', class: 'fwa-tree-group' }, ...node.children.map((child) => this.item(child, level + 1, node.id))));
    }
    this.options.decorate?.(item, row, node);
    return item;
  }

  private key(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const current = this.active;
    if (current === undefined) return;
    const action = treeKey(this.visible(), current, event.key);
    switch (action.kind) {
      case 'None':
        return;
      case 'Focus':
        this.focus(action.id);
        break;
      case 'Expand':
        this.options.onToggle(action.id, true);
        break;
      case 'Collapse':
        this.options.onToggle(action.id, false);
        break;
      case 'Activate':
        if (this.find(action.id)?.getAttribute('aria-disabled') !== 'true') this.options.onActivate(action.id);
        break;
    }
    event.preventDefault();
  }

  /** The items shown, in order: a closed branch's children are not drawn, so every item drawn is shown. */
  private visible(): TreeRow[] {
    return this.items().map((item) => ({
      id: item.getAttribute('data-key') ?? '',
      label: item.querySelector('.fwa-tree-label')?.textContent ?? '',
      parent: item.getAttribute('data-parent') ?? undefined,
      expandable: item.hasAttribute('aria-expanded'),
      expanded: item.getAttribute('aria-expanded') === 'true',
    }));
  }

  private items(): HTMLElement[] {
    return [...this.element.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  }

  private find(id: string): HTMLElement | undefined {
    return this.items().find((item) => item.getAttribute('data-key') === id);
  }

  private makeActive(id: string): void {
    this.active = id;
    for (const item of this.items()) {
      const on = item.getAttribute('data-key') === id;
      item.tabIndex = on ? 0 : -1;
      const action = item.querySelector(':scope > .fwa-tree-row > .fwa-tree-action');
      if (action instanceof HTMLElement) action.tabIndex = on ? 0 : -1;
    }
  }

  private firstSelected(nodes: readonly TreeNode[]): string | undefined {
    for (const node of nodes) {
      if (node.selected === true) return node.id;
      if (node.expanded === true && node.children !== undefined) {
        const inner = this.firstSelected(node.children);
        if (inner !== undefined) return inner;
      }
    }
    return undefined;
  }

  /** The data last given, for a caller that keeps none of its own. */
  data(): readonly TreeNode[] {
    return this.nodes;
  }
}
