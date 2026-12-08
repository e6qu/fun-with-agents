// The status bar (DESIGN 32.3): the connection, the runs that run, what the
// page has to say, the errors in the logs and what the session has spent.
// Each item hides while it has nothing to say.

import type { ActorId } from '@fwa/core';
import { client } from '@fwa/codec';
import { Popover, dataTable, el, stateDot, statusBar, statusItem, tooltip, usageMeter } from '@fwa/design';
import { formatCompact, formatCount, formatQuantity, formatUsage } from '../pure/format.ts';
import { limited, message, need } from './views/context.ts';
import type { AgentCache, ViewContext } from './views/context.ts';

export interface StatusHooks {
  readonly openRunning: () => void;
  readonly openErrors: () => void;
}

const NONE = { kind: 'None' } as const;

function dollars(micro: number): string {
  return formatQuantity(micro, '{microUSD}');
}

export class Status {
  private readonly context: ViewContext;
  private readonly agents: AgentCache;
  private readonly connection: HTMLElement;
  private readonly connectionText = el('span', {}, 'Connected');
  private readonly connectionDot = el('span', { class: 'status-dot' }, stateDot('ok', ''));
  private readonly running: HTMLElement;
  private readonly said: HTMLElement;
  private readonly errors: HTMLElement;
  private readonly usage: HTMLElement;
  private readonly popover: Popover;
  private readonly usageBody = el('div', { class: 'usage-body' });
  private graphText = '';
  private pageText = { text: '', problem: false };

  constructor(context: ViewContext, agents: AgentCache, hooks: StatusHooks) {
    this.context = context;
    this.agents = agents;
    const identity = context.info.identity;
    this.connection = statusItem([this.connectionDot, this.connectionText], { attributes: { id: 'status-connection' } });
    tooltip(this.connection, `v${identity.version} · ${identity.commit.slice(0, 7)} · ${identity.host}`, { role: 'description' });
    this.running = statusItem([], { onClick: () => hooks.openRunning(), attributes: { id: 'status-running' } });
    this.said = statusItem([], { attributes: { id: 'status-text' } });
    this.errors = statusItem([], { onClick: () => hooks.openErrors(), attributes: { id: 'status-errors' } });
    tooltip(this.errors, 'Open logs', { role: 'description' });
    this.usage = statusItem([], { onClick: () => {}, attributes: { id: 'status-usage' } });
    this.popover = new Popover(this.usage, { title: 'Usage', body: [this.usageBody], className: 'usage-popover', onOpen: () => this.drawUsage(true) });
    document.body.append(this.popover.element);
    this.running.hidden = true;
    this.errors.hidden = true;
    this.usage.hidden = true;
    need('#status-slot', HTMLElement).replaceChildren(statusBar([this.connection, this.running, this.said], [this.errors, this.usage], { 'aria-label': 'Status' }));
  }

  /** What the conversation's follow says; a problem is said at once too. */
  say(text: string, problem: boolean): void {
    if (problem && text !== '' && text !== this.pageText.text) this.context.announcer.say(text, 'assertive');
    this.pageText = { text, problem };
    this.draw();
  }

  /** What the graph's follow says. */
  sayGraph(text: string, problem: boolean): void {
    if (problem && text !== '' && text !== this.graphText) this.context.announcer.say(text, 'assertive');
    this.graphText = text;
    this.draw();
  }

  connected(connected: boolean): void {
    this.connectionText.textContent = connected ? 'Connected' : 'Reconnecting…';
    this.connectionDot.replaceChildren(stateDot(connected ? 'ok' : 'wait', ''));
  }

  setRunning(count: number): void {
    this.running.hidden = count === 0;
    this.running.replaceChildren(stateDot('run', ''), `${count} running`);
  }

  /** Counts the errors in the session's logs again. */
  readErrors(): void {
    this.context.api.signals({ kinds: ['Log'], session: NONE, agent: NONE, component: NONE, level: { kind: 'Some', value: 'error' }, since: NONE, until: NONE, limit: client.MAX_SIGNALS }).then(
      (list) => {
        const count = list.signals.length;
        this.errors.hidden = count === 0;
        this.errors.classList.remove('fwa-statusbar-warn');
        this.errors.replaceChildren(el('span', { 'aria-hidden': 'true' }, '⚠ '), el('span', { class: 'fwa-visually-hidden' }, 'Log errors: '), String(count));
      },
      // A count that could not be read is said, not left as it was.
      (cause: unknown) => {
        this.errors.hidden = false;
        this.errors.classList.add('fwa-statusbar-warn');
        this.errors.replaceChildren(el('span', { 'aria-hidden': 'true' }, '⚠ '), `Couldn't read logs: ${message(cause)}`);
      },
    );
  }

  /** Removes what this put in the body (`Page.dispose`). */
  dispose(): void {
    this.popover.element.remove();
  }

  /** Opens the usage popover (the phone's More sheet asks for it). */
  openUsage(): void {
    this.usage.hidden = false;
    this.popover.open();
  }

  /** Reads every agent's usage afresh, for the total and the popover. */
  readUsage(): void {
    void Promise.all(this.ids().map((id) => this.agents.read(id))).then(() => this.drawUsage(false));
  }

  private ids(): ActorId[] {
    return this.context
      .graph()
      .conversations.filter((entry) => entry.conversation !== 'Workflow')
      .map((entry) => entry.id);
  }

  private draw(): void {
    const parts = [this.graphText, this.pageText.text].filter((text) => text !== '');
    this.said.textContent = [...new Set(parts)].join(' ');
    this.said.classList.toggle('fwa-statusbar-warn', this.pageText.problem && this.pageText.text !== '');
  }

  private drawUsage(read: boolean): void {
    if (read) this.readUsage();
    const rows: { key: string; cells: (string | HTMLElement)[]; className?: string }[] = [];
    let tokens = 0;
    let spend = 0;
    for (const id of this.ids()) {
      const info = this.agents.get(id);
      if (info === undefined || info.kind !== 'Agent') continue;
      tokens += info.usage.tokens;
      spend += info.usage.spend;
      rows.push({ key: id, cells: [el('span', { class: 'fwa-id' }, id), formatCompact(info.usage.tokens), dollars(info.usage.spend)] });
    }
    this.usage.hidden = rows.length === 0;
    this.usage.replaceChildren(`${dollars(spend)} │ ${formatCompact(tokens)} tokens`);
    if (rows.length > 1) rows.push({ key: 'total', className: 'usage-total', cells: ['Total', formatCompact(tokens), dollars(spend)] });
    const table = dataTable('Usage by agent', [{ key: 'agent', label: 'Agent' }, { key: 'tokens', label: 'Tokens', numeric: true }, { key: 'cost', label: 'Cost', numeric: true }], rows, { captionHidden: true });
    const main = this.agents.get(this.context.info.main);
    const limits: HTMLElement[] = [];
    if (main !== undefined && main.kind === 'Agent') {
      const { usage, limits: bound } = main;
      if (limited(bound.tokens)) limits.push(usageMeter('Tokens', usage.tokens, bound.tokens, formatUsage(usage.tokens, bound.tokens)));
      if (limited(bound.spend)) limits.push(usageMeter('Spend', usage.spend, bound.spend, `${dollars(usage.spend)} / ${dollars(bound.spend)}`));
      if (limited(bound.modelTurns)) limits.push(usageMeter('Model turns', usage.modelTurns, bound.modelTurns, formatUsage(usage.modelTurns, bound.modelTurns)));
      if (usage.reservedTokens > 0 || usage.reservedSpend > 0) limits.push(el('p', { class: 'usage-note' }, `Reserved: ${formatCount(usage.reservedTokens)} tokens, ${dollars(usage.reservedSpend)}`));
    }
    this.usageBody.replaceChildren(table, ...(limits.length === 0 ? [] : [el('div', { class: 'usage-limits' }, ...limits)]));
  }
}
