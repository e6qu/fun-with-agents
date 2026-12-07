// What opens from a control and stays beside it: the menu button (WAI-ARIA
// APG menu button), the non-modal popover, and the hover card, which is a
// tooltip with facts in it.

import { el, uid } from '../dom/dom.ts';
import type { Child } from '../dom/dom.ts';
import { statusBadge } from './button.ts';
import type { Tone } from './button.ts';

/** Places `box` below `anchor`, or above it when there is no room below, inside the window. */
function placeBeside(box: HTMLElement, anchor: DOMRect): void {
  const GAP = 6;
  const size = box.getBoundingClientRect();
  const below = anchor.bottom + GAP;
  const top = below + size.height <= window.innerHeight - GAP || anchor.top - GAP - size.height < GAP ? below : anchor.top - GAP - size.height;
  const wanted = anchor.left;
  const left = Math.max(GAP, Math.min(wanted, window.innerWidth - GAP - size.width));
  box.style.left = `${Math.round(left)}px`;
  box.style.top = `${Math.round(Math.max(GAP, top))}px`;
}

// --- the menu button ---------------------------------------------------------------------------------------

export interface MenuItem {
  readonly id: string;
  readonly label: string;
  /** Shown at the right of the item: "Alt 1". */
  readonly keys?: string;
}

export interface MenuButtonOptions {
  /** What the button shows. */
  readonly content: readonly Child[];
  /** The button's accessible name; it can change with `setName`. */
  readonly name: string;
  readonly items: readonly MenuItem[];
  /** For a choice of one (`menuitemradio`): the item checked. */
  readonly checked?: string;
  readonly onChoose: (id: string) => void;
  /** Opens above the button, as in a composer at the bottom of the page. */
  readonly up?: boolean;
  readonly className?: string;
}

/**
 * A button that opens a menu (APG menu button). Enter, Space and Down open it
 * on the first item, Up on the last; in the menu the arrows, Home and End
 * move, Enter chooses, and Escape or Tab close it, Escape giving the focus
 * back to the button.
 */
export class MenuButton {
  readonly element: HTMLElement;
  readonly button: HTMLButtonElement;
  private readonly menu: HTMLElement;
  private readonly options: MenuButtonOptions;
  private checked: string | undefined;

  constructor(options: MenuButtonOptions) {
    this.options = options;
    this.checked = options.checked;
    const menuId = uid('fwa-menu');
    this.button = el('button', { type: 'button', class: `fwa-menu-button ${options.className ?? ''}`.trim(), 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': menuId, 'aria-label': options.name }, ...options.content);
    this.menu = el('div', { id: menuId, role: 'menu', class: `fwa-menu${options.up === true ? ' fwa-menu--up' : ''}`, 'aria-label': options.name, tabindex: '-1' });
    this.menu.hidden = true;
    this.element = el('span', { class: 'fwa-menu-anchor' }, this.button, this.menu);
    this.render();
    this.button.addEventListener('click', () => (this.isOpen() ? this.close(false) : this.open(0)));
    this.button.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        this.open(event.key === 'ArrowDown' ? 0 : -1);
      }
    });
    this.menu.addEventListener('keydown', (event) => this.key(event));
    this.menu.addEventListener('focusout', (event) => {
      if (!(event.relatedTarget instanceof Node && this.element.contains(event.relatedTarget))) this.close(false);
    });
  }

  /** Changes the button's name, such as "Delivery: Now". */
  setName(name: string): void {
    this.button.setAttribute('aria-label', name);
  }

  /** Checks one item of a choice of one. */
  setChecked(id: string): void {
    this.checked = id;
    this.render();
  }

  isOpen(): boolean {
    return !this.menu.hidden;
  }

  open(at: number): void {
    this.menu.hidden = false;
    this.button.setAttribute('aria-expanded', 'true');
    const items = this.items();
    const index = at < 0 ? items.length - 1 : at;
    const checked = items.findIndex((item) => item.getAttribute('aria-checked') === 'true');
    items[at === 0 && checked >= 0 ? checked : index]?.focus();
  }

  close(returnFocus: boolean): void {
    if (this.menu.hidden) return;
    this.menu.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    if (returnFocus) this.button.focus();
  }

  private render(): void {
    const radio = this.checked !== undefined;
    this.menu.replaceChildren(
      ...this.options.items.map((item) => {
        const made = el('button', { type: 'button', role: radio ? 'menuitemradio' : 'menuitem', class: 'fwa-menu-item', tabindex: '-1', 'data-id': item.id }, el('span', { class: 'fwa-menu-label' }, item.label));
        if (radio) made.setAttribute('aria-checked', String(item.id === this.checked));
        if (item.keys !== undefined) made.append(el('kbd', { 'aria-hidden': 'true' }, item.keys));
        made.addEventListener('click', () => this.choose(item.id));
        return made;
      }),
    );
  }

  private choose(id: string): void {
    // Close first: re-rendering removes the focused item, and its focusout
    // would close the menu without giving the focus back.
    this.close(true);
    if (this.checked !== undefined) this.setChecked(id);
    this.options.onChoose(id);
  }

  private items(): HTMLElement[] {
    return [...this.menu.querySelectorAll<HTMLElement>('.fwa-menu-item')];
  }

  private key(event: KeyboardEvent): void {
    const items = this.items();
    const current = items.findIndex((item) => item === document.activeElement);
    const go = (index: number): void => {
      event.preventDefault();
      items[(index + items.length) % items.length]?.focus();
    };
    switch (event.key) {
      case 'ArrowDown':
        return go(current + 1);
      case 'ArrowUp':
        return go(current - 1);
      case 'Home':
        return go(0);
      case 'End':
        return go(items.length - 1);
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        return this.close(true);
      case 'Tab':
        return this.close(false);
      default:
        return;
    }
  }
}

// --- the popover -------------------------------------------------------------------------------------------

/**
 * A non-modal popover anchored to its trigger (`aria-expanded`,
 * `aria-controls`): a click on the trigger opens and closes it, the focus
 * moves into it, and Escape closes it and gives the focus back to the
 * trigger. A click elsewhere closes it too.
 */
export class Popover {
  readonly element: HTMLElement;
  private readonly trigger: HTMLElement;
  private readonly onOpen: () => void;

  constructor(trigger: HTMLElement, options: { readonly title: string; readonly body: readonly Child[]; readonly onOpen?: () => void; readonly className?: string }) {
    this.trigger = trigger;
    this.onOpen = options.onOpen ?? (() => {});
    const id = uid('fwa-popover');
    const titleId = `${id}-title`;
    this.element = el('div', { id, role: 'dialog', class: `fwa-popover ${options.className ?? ''}`.trim(), 'aria-labelledby': titleId, tabindex: '-1' }, el('h2', { id: titleId, class: 'fwa-popover-title' }, options.title), ...options.body);
    this.element.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', id);
    trigger.addEventListener('click', () => this.toggle());
    this.element.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
    });
    document.addEventListener('pointerdown', (event) => {
      if (this.element.hidden) return;
      const target = event.target;
      if (target instanceof Node && (this.element.contains(target) || this.trigger.contains(target))) return;
      this.close(false);
    });
    window.addEventListener('resize', () => {
      if (!this.element.hidden) this.place();
    });
  }

  isOpen(): boolean {
    return !this.element.hidden;
  }

  toggle(): void {
    if (this.isOpen()) this.close(true);
    else this.open();
  }

  open(): void {
    this.onOpen();
    this.element.hidden = false;
    this.trigger.setAttribute('aria-expanded', 'true');
    this.place();
    this.element.focus();
  }

  close(returnFocus: boolean): void {
    if (this.element.hidden) return;
    this.element.hidden = true;
    this.trigger.setAttribute('aria-expanded', 'false');
    if (returnFocus) this.trigger.focus();
  }

  private place(): void {
    const anchor = this.trigger.getBoundingClientRect();
    const GAP = 6;
    const size = this.element.getBoundingClientRect();
    // Above the trigger when it sits low, as a status-bar item does; else below it.
    const above = anchor.top > window.innerHeight / 2;
    const top = above ? anchor.top - GAP - size.height : anchor.bottom + GAP;
    const left = Math.max(GAP, Math.min(anchor.right - size.width, window.innerWidth - GAP - size.width));
    this.element.style.left = `${Math.round(left)}px`;
    this.element.style.top = `${Math.round(Math.max(GAP, top))}px`;
  }
}

// --- the hover card ----------------------------------------------------------------------------------------

export interface CardFacts {
  readonly title: string;
  readonly badge?: { readonly text: string; readonly tone: Tone };
  readonly facts: readonly (readonly [string, string])[];
}

/** How long the pointer rests on a trigger before its card shows. */
const CARD_MS = 500;

/**
 * One card for many triggers: like a tooltip, but holding a short list of
 * facts. It shows after the pointer rests on a trigger, or at once when the
 * trigger gets the focus, and describes that trigger (`aria-describedby`)
 * while it shows. It holds no controls, so it never takes the focus; Escape
 * hides it.
 */
export class HoverCard {
  readonly element: HTMLElement;
  private shownFor: HTMLElement | undefined;
  /** The trigger the card shows beside, while it shows. */
  private shownBeside: HTMLElement | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.element = el('div', { id: uid('fwa-card'), class: 'fwa-hovercard', role: 'tooltip' });
    this.element.hidden = true;
  }

  // Listened for only while the card shows, so a card that is never shown again leaves nothing on the document.
  private readonly onKey = (event: KeyboardEvent): void => {
    // A trigger taken out of the page sends neither pointerleave nor blur: the card goes at the next key.
    if (this.shownBeside?.isConnected !== true) {
      this.hide();
      return;
    }
    if (event.key !== 'Escape' || this.shownFor === undefined) return;
    const own = this.shownFor === document.activeElement;
    this.hide();
    if (own) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  private readonly onMove = (): void => {
    if (this.shownBeside?.isConnected !== true) this.hide();
    else placeBeside(this.element, this.shownBeside.getBoundingClientRect());
  };

  /**
   * Gives `trigger` the card; `facts` is read each time it shows, so it is
   * always fresh. `focusable` is what takes the focus and is described, when
   * it is not the trigger itself: a tree item whose row is the trigger.
   */
  attach(trigger: HTMLElement, facts: () => CardFacts | undefined, focusable: HTMLElement = trigger): void {
    trigger.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return;
      this.later(() => this.show(focusable, trigger, facts()));
    });
    trigger.addEventListener('pointerleave', () => {
      if (this.timer !== undefined) clearTimeout(this.timer);
      if (this.shownFor === focusable && document.activeElement !== focusable) this.hide();
    });
    focusable.addEventListener('focus', () => {
      if (focusable.matches(':focus-visible')) this.show(focusable, trigger, facts());
    });
    focusable.addEventListener('blur', () => {
      if (this.shownFor === focusable) this.hide();
    });
  }

  hide(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.shownFor?.removeAttribute('aria-describedby');
    this.shownFor = undefined;
    this.shownBeside = undefined;
    this.element.hidden = true;
    document.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('scroll', this.onMove, true);
    window.removeEventListener('resize', this.onMove);
  }

  private later(run: () => void): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(run, CARD_MS);
  }

  private show(focusable: HTMLElement, trigger: HTMLElement, facts: CardFacts | undefined): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (!trigger.isConnected) {
      this.hide();
      return;
    }
    if (facts === undefined) return;
    if (this.shownFor !== undefined && this.shownFor !== focusable) this.shownFor.removeAttribute('aria-describedby');
    const list = el('dl', { class: 'fwa-hovercard-facts' });
    for (const [term, value] of facts.facts) list.append(el('div', {}, el('dt', {}, term), el('dd', {}, value)));
    const title = el('p', { class: 'fwa-hovercard-title' }, el('span', { class: 'fwa-hovercard-name' }, facts.title));
    if (facts.badge !== undefined) title.append(statusBadge(facts.badge.text, facts.badge.tone));
    this.element.replaceChildren(title, list);
    this.element.hidden = false;
    this.shownFor = focusable;
    this.shownBeside = trigger;
    focusable.setAttribute('aria-describedby', this.element.id);
    // Adding a listener already added does nothing, so a card moving from one trigger to the next keeps one of each.
    document.addEventListener('keydown', this.onKey, true);
    window.addEventListener('scroll', this.onMove, true);
    window.addEventListener('resize', this.onMove);
    placeBeside(this.element, trigger.getBoundingClientRect());
  }
}
