// On a phone the bar stays at the top of the window and the composer at its
// bottom (style.css). What gets the focus must not end up under either (WCAG
// 2.4.11), so the page keeps their heights as the scroll padding the browser
// uses when it scrolls a focused control into view.

/** Keeps `--sticky-top` and `--sticky-bottom` on the root at the heights of the bar and the composer. */
export function wireStickyBars(): void {
  const bar = document.getElementById('appbar');
  const composer = document.getElementById('composer');
  if (bar === null || composer === null) throw new Error('the page has no #appbar or #composer');
  const root = document.documentElement;
  const measure = (): void => {
    // Measured at every width; the CSS reads them only on a phone, where the two are sticky.
    root.style.setProperty('--sticky-top', `${Math.ceil(bar.getBoundingClientRect().height)}px`);
    root.style.setProperty('--sticky-bottom', `${composer.hidden ? 0 : Math.ceil(composer.getBoundingClientRect().height)}px`);
  };
  new ResizeObserver(measure).observe(bar);
  new ResizeObserver(measure).observe(composer);
  measure();
}
