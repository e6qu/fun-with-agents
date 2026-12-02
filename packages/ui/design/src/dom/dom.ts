// Small helpers every component uses to make elements. Nothing here writes a
// `style` attribute: the pages' content security policy allows no style in
// markup, so a size or a position is set through the style object.

export type Attributes = { readonly [name: string]: string };
export type Child = Node | string;

const SVG_NS = 'http://www.w3.org/2000/svg';

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Attributes = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Attributes = {}, ...children: Child[]): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

let made = 0;

/** An id unique in the page, for `aria-controls`, `aria-labelledby` and labels. */
export function uid(prefix: string): string {
  made += 1;
  return `${prefix}-${made}`;
}

/** Text a screen reader reads and the page does not show. */
export function visuallyHidden(text: string): HTMLSpanElement {
  return el('span', { class: 'fwa-visually-hidden' }, text);
}

/** The element of `root` that has the focus, if any. */
export function focusedWithin(root: Element): Element | undefined {
  const active = document.activeElement;
  return active !== null && root.contains(active) ? active : undefined;
}

/**
 * Runs a render that replaces elements of `container`, and gives the focus
 * back to the element with the same `data-key` if the focus was on one
 * before. A render that rebuilds what has the focus would otherwise drop it
 * to the page's body (WCAG 2.4.3).
 */
export function keepFocus(container: Element, render: () => void): void {
  const before = focusedWithin(container);
  const key = before?.closest('[data-key]')?.getAttribute('data-key') ?? undefined;
  render();
  if (key === undefined) return;
  if (before !== undefined && before.isConnected && document.activeElement === before) return;
  for (const candidate of container.querySelectorAll('[data-key]')) {
    if (candidate.getAttribute('data-key') === key && (candidate instanceof HTMLElement || candidate instanceof SVGElement)) {
      candidate.focus();
      return;
    }
  }
}

/**
 * Makes an element that may scroll reachable by the keyboard, named, and only
 * while it does scroll: a region that scrolls must be focusable (WCAG 2.1.1),
 * and one that does not should not be a stop on the way through the page.
 */
export function scrollable(element: HTMLElement, label: string): HTMLElement {
  element.classList.add('fwa-scrollable');
  const check = (): void => {
    const scrolls = element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1;
    if (scrolls) {
      element.tabIndex = 0;
      if (!element.hasAttribute('role')) element.setAttribute('role', 'region');
      if (!element.hasAttribute('aria-label') && !element.hasAttribute('aria-labelledby')) element.setAttribute('aria-label', label);
    } else if (element.getAttribute('tabindex') === '0') {
      element.removeAttribute('tabindex');
    }
  };
  // Its size changes with the window, and what it can scroll with what it holds.
  new ResizeObserver(check).observe(element);
  new MutationObserver(check).observe(element, { childList: true, subtree: true, characterData: true });
  check();
  return element;
}
