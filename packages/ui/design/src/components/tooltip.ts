// The tooltip (WAI-ARIA APG tooltip pattern, WCAG 1.4.13): a short text that
// shows when the pointer is over its control or the control has the focus,
// stays while the pointer is over the tooltip itself, and goes with Escape
// without moving the focus. A `title` attribute does none of that: it never
// shows on focus, and touch never shows it.
//
// The tooltip is a child of its control, so that moving the pointer from the
// control onto it does not leave the control, and it is shown in the top layer
// (`popover`), so that no scrolling box or modal dialog hides it. It is placed
// beside the control, below it or else above it, never over it, so that it
// never hides the control that has the focus (WCAG 2.4.11).

import { el, uid } from '../dom/dom.ts';

/** How long a tooltip stays after the pointer leaves, so that the pointer can cross onto it. */
const LEAVE_MS = 300;
/** How long the pointer rests on a control before its tooltip shows. */
const ENTER_MS = 350;
/** How long a tooltip shown by a touch stays after the finger lifts. */
const TOUCH_MS = 1500;
/** The gap between the control and its tooltip, and the least distance from the window's edge. */
const GAP = 6;

export interface TooltipOptions {
  /** `name`: the tooltip's text is the control's accessible name (an icon button). `description`: it adds to the name. */
  readonly role: 'name' | 'description';
  /**
   * The control whose keyboard focus shows the tooltip, when the trigger is only a label beside it
   * (a group's name beside its tabs). The trigger is then not made a tab stop of its own.
   */
  readonly focus?: HTMLElement;
}

export interface Tooltip {
  readonly element: HTMLElement;
  /** Changes the text, and with it the control's name or description. */
  readonly setText: (text: string) => void;
}

const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';

/** A control, or an element given a tabindex (a roving -1 too: its widget moves the focus to it). */
function focusable(node: HTMLElement): boolean {
  return node.matches(FOCUSABLE);
}

/** Whether the keyboard's focus, shown, is on `node` or inside it. */
function keyboardIn(node: HTMLElement): boolean {
  return node.matches(':focus-visible') || node.querySelector(':focus-visible') !== null;
}

/** Gives `trigger` a tooltip saying `text`. */
export function tooltip(trigger: HTMLElement, text: string, options: TooltipOptions): Tooltip {
  const id = uid('fwa-tooltip');
  const element = el('span', { id, class: 'fwa-tooltip', role: 'tooltip', popover: 'manual' }, text);
  trigger.append(element);
  trigger.setAttribute(options.role === 'name' ? 'aria-labelledby' : 'aria-describedby', id);
  let leaving: ReturnType<typeof setTimeout> | undefined;
  let over = false;

  const place = (): void => {
    // A control taken out of the page closes its tooltip without `hide`: the listeners go at their next call.
    if (!shown()) {
      detach();
      return;
    }
    const anchor = trigger.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    const below = anchor.bottom + GAP;
    const top = below + box.height <= window.innerHeight - GAP || anchor.top - GAP - box.height < GAP ? below : anchor.top - GAP - box.height;
    const centred = anchor.left + anchor.width / 2 - box.width / 2;
    const left = Math.max(GAP, Math.min(centred, window.innerWidth - GAP - box.width));
    element.style.left = `${Math.round(left)}px`;
    element.style.top = `${Math.round(top)}px`;
  };
  const onKey = (event: KeyboardEvent): void => {
    if (!shown()) {
      detach();
      return;
    }
    if (event.key !== 'Escape') return;
    // Escape hides the tooltip, and the focus stays where it is. When the focus is on its control,
    // the key is the tooltip's alone; a tooltip shown by the pointer elsewhere lets the key go on
    // to what has the focus, so that one press also closes a panel or a list there.
    hide();
    if (trigger.contains(document.activeElement) || options.focus?.contains(document.activeElement) === true) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  function shown(): boolean {
    return element.matches(':popover-open');
  }
  function detach(): void {
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', place, true);
    window.removeEventListener('resize', place);
  }
  const show = (): void => {
    if (leaving !== undefined) clearTimeout(leaving);
    leaving = undefined;
    if (!trigger.isConnected) return;
    if (!shown()) {
      element.showPopover();
      document.addEventListener('keydown', onKey, true);
      window.addEventListener('scroll', place, true);
      window.addEventListener('resize', place);
    }
    place();
  };
  function hide(): void {
    if (leaving !== undefined) clearTimeout(leaving);
    leaving = undefined;
    detach();
    if (shown()) element.hidePopover();
  }
  const leaveLater = (ms: number): void => {
    if (leaving !== undefined) clearTimeout(leaving);
    leaving = setTimeout(() => {
      leaving = undefined;
      // The focus keeps it, as the pointer did.
      if (!keyboardIn(trigger) && (options.focus === undefined || !keyboardIn(options.focus))) hide();
    }, ms);
  };

  let entering: ReturnType<typeof setTimeout> | undefined;
  trigger.addEventListener('pointerenter', (event) => {
    over = true;
    if (shown() || event.pointerType === 'touch') {
      show();
      return;
    }
    // A pointer passing over a bar of icons shows nothing; one that rests shows the name.
    if (entering !== undefined) clearTimeout(entering);
    entering = setTimeout(() => {
      entering = undefined;
      if (over) show();
    }, ENTER_MS);
  });
  trigger.addEventListener('pointerleave', (event) => {
    over = false;
    if (entering !== undefined) clearTimeout(entering);
    entering = undefined;
    leaveLater(event.pointerType === 'touch' ? TOUCH_MS : LEAVE_MS);
  });
  // A trigger the keyboard cannot reach, such as a wrapper round some text, is made a tab stop, so that the
  // tooltip shows on focus as it does on hover (WCAG 1.4.13). A wrapper round a control shows it when the
  // control inside takes the focus. A label with a control of its own shows it when that control does.
  if (options.focus === undefined && !focusable(trigger) && trigger.querySelector(FOCUSABLE) === null) trigger.tabIndex = 0;
  for (const target of options.focus === undefined ? [trigger] : [trigger, options.focus]) {
    target.addEventListener('focusin', () => {
      if (keyboardIn(target)) show();
    });
    target.addEventListener('focusout', (event) => {
      if (event.relatedTarget instanceof Node && target.contains(event.relatedTarget)) return;
      if (!over) hide();
    });
  }
  // A click on the tooltip is not a click on its control.
  element.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  return {
    element,
    setText: (next) => {
      const keys = element.querySelector('kbd');
      element.textContent = next;
      if (keys !== null) element.append(keys);
      if (shown()) place();
    },
  };
}
