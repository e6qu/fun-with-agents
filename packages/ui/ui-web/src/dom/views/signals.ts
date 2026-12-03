// The Logs, Traces and Metrics views (design 32.3, UI7, with 31), loaded on
// first use. They read the session's signals through the server's routes,
// with the same reader as `fwa logs|traces|metrics`, and arrange them with
// the pure core: logs filtered by level, component and correlation id; spans
// as a tree per trace with their timing as text and a bar beside it; metrics
// as a table with a bar chart whose every number is in the table. A
// correlation id that names an agent opens it. When the host keeps its
// signals in memory only, the view says so, and why.

import { ActorId as ActorIdBrand } from '@fwa/core';
import type { LogLevel, Signal, SignalKind } from '@fwa/core';
import { client } from '@fwa/codec';
import { button, dataTable, iconButton, el, keepFocus, metricTable, spanWaterfall, statusBadge, tableScroller } from '@fwa/design';
import type { Child } from '@fwa/design';
import { LEVELS, componentsIn, formatMs, formatNumber, logRows, metricRows, signalTarget, spanRows } from '../../pure/signals-view.ts';
import type { Correlation } from '../../pure/signals-view.ts';
import type { LazyView, ViewContext } from './context.ts';
import { message } from './context.ts';

export type SignalsKind = 'Logs' | 'Traces' | 'Metrics';

const KIND: { readonly [kind in SignalsKind]: SignalKind } = { Logs: 'Log', Traces: 'Span', Metrics: 'Metric' };

const NONE = { kind: 'None' } as const;

function levelTone(level: LogLevel): 'neutral' | 'info' | 'warning' | 'danger' {
  return level === 'error' ? 'danger' : level === 'warn' ? 'warning' : level === 'info' ? 'info' : 'neutral';
}

/** A time as text the page writes itself: the pure core keeps no clock and no time zone. */
function clock(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', ' UTC');
}

export class SignalsView implements LazyView {
  private readonly context: ViewContext;
  private readonly kind: SignalsKind;
  private readonly note = el('p', { class: 'view-note', hidden: '' });
  private readonly body = el('div', { class: 'signals-body' });
  private readonly level: HTMLSelectElement;
  private readonly component: HTMLSelectElement;
  private readonly correlation: HTMLInputElement;
  private signals: readonly Signal[] = [];
  private problem = '';
  private read = false;
  private reading = false;

  constructor(context: ViewContext, pane: HTMLElement, kind: SignalsKind) {
    this.context = context;
    this.kind = kind;
    const id = kind.toLowerCase();
    this.level = el('select', { id: `${id}-level`, class: 'fwa-select' }, el('option', { value: '' }, 'any'), ...LEVELS.map((level) => el('option', { value: level }, `${level} and above`)));
    this.component = el('select', { id: `${id}-component`, class: 'fwa-select' }, el('option', { value: '' }, 'any'));
    this.correlation = el('input', { id: `${id}-correlation`, class: 'fwa-input', type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': `${id}-correlation-help` });
    for (const control of [this.level, this.component]) control.addEventListener('change', () => this.draw());
    this.correlation.addEventListener('input', () => this.draw());
    const refresh = iconButton('refresh', `Read the ${id} again`, { variant: 'secondary', attributes: { 'data-key': `${id}-refresh` }, onClick: () => void this.fetch() });
    const tools: Child[] = [];
    if (kind === 'Logs') {
      tools.push(
        el('div', { class: 'fwa-field' }, el('label', { for: `${id}-level` }, 'Level'), this.level),
        el('div', { class: 'fwa-field' }, el('label', { for: `${id}-component` }, 'Component'), this.component),
        el('div', { class: 'fwa-field' }, el('label', { for: `${id}-correlation` }, 'Correlation id'), this.correlation, el('span', { id: `${id}-correlation-help`, class: 'fwa-field-help' }, 'An agent, turn, tool call or trace id, whole.')),
      );
    }
    tools.push(refresh);
    pane.replaceChildren(this.note, el('div', { class: 'view-tools signals-tools' }, ...tools), this.body);
  }

  show(): void {
    if (!this.read) void this.fetch();
  }

  update(): void {
    // Signals do not follow the conversation's events: the refresh button reads them again.
  }

  /** Filters the logs to one correlation id, as a link from elsewhere would. */
  filterTo(correlation: string): void {
    this.correlation.value = correlation;
    this.draw();
  }

  private async fetch(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    this.body.replaceChildren(el('p', { class: 'details-note' }, 'Reading…'));
    try {
      const [source, list] = await Promise.all([this.context.api.signalSource(), this.context.api.signals({ kinds: [KIND[this.kind]], session: NONE, agent: NONE, component: NONE, level: NONE, since: NONE, until: NONE, limit: client.MAX_SIGNALS })]);
      this.source(source);
      this.signals = list.signals;
      this.problem = '';
      this.read = true;
    } catch (cause) {
      this.problem = `The ${this.kind.toLowerCase()} cannot be read: ${message(cause)}`;
    } finally {
      this.reading = false;
    }
    this.draw();
  }

  private source(source: client.SignalSource): void {
    if (source.kind === 'Files') {
      this.note.hidden = true;
      this.note.textContent = '';
      return;
    }
    this.note.hidden = false;
    this.note.textContent = `This host keeps its signals in memory only, the last ${source.keep} of them, and writes none to files: ${source.reason}`;
  }

  private draw(): void {
    keepFocus(this.body, () => {
      if (this.problem !== '') {
        this.body.replaceChildren(el('p', { class: 'details-note view-problem' }, this.problem));
        return;
      }
      if (this.kind === 'Logs') this.body.replaceChildren(...this.logs());
      else if (this.kind === 'Traces') this.body.replaceChildren(...this.traces());
      else this.body.replaceChildren(...this.metrics());
    });
  }

  private logs(): HTMLElement[] {
    const chosen = this.component.value;
    const components = componentsIn(this.signals);
    this.component.replaceChildren(el('option', { value: '' }, 'any'), ...components.map((component) => el('option', { value: component }, component)));
    this.component.value = components.some((component) => component === chosen) ? chosen : '';
    const level = LEVELS.find((candidate) => candidate === this.level.value);
    const component = components.find((candidate) => candidate === this.component.value);
    const rows = logRows(this.signals, { level, component, correlation: this.correlation.value });
    const said = el('p', { class: 'signals-count', role: 'status' }, `${rows.length} of ${this.signals.length} records shown.`);
    if (rows.length === 0) return [said];
    return [
      said,
      tableScroller(dataTable(
        'Log records',
        [
          { key: 'time', label: 'Time' },
          { key: 'level', label: 'Level' },
          { key: 'component', label: 'Component' },
          { key: 'message', label: 'Message' },
          { key: 'ids', label: 'Correlation ids' },
        ],
        rows.map((row) => ({
          key: row.key,
          cells: [
            el('time', { datetime: new Date(row.timeMs).toISOString() }, clock(row.timeMs)),
            statusBadge(row.level, levelTone(row.level)),
            row.component,
            el('span', {}, row.message, row.attributes.length === 0 ? '' : el('span', { class: 'node-detail' }, el('br'), row.attributes.join(' '))),
            this.correlations(row.key, row.correlations),
          ],
        })),
        { captionHidden: true },
      ), 'Log records'),
    ];
  }

  private traces(): HTMLElement[] {
    const rows = spanRows(this.signals);
    if (rows.length === 0) return [el('p', { class: 'signals-count' }, 'No spans.')];
    const parts: HTMLElement[] = [];
    const traces = [...new Set(rows.map((row) => row.traceId))];
    parts.push(el('p', { class: 'signals-count' }, `${rows.length} spans in ${traces.length} trace${traces.length === 1 ? '' : 's'}.`));
    for (const trace of traces) {
      const members = rows.filter((row) => row.traceId === trace);
      const first = members[0];
      const heading = el('h3', {}, `Trace ${trace.slice(0, 16)}`, first === undefined ? '' : `, ${formatMs(first.traceMs)}`);
      const links = first === undefined ? '' : this.correlations(`trace-${trace}`, first.correlations.filter((correlation) => correlation.name !== 'trace'));
      parts.push(
        el(
          'section',
          { class: 'trace', 'aria-label': `Trace ${trace}` },
          heading,
          links,
          tableScroller(spanWaterfall(
            `Spans of trace ${trace}`,
            members.map((row) => ({
              key: row.key,
              name: el('span', {}, row.name, el('span', { class: 'node-detail' }, ` ${row.component}`)),
              depth: row.depth,
              start: formatMs(row.offsetMs),
              duration: formatMs(row.durationMs),
              status: row.status,
              tone: row.failed ? 'danger' : 'success',
              offset: row.offsetMs / row.traceMs,
              width: row.durationMs / row.traceMs,
            })),
          ), `Spans of trace ${trace}`),
        ),
      );
    }
    return parts;
  }

  private metrics(): HTMLElement[] {
    const rows = metricRows(this.signals);
    if (rows.length === 0) return [el('p', { class: 'signals-count' }, 'No metric points.')];
    return [
      el('p', { class: 'signals-count' }, `${rows.length} series. Each bar is drawn against the largest series of the same name; its number is in the row.`),
      tableScroller(metricTable(
        'Metrics',
        [{ label: 'Kind' }, { label: 'Attributes' }, { label: 'Points', numeric: true }, { label: 'Value', numeric: true }, { label: 'Said' }],
        rows.map((row) => ({
          key: row.key,
          name: row.unit === '' || row.unit === '1' ? row.name : `${row.name} (${row.unit})`,
          cells: [row.kind.toLowerCase(), row.attributes === '' ? 'none' : row.attributes, String(row.count), formatNumber(row.value), row.said],
          value: row.value,
          group: row.name,
        })),
      ), 'Metrics'),
    ];
  }

  private correlations(key: string, correlations: readonly Correlation[]): HTMLElement {
    const list = el('span', { class: 'correlations' });
    const target = signalTarget(correlations);
    for (const correlation of correlations) {
      const text = `${correlation.name} ${correlation.value.length > 24 ? `${correlation.value.slice(0, 23)}…` : correlation.value}`;
      if (correlation.name === 'agent' && target.kind === 'Agent' && ActorIdBrand.is(target.agent)) {
        const agent = target.agent;
        list.append(button(text, { variant: 'link', attributes: { 'data-key': `${key}:agent`, 'aria-label': `${text}: open this agent's details` }, onClick: () => this.context.open(agent, 'Details') }), ' ');
      } else if (correlation.name === 'session' && target.kind === 'Session') {
        list.append(button(text, { variant: 'link', attributes: { 'data-key': `${key}:session`, 'aria-label': `${text}: open the session's main agent` }, onClick: () => this.context.open(this.context.info.main, 'Conversation') }), ' ');
      } else if (this.kind === 'Logs') {
        list.append(button(text, { variant: 'link', attributes: { 'data-key': `${key}:${correlation.name}`, 'aria-label': `${text}: show only the records with this ${correlation.name}` }, onClick: () => this.filterTo(correlation.value) }), ' ');
      } else {
        list.append(el('code', {}, text), ' ');
      }
    }
    return list;
  }
}

