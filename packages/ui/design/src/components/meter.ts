// How much of a limit is used: a native meter, labelled, with the numbers
// written beside it in words, so that neither the colour nor the bar is the
// only way the amount is told (WCAG 1.4.1).

import { el, uid } from '../dom/dom.ts';

export function usageMeter(label: string, used: number, limit: number, said: string): HTMLElement {
  const top = Math.max(limit, 1);
  const id = uid('fwa-meter');
  const meter = el('meter', { id, class: 'fwa-meter', min: '0', max: String(top), value: String(Math.min(top, Math.max(0, used))), low: String(top * 0.75), high: String(top * 0.9), optimum: '0' });
  return el('div', { class: 'fwa-usage' }, el('label', { for: id, class: 'fwa-usage-label' }, label), meter, el('span', { class: 'fwa-usage-text' }, said));
}
