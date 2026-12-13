// Numbers as a table with a small bar chart in it: each row's number is
// written in its cell, and a bar beside it, hidden from screen readers,
// shows it against the largest of its kind. The chart has no number the
// table has not.
//
// A bar is drawn only where a metric has two or more rows, scaled within
// that metric: a metric with one row would always fill its track, and the
// eye would compare it with others it cannot be compared with. The rows of
// one metric come together, with its name shown once.

import { el } from '../dom/dom.ts';
import type { Child } from '../dom/dom.ts';
import { dataTable } from './layout.ts';

export interface MetricRow {
  readonly key: string;
  readonly name: Child;
  /** The other columns' text, in the order of `columns`. */
  readonly cells: readonly Child[];
  /** The number the bar is drawn by; rows are drawn against the largest in their `group`. */
  readonly value: number;
  readonly group: string;
}

/** `captionHidden` keeps the caption for screen readers only, for a table whose place already names it. */
export function metricTable(caption: string, columns: readonly { readonly label: string; readonly numeric?: boolean }[], given: readonly MetricRow[], options: { readonly captionHidden?: boolean } = {}): HTMLElement {
  // In the order each metric first comes, with its rows together.
  const groups = [...new Set(given.map((row) => row.group))];
  const rows = groups.flatMap((group) => given.filter((row) => row.group === group));
  const largest = new Map<string, number>();
  const count = new Map<string, number>();
  for (const row of rows) {
    largest.set(row.group, Math.max(largest.get(row.group) ?? 0, Math.abs(row.value)));
    count.set(row.group, (count.get(row.group) ?? 0) + 1);
  }
  const table = dataTable(
    caption,
    [{ key: 'name', label: 'Name' }, ...columns.map((column, index) => ({ key: `c${index}`, label: column.label, numeric: column.numeric === true })), { key: 'chart', label: 'Chart' }],
    rows.map((row, index) => {
      const most = largest.get(row.group) ?? 0;
      const first = index === 0 || rows[index - 1]?.group !== row.group;
      // A screen reader reads each row's header, so a repeated name is hidden only from the eye.
      const name = first ? row.name : el('span', { class: 'fwa-visually-hidden' }, row.name);
      if ((count.get(row.group) ?? 0) < 2) return { key: row.key, className: 'fwa-metric-group-start', cells: [name, ...row.cells, ''] };
      const bar = el('span', { class: 'fwa-metric-bar' });
      bar.style.inlineSize = `${most === 0 ? 0 : (Math.abs(row.value) / most) * 100}%`;
      return { key: row.key, ...(first ? { className: 'fwa-metric-group-start' } : {}), cells: [name, ...row.cells, el('span', { class: 'fwa-metric-track', 'aria-hidden': 'true' }, bar)] };
    }),
    options,
  );
  table.classList.add('fwa-metric-table');
  return table;
}
