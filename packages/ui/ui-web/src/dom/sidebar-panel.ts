// The list of agents on a phone (DESIGN 32.1): where a sidebar does not fit
// beside the views, the list is a panel at the left that the button in the
// bar opens over them (a disclosure: the button says whether it is open).
// Escape, or moving the focus or a press out of the panel, closes it, so that
// it never covers the control that has the focus. Choosing an agent moves the
// focus to its title, out of the panel, and so closes it too.

import { makeIconButton } from '@fwa/design';

/** The width under which the list is a panel; the same as in style.css. */
const PHONE = '(max-width: 40rem)';

export function wireSidebarPanel(): void {
  const app = document.getElementById('app');
  const bar = document.getElementById('appbar');
  const toggle = document.getElementById('sidebar-toggle');
  const panel = document.getElementById('sidebar');
  if (app === null || bar === null || !(toggle instanceof HTMLButtonElement) || panel === null) throw new Error('the page has no #app, #appbar, #sidebar-toggle or #sidebar');
  makeIconButton(toggle, 'panel', 'Agents');
  const phone = matchMedia(PHONE);

  const isOpen = (): boolean => app.classList.contains('panel-open');
  // The panel starts under the bar, wherever a page above the app (the demo's) has scrolled it.
  const place = (): void => app.style.setProperty('--panel-top', `${Math.max(0, Math.round(bar.getBoundingClientRect().bottom))}px`);
  const setOpen = (open: boolean, focusToggle: boolean): void => {
    if (open) {
      place();
      window.addEventListener('scroll', place, { passive: true });
    } else {
      window.removeEventListener('scroll', place);
    }
    app.classList.toggle('panel-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    if (focusToggle) toggle.focus();
  };

  toggle.addEventListener('click', () => setOpen(!isOpen(), false));
  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !isOpen() || !phone.matches || event.defaultPrevented) return;
    event.preventDefault();
    setOpen(false, true);
  });
  panel.addEventListener('focusout', (event) => {
    if (!isOpen() || !phone.matches) return;
    const to = event.relatedTarget;
    if (to instanceof Node && (panel.contains(to) || toggle.contains(to))) return;
    // Focus that leaves the page (another window) keeps the panel as it was.
    if (to === null) return;
    setOpen(false, false);
  });
  document.addEventListener('pointerdown', (event) => {
    if (!isOpen() || !phone.matches) return;
    const at = event.target;
    if (at instanceof Node && (panel.contains(at) || toggle.contains(at))) return;
    setOpen(false, false);
  });
  phone.addEventListener('change', () => {
    if (!phone.matches) setOpen(false, false);
  });
}

