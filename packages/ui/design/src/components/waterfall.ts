// The span waterfall: a trace's spans as a table, each row a span indented
// under its parent, with when it started and how long it took written as
// text. A bar drawn beside them shows the same timing for the eye and is
// hidden from screen readers, which have the numbers. Sizes are set through
// the style object: the pages allow no style in markup.
//
// Only a span that failed is drawn in a status colour, with a badge; the rest
// are neutral, so that one red row among twenty is the one that is seen.

import { el, visuallyHidden } from '../dom/dom.ts';
import type { Child } from '../dom/dom.ts';
import type { Tone } from './button.ts';
import { statusBadge } from './button.ts';
import { dataTable } from './layout.ts';

export interface WaterfallRow {
  readonly key: string;
  /** The span's name, or a control that opens what it is about. */
  readonly name: Child;
  readonly depth: number;
  readonly start: string;
  readonly duration: string;
  readonly status: string;
  readonly tone: Tone;
  /** Where the bar starts and how wide it is, as fractions of the trace, from 0 to 1. */
  readonly offset: number;
  readonly width: number;
}

/** The times written above the timeline: its start, its middle and its end. */
export type WaterfallAxis = readonly [string, string, string];

function fraction(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** `captionHidden` keeps the caption for screen readers only, for a table whose heading already says it. */
export function spanWaterfall(caption: string, rows: readonly WaterfallRow[], axis: WaterfallAxis, options: { readonly captionHidden?: boolean } = {}): HTMLElement {
  const table = dataTable(
    caption,
    [
      { key: 'name', label: 'Span' },
      { key: 'start', label: 'Start', numeric: true },
      { key: 'duration', label: 'Duration', numeric: true },
      { key: 'status', label: 'Status' },
      { key: 'bar', label: 'Timeline', hideLabel: true },
    ],
    rows.map((row) => {
      const name = el('span', { class: 'fwa-waterfall-name' }, row.depth > 0 ? visuallyHidden(`level ${row.depth + 1}: `) : '', row.name);
      name.style.paddingInlineStart = `${row.depth * 1.25}rem`;
      const bar = el('span', { class: `fwa-waterfall-bar fwa-tone-${row.tone}` });
      bar.style.marginInlineStart = `${fraction(row.offset) * 100}%`;
      bar.style.inlineSize = `max(2px, ${fraction(row.width) * 100}%)`;
      return {
        key: row.key,
        cells: [name, row.start, row.duration, row.tone === 'danger' ? statusBadge(row.status, row.tone) : row.status, el('span', { class: 'fwa-waterfall-track', 'aria-hidden': 'true' }, bar)],
      };
    }),
    options,
  );
  table.classList.add('fwa-waterfall');
  // The axis is for the eye, like the bars: the times are in the table's own columns.
  table.tHead?.rows[0]?.cells[4]?.append(el('span', { class: 'fwa-waterfall-axis', 'aria-hidden': 'true' }, ...axis.map((tick) => el('span', {}, tick))));
  return table;
}
