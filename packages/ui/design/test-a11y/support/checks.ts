// Checks the a11y tests share (DESIGN 32.2) for what axe does not test, run
// inside a Playwright page: the size of targets (WCAG 2.5.8), the contrast of
// the focus ring (1.4.11), controls hidden from assistive technology that the
// keyboard still reaches (4.1.2), and text that a page clips or pushes
// sideways when its spacing is widened (1.4.12) or its text is enlarged
// (1.4.4). Like `axe.ts`, it is test code, compiled without the DOM's types,
// so the functions that run in the page type what they read themselves.

import type { Page } from 'playwright';

/** An element, as the functions run in the page see it. */
interface InPageElement {
  readonly id: string;
  readonly tagName: string;
  readonly className: unknown;
  readonly textContent: string | null;
  readonly parentElement: InPageElement | null;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { readonly width: number; readonly height: number; readonly x: number; readonly y: number };
  closest(selector: string): InPageElement | null;
  matches(selector: string): boolean;
  contains(other: InPageElement): boolean;
  querySelector(selector: string): InPageElement | null;
  querySelectorAll(selector: string): Iterable<InPageElement>;
}

interface InPageStyle {
  readonly outlineStyle: string;
  readonly outlineWidth: string;
  readonly outlineColor: string;
  readonly outlineOffset: string;
  readonly backgroundColor: string;
  readonly stroke: string;
  readonly overflowX: string;
  readonly overflowY: string;
  readonly textOverflow: string;
  readonly display: string;
  readonly visibility: string;
  readonly position: string;
  readonly clipPath: string;
}

interface InPage {
  readonly document: {
    readonly activeElement: InPageElement | null;
    readonly body: InPageElement;
    readonly documentElement: InPageElement;
    adoptedStyleSheets: unknown[];
    querySelectorAll(selector: string): Iterable<InPageElement>;
  };
  readonly innerWidth: number;
  getComputedStyle(element: InPageElement): InPageStyle;
  readonly CSSStyleSheet: new () => { replaceSync(text: string): void };
}

/** The least size of a target, in CSS pixels (WCAG 2.5.8). */
export const TARGET_MIN = 24;
/** The size of a target on a touch screen (WCAG 2.5.5, the design system's `--target-touch`). */
export const TARGET_TOUCH = 44;

/**
 * The controls in `scope` smaller than `least` CSS pixels each way that no
 * exception of WCAG 2.5.8 covers, each said as `tag#id "text" WxH`. Controls
 * not drawn are left out, and so are those the exceptions cover: a link, or a
 * button drawn as one, inside a sentence (inline), or a link in a list item
 * of prose (`.fwa-prose`); and a target whose circle of `least` pixels,
 * centred on it, touches no other target and no other small target's circle
 * (spacing).
 */
export async function smallTargets(page: Page, scope: string, least: number): Promise<readonly string[]> {
  return page.evaluate(
    ({ selector, size }) => {
      const window = globalThis as unknown as InPage;
      type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
      const all = [...window.document.querySelectorAll(':is(button, select, input:not([type="hidden"]), textarea, summary, a[href], [role="tab"], .fwa-tree-row)')]
        .filter((control) => !control.matches('.fwa-skip-link, .fwa-visually-hidden, .visually-hidden'))
        .map((control) => ({ control, box: control.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && box.height > 0);
      const isSmall = (box: Box): boolean => box.width < size - 0.5 || box.height < size - 0.5;
      const centre = (box: Box): readonly [number, number] => [box.x + box.width / 2, box.y + box.height / 2];
      const found: string[] = [];
      for (const { control, box } of all) {
        if (!isSmall(box) || !control.matches(`${selector}, ${selector} *`)) continue;
        if (control.matches('a, .fwa-button--link') && control.closest('p') !== null) continue;
        if (control.matches('.fwa-prose li a')) continue;
        const [x, y] = centre(box);
        const crowded = all.some((other) => {
          // A control and a control inside it (an icon button and its tooltip's parts) are one target.
          if (other.control === control || other.control.contains(control) || control.contains(other.control)) return false;
          const nearestX = Math.max(other.box.x, Math.min(x, other.box.x + other.box.width));
          const nearestY = Math.max(other.box.y, Math.min(y, other.box.y + other.box.height));
          if (Math.hypot(x - nearestX, y - nearestY) < size / 2) return true;
          const [otherX, otherY] = centre(other.box);
          return isSmall(other.box) && Math.hypot(x - otherX, y - otherY) < size;
        });
        if (!crowded) continue;
        const name = (control.getAttribute('aria-label') ?? control.textContent ?? '').trim().slice(0, 40);
        found.push(`${control.tagName.toLowerCase()}${control.id === '' ? '' : `#${control.id}`} "${name}" ${box.width.toFixed(1)}x${box.height.toFixed(1)}`);
      }
      return found;
    },
    { selector: scope, size: least },
  );
}

/**
 * The contrast between the focus ring of the element that has the focus and
 * the colours beside it: the first background behind the element that is not
 * transparent, and, for a ring drawn inside the element, the element's own
 * background; the lower of the two. The ring is the element's outline, or
 * that of the part that draws it (a tree's row, or the box around a field
 * with no frame of its own), or the stroke of a graph node's ring.
 * `undefined` means there is no focus, or the body has it.
 */
export async function focusRingContrast(page: Page): Promise<{ readonly ratio: number; readonly ring: string; readonly behind: string; readonly at: string } | undefined> {
  return page.evaluate(() => {
    const window = globalThis as unknown as InPage;
    const active = window.document.activeElement;
    if (active === null || active === window.document.body) return undefined;
    const parse = (colour: string): readonly [number, number, number, number] | undefined => {
      const rgb = /^rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[,/ ]+([\d.]+%?))?\)$/.exec(colour.trim());
      if (rgb !== null) {
        const alpha = rgb[4] === undefined ? 1 : rgb[4].endsWith('%') ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4]);
        return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), alpha];
      }
      const srgb = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(colour.trim());
      if (srgb !== null) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
      return undefined;
    };
    const luminance = ([r, g, b]: readonly [number, number, number, number]): number => {
      const linear = (value: number): number => {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    };
    let ringOwner: InPageElement = active;
    let ring = '';
    let inside = false;
    const style = window.getComputedStyle(active);
    if (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) {
      ring = style.outlineColor;
      inside = parseFloat(style.outlineOffset) < 0;
    }
    const row = active.querySelector(':scope > .fwa-tree-row');
    if (ring === '' && row !== null) {
      const rowStyle = window.getComputedStyle(row);
      if (rowStyle.outlineStyle !== 'none') {
        ring = rowStyle.outlineColor;
        ringOwner = row;
        inside = parseFloat(rowStyle.outlineOffset) < 0;
      }
    }
    const drawn = active.querySelector(':scope > .fwa-graph-focus');
    if (ring === '' && drawn !== null) ring = window.getComputedStyle(drawn).stroke;
    // A field drawn without a frame of its own, such as a text box inside a composer: the box around it draws the ring.
    for (let element = active.parentElement, depth = 0; ring === '' && element !== null && depth < 3; element = element.parentElement, depth += 1) {
      const around = window.getComputedStyle(element);
      if (around.outlineStyle !== 'none' && parseFloat(around.outlineWidth) > 0) {
        ring = around.outlineColor;
        ringOwner = element;
        inside = parseFloat(around.outlineOffset) < 0;
      }
    }
    const at = `${active.tagName.toLowerCase()}${active.id === '' ? '' : `#${active.id}`} "${(active.getAttribute('aria-label') ?? active.textContent ?? '').trim().slice(0, 30)}"`;
    if (ring === '') return { ratio: 0, ring: 'none', behind: '', at };
    let behind = 'rgb(255, 255, 255)';
    for (let element = ringOwner.parentElement; element !== null; element = element.parentElement) {
      const background = window.getComputedStyle(element).backgroundColor;
      const parsed = parse(background);
      if (parsed !== undefined && parsed[3] > 0.5) {
        behind = background;
        break;
      }
    }
    const own = window.getComputedStyle(ringOwner).backgroundColor;
    const ownParsed = parse(own);
    const backgrounds = inside && ownParsed !== undefined && ownParsed[3] > 0.5 ? [behind, own] : [behind];
    const front = parse(ring);
    if (front === undefined) return { ratio: 0, ring, behind, at };
    let ratio = Number.POSITIVE_INFINITY;
    for (const background of backgrounds) {
      const back = parse(background);
      if (back === undefined) return { ratio: 0, ring, behind: background, at };
      const [light, dark] = [luminance(front), luminance(back)].sort((a, b) => b - a) as [number, number];
      ratio = Math.min(ratio, (light + 0.05) / (dark + 0.05));
    }
    return { ratio, ring, behind: backgrounds.join(' and '), at };
  });
}

/** The elements hidden from assistive technology (`aria-hidden="true"`) that hold, or are, a control the keyboard reaches. */
export async function hiddenFocusables(page: Page): Promise<readonly string[]> {
  return page.evaluate(() => {
    const window = globalThis as unknown as InPage;
    const focusable = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
    const found: string[] = [];
    for (const hidden of window.document.querySelectorAll('[aria-hidden="true"]')) {
      const inside = hidden.matches(focusable) ? hidden : hidden.querySelector(focusable);
      if (inside !== null) found.push(`${hidden.tagName.toLowerCase()}${hidden.id === '' ? '' : `#${hidden.id}`} holds ${inside.tagName.toLowerCase()}${inside.id === '' ? '' : `#${inside.id}`}`);
    }
    return found;
  });
}

/** The text spacing WCAG 1.4.12 asks a page to bear: line height 1.5, paragraph spacing 2, letter spacing 0.12 and word spacing 0.16, in ems. */
export const TEXT_SPACING = '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }';

/** Text at twice its size (WCAG 1.4.4): every size in the design system is in `rem`. */
export const TEXT_200 = 'html { font-size: 200% !important; }';

/**
 * Adds a style sheet to the page through the CSSOM, which the pages' content
 * security policy allows, as a reader's own style sheet or bookmarklet does.
 * Returns a function that takes it away again.
 */
export async function addStyle(page: Page, css: string): Promise<() => Promise<void>> {
  await page.evaluate((text) => {
    const window = globalThis as unknown as InPage;
    const sheet = new window.CSSStyleSheet();
    sheet.replaceSync(text);
    window.document.adoptedStyleSheets = [...window.document.adoptedStyleSheets, sheet];
  }, css);
  return async () => {
    await page.evaluate(() => {
      const window = globalThis as unknown as InPage;
      window.document.adoptedStyleSheets = window.document.adoptedStyleSheets.slice(0, -1);
    });
  };
}

/**
 * What the page loses to its width or its own boxes: a page wider than the
 * window (WCAG 1.4.10), and text cut off by a box that hides what overflows
 * it (1.4.4, 1.4.12). Boxes that scroll are not losses: their content can be
 * scrolled to. Visually hidden text is left out.
 */
export async function lostText(page: Page, scope: string): Promise<readonly string[]> {
  return page.evaluate((selector) => {
    const window = globalThis as unknown as InPage;
    const found: string[] = [];
    const root = window.document.documentElement;
    if (root.scrollWidth > window.innerWidth + 1) found.push(`the page is ${root.scrollWidth}px wide in a window of ${window.innerWidth}px`);
    for (const element of window.document.querySelectorAll(`${selector}, ${selector} *`)) {
      const style = window.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (element.matches('.fwa-visually-hidden, .visually-hidden, .fwa-skip-link, svg, svg *')) continue;
      // Hidden the same way by a rule of the page's own, such as a label kept for screen readers on a phone.
      if (style.position === 'absolute' && element.clientWidth <= 1 && element.clientHeight <= 1 && style.clipPath === 'inset(50%)') continue;
      if (element.closest('[hidden]') !== null) continue;
      const clipsX = style.overflowX === 'hidden' || style.overflowX === 'clip';
      const clipsY = style.overflowY === 'hidden' || style.overflowY === 'clip';
      // One line ended in an ellipsis is not a loss when the element's title holds the whole of it.
      const titled = style.textOverflow === 'ellipsis' && (element.getAttribute('title') ?? '').trim() === (element.textContent ?? '').trim();
      const cut = (clipsX && !titled && element.scrollWidth > element.clientWidth + 1) || (clipsY && element.scrollHeight > element.clientHeight + 1);
      if (cut && (element.textContent ?? '').trim() !== '') {
        found.push(`${element.tagName.toLowerCase()}${element.id === '' ? '' : `#${element.id}`}.${String(element.className).split(' ').join('.')} cuts its text: ${element.scrollWidth}x${element.scrollHeight} in ${element.clientWidth}x${element.clientHeight}`);
      }
    }
    return found;
  }, scope);
}
