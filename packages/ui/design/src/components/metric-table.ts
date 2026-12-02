// Numbers as a table with a small bar chart in it: each row's number is
// written in its cell, and a bar beside it, hidden from screen readers,
// shows it against the largest of its kind. The chart has no number the
// table has not.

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

export function metricTable(caption: string, columns: readonly { readonly label: string; readonly numeric?: boolean }[], rows: readonly MetricRow[]): HTMLElement {
  const largest = new Map<string, number>();
  for (const row of rows) largest.set(row.group, Math.max(largest.get(row.group) ?? 0, Math.abs(row.value)));
  const table = dataTable(
    caption,
    [{ key: 'name', label: 'Name' }, ...columns.map((column, index) => ({ key: `c${index}`, label: column.label, numeric: column.numeric === true })), { key: 'chart', label: 'Chart' }],
    rows.map((row) => {
      const most = largest.get(row.group) ?? 0;
      const bar = el('span', { class: 'fwa-metric-bar' });
      bar.style.inlineSize = `${most === 0 ? 0 : (Math.abs(row.value) / most) * 100}%`;
      return { key: row.key, cells: [row.name, ...row.cells, el('span', { class: 'fwa-metric-track', 'aria-hidden': 'true' }, bar)] };
    }),
  );
  table.classList.add('fwa-metric-table');
  return table;
}
