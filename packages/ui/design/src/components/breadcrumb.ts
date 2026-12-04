// The breadcrumb (WAI-ARIA APG breadcrumb pattern): a navigation landmark
// holding an ordered list of links from the root to the page shown, the last
// marked `aria-current="page"`. Each link is a real link, so it can be opened
// in a new tab; a plain click is handed to the page, which moves without a
// reload. The separators are drawn and not read.

import { el } from '../dom/dom.ts';

export interface Crumb {
  readonly id: string;
  readonly label: string;
  /** Where the link leads, for a new tab and for the address. */
  readonly href: string;
}

export class Breadcrumb {
  readonly element: HTMLElement;
  private readonly list: HTMLOListElement;
  private readonly onOpen: (id: string) => void;

  private readonly buttons: boolean;
  private readonly decorate: (crumb: HTMLElement, id: string) => void;

  /**
   * `buttons`: each crumb is a button and not a link, for a trail whose places
   * have no address of their own; `decorate` adds to each, such as a hover card.
   */
  constructor(options: { readonly label?: string; readonly onOpen: (id: string) => void; readonly buttons?: boolean; readonly decorate?: (crumb: HTMLElement, id: string) => void }) {
    this.onOpen = options.onOpen;
    this.buttons = options.buttons === true;
    this.decorate = options.decorate ?? (() => {});
    this.list = el('ol', { class: 'fwa-breadcrumb-list' });
    this.element = el('nav', { class: 'fwa-breadcrumb', 'aria-label': options.label ?? 'Breadcrumb' }, this.list);
  }

  update(crumbs: readonly Crumb[]): void {
    const items = crumbs.map((crumb, index) => {
      const last = index === crumbs.length - 1;
      const link: HTMLElement = this.buttons ? el('button', { type: 'button', class: 'fwa-breadcrumb-link fwa-breadcrumb-button', 'data-key': `crumb:${crumb.id}` }, crumb.label) : el('a', { href: crumb.href, class: 'fwa-breadcrumb-link', 'data-key': `crumb:${crumb.id}` }, crumb.label);
      if (last) link.setAttribute('aria-current', 'page');
      this.decorate(link, crumb.id);
      link.addEventListener('click', (event: MouseEvent) => {
        // A click meant for a new tab or window is the browser's.
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        this.onOpen(crumb.id);
      });
      const item = el('li', { class: 'fwa-breadcrumb-item' });
      if (index > 0) item.append(el('span', { class: 'fwa-breadcrumb-separator', 'aria-hidden': 'true' }, '/'));
      item.append(link);
      return item;
    });
    this.list.replaceChildren(...items);
    this.element.hidden = crumbs.length === 0;
  }
}
