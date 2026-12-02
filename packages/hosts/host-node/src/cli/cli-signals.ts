// `fwa logs`, `fwa traces` and `fwa metrics` (design 31): what the signal
// files in a directory hold, picked by session, agent, component, level and
// time. They only read the files: they open no session and start nothing, so
// they can be run while the processes that write them are running.

import { parseArgs } from 'node:util';
import process from 'node:process';
import { CORRELATION, LOG_LEVELS, SIGNAL_COMPONENTS, attributeOf, none, some, totalMetrics } from '@fwa/core';
import type { LogLevel, NonEmptyArray, Option, Signal, SignalAttribute, SignalComponent, SignalQuery } from '@fwa/core';
import { otlp } from '@fwa/codec';
import { readSignalDirectory } from '../observability/signal-files.ts';
import { SIGNALS_USAGE, parsedArguments } from './usage.ts';

export type SignalsCommand = 'logs' | 'traces' | 'metrics';

export interface SignalsLine {
  readonly command: SignalsCommand;
  readonly directory: string;
  readonly query: SignalQuery;
  /** Each signal as a line of JSON, as the client protocol carries it, rather than as text. */
  readonly json: boolean;
}

const COUNT = /^[1-9][0-9]{0,8}$/;

/** A time as the options take it: an ISO 8601 date and time with its zone, or milliseconds since 1970. */
function parseTime(text: string): Option<number> {
  if (/^[0-9]{1,15}$/.test(text)) return some(Number(text));
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(text)) return none;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? none : some(ms);
}

function kindsOf(command: SignalsCommand): NonEmptyArray<Signal['kind']> {
  switch (command) {
    case 'logs':
      return ['Log'];
    case 'traces':
      return ['Span'];
    case 'metrics':
      return ['Metric'];
  }
}

/** The arguments after `fwa logs` (or `traces`, `metrics`), parsed. */
export function parseSignalsLine(command: SignalsCommand, args: readonly string[]): { readonly ok: true; readonly line: SignalsLine } | { readonly ok: false; readonly reason: string } {
  const parsed = parsedArguments(() =>
    parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        signals: { type: 'string' },
        limit: { type: 'string' },
        session: { type: 'string' },
        agent: { type: 'string' },
        component: { type: 'string' },
        level: { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
        json: { type: 'boolean' },
      },
    }),
  );
  if (!parsed.ok) return { ok: false, reason: parsed.error };
  const { values, positionals } = parsed.value;
  if (positionals.length > 0) return { ok: false, reason: `\`${command}\` takes no arguments; it was given "${positionals.join(' ')}"` };
  if (values.signals === undefined) return { ok: false, reason: `\`${command}\` needs --signals <directory>` };
  if (values.limit === undefined || !COUNT.test(values.limit)) return { ok: false, reason: `\`${command}\` needs --limit <count>, a whole number of at least 1` };
  const component = values.component === undefined ? none : some(values.component);
  if (component.kind === 'Some' && !SIGNAL_COMPONENTS.some((known) => known === component.value)) return { ok: false, reason: `--component: one of ${SIGNAL_COMPONENTS.join(', ')}` };
  const level = values.level === undefined ? none : some(values.level);
  if (level.kind === 'Some' && !LOG_LEVELS.some((known) => known === level.value)) return { ok: false, reason: `--level: one of ${LOG_LEVELS.join(', ')}` };
  if (level.kind === 'Some' && command !== 'logs') return { ok: false, reason: '--level picks logs: it is an option of `logs` only' };
  const since = values.since === undefined ? none : parseTime(values.since);
  if (values.since !== undefined && since.kind === 'None') return { ok: false, reason: '--since: an ISO 8601 time with its zone (2026-12-02T09:30:00Z), or milliseconds since 1970' };
  const until = values.until === undefined ? none : parseTime(values.until);
  if (values.until !== undefined && until.kind === 'None') return { ok: false, reason: '--until: an ISO 8601 time with its zone (2026-12-02T09:30:00Z), or milliseconds since 1970' };
  const query: SignalQuery = {
    kinds: kindsOf(command),
    session: values.session === undefined ? none : some(values.session),
    agent: values.agent === undefined ? none : some(values.agent),
    component: component.kind === 'Some' ? some(componentOf(component.value)) : none,
    level: level.kind === 'Some' ? some(levelOf(level.value)) : none,
    since,
    until,
    limit: Number(values.limit),
  };
  return { ok: true, line: { command, directory: values.signals, query, json: values.json === true } };
}

function componentOf(text: string): SignalComponent {
  const found = SIGNAL_COMPONENTS.find((known) => known === text);
  if (found === undefined) throw new Error(`not a component: ${text}`);
  return found;
}

function levelOf(text: string): LogLevel {
  const found = LOG_LEVELS.find((known) => known === text);
  if (found === undefined) throw new Error(`not a level: ${text}`);
  return found;
}

function attributesText(attributes: readonly SignalAttribute[]): string {
  return attributes.map(([key, value]) => `${key}=${typeof value === 'string' ? JSON.stringify(value) : String(value)}`).join(' ');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Who a signal is about, as a log line starts with it. */
function who(signal: Signal): string {
  const session = attributeOf(signal.attributes, CORRELATION.session);
  const agent = attributeOf(signal.attributes, CORRELATION.actor);
  return [session.kind === 'Some' ? String(session.value) : '-', agent.kind === 'Some' ? String(agent.value) : '-'].join('/');
}

/** The lines the command prints for what it read. */
export function signalsText(line: SignalsLine, signals: readonly Signal[]): readonly string[] {
  if (line.json) return signals.map((signal) => otlp.signal.encode(signal));
  if (line.command === 'metrics') {
    return totalMetrics(signals).map((total) => {
      const value = total.kind === 'Gauge' ? `last=${total.last}` : total.kind === 'Counter' ? `sum=${total.sum}` : `count=${total.count} sum=${total.sum}`;
      return `${total.name} ${total.kind.toLowerCase()} ${value} ${total.unit} ${attributesText(total.attributes)}`.trimEnd();
    });
  }
  return signals.flatMap((signal): string[] => {
    switch (signal.kind) {
      case 'Log':
        return [`${iso(signal.timeMs)} ${signal.level.toUpperCase()} ${signal.component} ${who(signal)} ${signal.message}`];
      case 'Span': {
        const status = signal.status.kind === 'Error' ? `error: ${signal.status.message}` : signal.status.kind.toLowerCase();
        const parent = signal.parent.kind === 'Some' ? signal.parent.value : '-';
        return [`${iso(signal.startMs)} ${signal.endMs - signal.startMs}ms ${signal.component} ${who(signal)} ${signal.name} [${status}] trace=${signal.context.traceId} span=${signal.context.spanId} parent=${parent} ${attributesText(signal.attributes)}`.trimEnd()];
      }
      case 'Metric':
        return [];
    }
  });
}

/** Runs one of the three commands and returns its exit code. */
export function signalsCommand(command: SignalsCommand, args: readonly string[]): number {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`${SIGNALS_USAGE}\n`);
    return 0;
  }
  const parsed = parseSignalsLine(command, args);
  if (!parsed.ok) {
    process.stderr.write(`fwa ${command}: ${parsed.reason}\n\n${SIGNALS_USAGE}\n`);
    return 2;
  }
  // Metrics are summed over every point picked, so the limit is on points, not on the totals printed.
  for (const text of signalsText(parsed.line, readSignalDirectory(parsed.line.directory, parsed.line.query))) process.stdout.write(`${text}\n`);
  return 0;
}
