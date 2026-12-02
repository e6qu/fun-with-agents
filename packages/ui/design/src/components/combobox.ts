// The combobox (WAI-ARIA APG combobox pattern, with a listbox popup and list
// autocomplete without automatic selection): a text field whose matches are
// offered in a list under it. The focus stays in the field; Down and Up move
// the active option, which `aria-activedescendant` names; Enter chooses it;
// Escape closes the list, or empties the field when the list is closed;
// Alt+Down opens the list and Alt+Up closes it. How many matches there are is
// said through a status message (WCAG 4.1.3).

import { el, uid, visuallyHidden } from '../dom/dom.ts';

export interface ComboOption {
  readonly id: string;
  readonly label: string;
  /** Said and shown after the label. */
  readonly detail?: string;
}

export interface ComboboxOptions {
  readonly label: string;
  /** Help under the field, read with it. */
  readonly description?: string;
  /** The options for the text typed, the best first. */
  readonly search: (text: string) => readonly ComboOption[];
  readonly onChoose: (id: string) => void;
}

export class Combobox {
  readonly element: HTMLElement;
  readonly input: HTMLInputElement;
  private readonly listbox: HTMLUListElement;
  private readonly status: HTMLElement;
  private readonly options: ComboboxOptions;
  private shown: readonly ComboOption[] = [];
  private active = -1;
  private readonly id = uid('fwa-combobox');

  constructor(options: ComboboxOptions) {
    this.options = options;
    const listId = `${this.id}-list`;
    const attributes: { [name: string]: string } = {
      id: this.id,
      class: 'fwa-input fwa-combobox-input',
      type: 'text',
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': 'false',
      'aria-controls': listId,
      autocomplete: 'off',
      spellcheck: 'false',
    };
    if (options.description !== undefined) attributes['aria-describedby'] = `${this.id}-help`;
    this.input = el('input', attributes);
    this.listbox = el('ul', { id: listId, role: 'listbox', class: 'fwa-combobox-list', 'aria-label': options.label });
    this.listbox.hidden = true;
    this.status = el('p', { role: 'status', class: 'fwa-visually-hidden' });
    this.element = el('div', { class: 'fwa-combobox' }, el('label', { for: this.id, class: 'fwa-field-label' }, options.label), el('div', { class: 'fwa-combobox-popup-anchor' }, this.input, this.listbox), this.status);
    if (options.description !== undefined) this.element.append(el('p', { id: `${this.id}-help`, class: 'fwa-field-help' }, options.description));

    this.input.addEventListener('input', () => this.refresh(true));
    this.input.addEventListener('keydown', (event) => this.key(event));
    this.input.addEventListener('click', () => {
      if (this.listbox.hidden) this.refresh(true);
    });
    // A press on an option chooses it without taking the focus from the field.
    this.listbox.addEventListener('pointerdown', (event) => event.preventDefault());
    this.listbox.addEventListener('click', (event) => {
      const option = event.target instanceof Element ? event.target.closest('[role="option"]') : null;
      const index = option === null ? -1 : [...this.listbox.children].indexOf(option);
      if (index >= 0) this.choose(index);
    });
    this.element.addEventListener('focusout', (event) => {
      if (!(event.relatedTarget instanceof Node && this.element.contains(event.relatedTarget))) this.close();
    });
  }

  /** Whether the list is open. */
  get expanded(): boolean {
    return !this.listbox.hidden;
  }

  private refresh(open: boolean): void {
    this.shown = this.options.search(this.input.value);
    this.active = -1;
    this.draw();
    if (open) this.open();
    const count = this.shown.length;
    this.status.textContent = count === 0 ? 'No matches.' : `${count} match${count === 1 ? '' : 'es'}. Down moves to them.`;
  }

  private draw(): void {
    const items = this.shown.map((option, index) => {
      const item = el('li', { id: `${this.id}-option-${index}`, role: 'option', class: 'fwa-combobox-option', 'aria-selected': String(index === this.active) }, el('span', { class: 'fwa-combobox-label' }, option.label));
      if (option.detail !== undefined && option.detail !== '') item.append(visuallyHidden(', '), el('span', { class: 'fwa-combobox-detail' }, option.detail));
      return item;
    });
    this.listbox.replaceChildren(...items);
    const active = this.listbox.children[this.active];
    if (active instanceof HTMLElement) {
      this.input.setAttribute('aria-activedescendant', active.id);
      active.scrollIntoView({ block: 'nearest' });
    } else {
      this.input.removeAttribute('aria-activedescendant');
    }
  }

  private open(): void {
    // An empty list is not shown: the status says there is nothing.
    const has = this.shown.length > 0;
    this.listbox.hidden = !has;
    this.input.setAttribute('aria-expanded', String(has));
  }

  close(): void {
    this.listbox.hidden = true;
    this.active = -1;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  }

  private move(to: number): void {
    if (this.shown.length === 0) return;
    this.active = (to + this.shown.length) % this.shown.length;
    this.draw();
  }

  private choose(index: number): void {
    const option = this.shown[index];
    if (option === undefined) return;
    this.close();
    this.input.value = '';
    this.options.onChoose(option.id);
  }

  private key(event: KeyboardEvent): void {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (!this.expanded) {
          this.refresh(true);
          if (!event.altKey) this.move(0);
        } else if (!event.altKey) {
          this.move(this.active + 1);
        }
        return;
      case 'ArrowUp':
        event.preventDefault();
        if (event.altKey) {
          this.close();
        } else if (!this.expanded) {
          this.refresh(true);
          this.move(this.shown.length - 1);
        } else {
          this.move(this.active - 1);
        }
        return;
      case 'Enter':
        if (this.expanded && this.active >= 0) {
          event.preventDefault();
          this.choose(this.active);
        }
        return;
      case 'Escape':
        if (this.expanded) {
          event.preventDefault();
          this.close();
        } else if (this.input.value !== '') {
          event.preventDefault();
          this.input.value = '';
        }
        return;
      case 'Tab':
        this.close();
        return;
    }
  }
}
