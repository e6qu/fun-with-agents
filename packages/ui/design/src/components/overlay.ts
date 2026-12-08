// What appears over or beside the page: the modal dialog, toasts, and the
// announcer that says what changed to a screen reader (WCAG 4.1.3).

import { el, uid } from '../dom/dom.ts';
import type { Child } from '../dom/dom.ts';
import { button, iconButton } from './button.ts';
import type { ButtonVariant } from './button.ts';

// --- the dialog --------------------------------------------------------------------------------------------

export interface DialogAction {
  readonly label: string;
  /** What the dialog's promise gives when this action closes it. */
  readonly value: string;
  readonly variant?: ButtonVariant;
}

export interface DialogOptions {
  readonly title: string;
  readonly body: readonly Child[];
  readonly actions: readonly DialogAction[];
  /** The action that has the focus when the dialog opens: the least destructive. By default the first. */
  readonly initial?: string;
  /** A field of the body to type in, such as a name: it takes the focus instead, with its text chosen. */
  readonly field?: HTMLInputElement;
  /**
   * The end of what opened the dialog, such as the page of a session another
   * replaces: once aborted, the dialog closes as Escape closes it, and an
   * answer it would have given goes nowhere.
   */
  readonly until: AbortSignal;
}

/**
 * A modal dialog (WAI-ARIA APG dialog pattern), made with the platform's
 * `<dialog>`: the rest of the page is inert while it is open, Tab stays in
 * it, Escape closes it. It gives the value of the action that closed it, or
 * `undefined` for Escape or the close button, and gives the focus back to
 * what had it before.
 */
export function openDialog(options: DialogOptions): Promise<string | undefined> {
  const opener = document.activeElement;
  const titleId = uid('fwa-dialog-title');
  const bodyId = uid('fwa-dialog-body');
  const dialog = el('dialog', { class: 'fwa-dialog', 'aria-labelledby': titleId, 'aria-describedby': bodyId });
  return new Promise((resolve) => {
    if (options.until.aborted) {
      resolve(undefined);
      return;
    }
    let result: string | undefined;
    const close = (value: string | undefined): void => {
      result = value;
      dialog.close();
    };
    const ended = (): void => close(undefined);
    options.until.addEventListener('abort', ended, { once: true });
    const actions = options.actions.map((action) => button(action.label, { variant: action.variant ?? 'secondary', onClick: () => close(action.value), attributes: { 'data-value': action.value } }));
    dialog.append(
      el('div', { class: 'fwa-dialog-head' }, el('h2', { id: titleId, class: 'fwa-dialog-title' }, options.title), iconButton('close', 'Close', { onClick: () => close(undefined) })),
      el('div', { id: bodyId, class: 'fwa-dialog-body' }, ...options.body),
      el('div', { class: 'fwa-dialog-actions' }, ...actions),
    );
    dialog.addEventListener('close', () => {
      // The browser gives the focus back as the dialog closes, and the close event comes a task later:
      // a key pressed between them has moved the focus on, and it is not pulled back.
      const lost = document.activeElement === null || document.activeElement === document.body || dialog.contains(document.activeElement);
      dialog.remove();
      options.until.removeEventListener('abort', ended);
      // What opened it has ended: the focus is not given back to what it left.
      if (lost && !options.until.aborted && (opener instanceof HTMLElement || opener instanceof SVGElement)) opener.focus();
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
    if (options.field !== undefined) {
      options.field.focus();
      options.field.select();
      return;
    }
    const first = actions.find((action) => action.getAttribute('data-value') === (options.initial ?? options.actions[0]?.value)) ?? actions[0];
    first?.focus();
  });
}

// --- the announcer -----------------------------------------------------------------------------------------

/**
 * Two live regions, polite and assertive, that say a short text once. The
 * text is set after the region is emptied, so that the same words said twice
 * are read twice.
 */
export class Announcer {
  readonly element: HTMLElement;
  private readonly polite: HTMLElement;
  private readonly assertive: HTMLElement;

  constructor() {
    this.polite = el('div', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    this.assertive = el('div', { role: 'alert', 'aria-live': 'assertive', 'aria-atomic': 'true' });
    this.element = el('div', { class: 'fwa-visually-hidden fwa-announcer' }, this.polite, this.assertive);
  }

  say(text: string, urgency: 'polite' | 'assertive' = 'polite'): void {
    const region = urgency === 'polite' ? this.polite : this.assertive;
    region.textContent = '';
    setTimeout(() => {
      region.textContent = text;
    }, 50);
  }
}

// --- toasts ------------------------------------------------------------------------------------------------

export interface ToastOptions {
  readonly text: string;
  readonly tone: 'info' | 'success' | 'warning' | 'danger';
  /** How long it stays, unless the pointer or the focus is on it. A failure stays until it is dismissed. */
  readonly durationMs?: number;
}

/**
 * Short messages at the edge of the page. They are said by the announcer (a
 * failure assertively), stay while the reader's pointer or focus is on them
 * (WCAG 2.2.1), and each has a button that dismisses it.
 */
export class Toaster {
  readonly element: HTMLElement;
  private readonly announcer = new Announcer();
  private readonly list: HTMLElement;

  constructor(label = 'Notifications') {
    this.list = el('ol', { class: 'fwa-toast-list' });
    this.element = el('section', { class: 'fwa-toaster', 'aria-label': label }, this.list, this.announcer.element);
  }

  show(options: ToastOptions): () => void {
    const toast = el('li', { class: `fwa-toast fwa-tone-${options.tone}` }, el('span', { class: 'fwa-toast-text' }, options.text));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const dismiss = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      const hadFocus = toast.contains(document.activeElement);
      toast.remove();
      if (hadFocus) this.element.focus();
    };
    toast.append(iconButton('close', 'Dismiss', { onClick: dismiss }));
    this.list.append(toast);
    this.announcer.say(options.text, options.tone === 'danger' ? 'assertive' : 'polite');
    const lasts = options.tone === 'danger' ? undefined : (options.durationMs ?? 6000);
    if (lasts !== undefined) {
      // The pointer and the focus each hold the toast: the time starts again only when neither is on it.
      let pointerOver = false;
      const hold = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      };
      const start = (): void => {
        hold();
        timer = setTimeout(dismiss, lasts);
      };
      toast.addEventListener('pointerenter', () => {
        pointerOver = true;
        hold();
      });
      toast.addEventListener('focusin', hold);
      toast.addEventListener('pointerleave', () => {
        pointerOver = false;
        if (!toast.contains(document.activeElement)) start();
      });
      toast.addEventListener('focusout', (event) => {
        if (!pointerOver && !(event.relatedTarget instanceof Node && toast.contains(event.relatedTarget))) start();
      });
      start();
    }
    if (!this.element.hasAttribute('tabindex')) this.element.tabIndex = -1;
    return dismiss;
  }
}
