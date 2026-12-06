// The centre's tabs (DESIGN 32.3): the open agent's chat, always first, then
// the diffs, files and views opened beside it. Each tab has its own panel,
// made the first time it is shown and kept while the tab is open, so a tab
// chosen again shows what it showed. Another agent opened closes them.

import type { ActorId } from '@fwa/core';
import { client } from '@fwa/codec';
import { MenuButton, TabStrip, button, diffBlock, el, icon, keepFocus, scrollable } from '@fwa/design';
import type { DiffLine, IconName, StripTab } from '@fwa/design';
import { describeSize, nextPiece, showFile } from '../pure/files.ts';
import { CENTRE_VIEWS, CHAT, centreId, centreLabel } from '../pure/route.ts';
import type { Centre } from '../pure/route.ts';
import { parseUnified } from '../pure/unified.ts';
import type { LazyView, ViewContext } from './views/context.ts';
import { conversationName, message, need } from './views/context.ts';
import { GraphTab } from './views/graph.ts';
import { DecisionsTab } from './views/decisions.ts';
import type { SignalsKind, SignalsView } from './views/signals.ts';

export interface CentreHooks {
  /** A tab chosen: the page records it in the address and shows it. */
  readonly select: (centre: Centre) => void;
  /** The diff lines the chat's tool calls hold for a path, when the layer has none to give. */
  readonly cardDiff: (path: string) => readonly DiffLine[] | undefined;
}

interface OpenTab {
  readonly centre: Centre;
  readonly slug: string;
  readonly panel: HTMLElement;
  view: LazyView | undefined;
}

const ICONS: { readonly [kind in Centre['kind']]: IconName } = { Chat: 'chat', Diff: 'diff', File: 'file', Graph: 'graph', Logs: 'logs', Traces: 'pulse', Metrics: 'bars', Decisions: 'gauge' };

/** A turn's diff is a diff tab whose path is "turn N". */
export function turnOfPath(path: string): number | undefined {
  const found = /^\/?turn (\d+)$/.exec(path);
  return found === null ? undefined : Number(found[1]);
}

function samePath(a: string, b: string): boolean {
  const x = a.replace(/^\/+/, '');
  const y = b.replace(/^\/+/, '');
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

function head(path: string, meta: string): HTMLElement {
  return el('div', { class: 'view-head' }, el('h2', { class: 'view-path' }, path), el('span', { class: 'view-meta' }, meta));
}

export class CentreTabs {
  private readonly context: ViewContext;
  private readonly hooks: CentreHooks;
  private readonly strip: TabStrip;
  private readonly panels = need('#centre-panels', HTMLElement);
  private readonly chatPanel = need('#chat-panel', HTMLElement);
  private tabs: OpenTab[] = [];
  private shown: Centre = CHAT;
  private made = 0;
  private signals: Promise<typeof import('./views/signals.ts')> | undefined;

  constructor(context: ViewContext, hooks: CentreHooks) {
    this.context = context;
    this.hooks = hooks;
    this.strip = new TabStrip({
      label: 'Open tabs',
      className: 'centre-strip',
      onSelect: (id) => {
        const tab = this.tabs.find((one) => one.slug === id);
        hooks.select(tab === undefined ? CHAT : tab.centre);
      },
      onClose: (id) => this.close(id),
    });
    need('#centre-tabs', HTMLElement).replaceChildren(this.strip.element);
    const views = new MenuButton({
      content: [icon('plus')],
      name: 'Open view',
      items: CENTRE_VIEWS.map((view) => ({ id: view, label: view })),
      className: 'fwa-button fwa-button--quiet fwa-button--icon',
      onChoose: (id) => {
        const view = CENTRE_VIEWS.find((name) => name === id);
        if (view !== undefined) hooks.select({ kind: view });
      },
    });
    need('#open-view', HTMLElement).replaceChildren(views.element);
  }

  current(): Centre {
    return this.shown;
  }

  /** Closes every tab but the chat: another agent is open. */
  reset(): void {
    for (const tab of this.tabs) tab.panel.remove();
    this.tabs = [];
    this.shown = CHAT;
    this.draw();
  }

  /** Opens a tab, if it is not open, and shows it. */
  show(centre: Centre): void {
    this.shown = centre;
    if (centre.kind !== 'Chat' && !this.tabs.some((tab) => centreId(tab.centre) === centreId(centre))) {
      this.made += 1;
      const slug = `${centre.kind.toLowerCase()}-${this.made}`;
      const panel = el('section', { id: `panel-${slug}`, class: 'centre-panel', role: 'tabpanel', 'aria-labelledby': `tab-${slug}`, tabindex: '-1' });
      this.panels.append(panel);
      this.tabs.push({ centre, slug, panel, view: undefined });
    }
    this.draw();
    const tab = this.tab(centre);
    if (tab === undefined) return;
    if (tab.view === undefined) void this.fill(tab);
    else tab.view.show();
  }

  /** The open conversation's events changed: the tab shown draws what changed. */
  update(): void {
    this.tab(this.shown)?.view?.update();
  }

  /** The Logs tab, once it is made, to show only the errors. */
  async logs(): Promise<SignalsView | undefined> {
    const tab = this.tab({ kind: 'Logs' });
    if (tab === undefined) return undefined;
    if (tab.view === undefined) await this.fill(tab);
    const view = tab.view;
    return view !== undefined && 'filterErrors' in view ? (view as SignalsView) : undefined;
  }

  /** Closes the tab shown (Alt+W); the chat cannot be closed. */
  closeShown(): void {
    const tab = this.tab(this.shown);
    if (tab !== undefined) this.close(tab.slug);
  }

  focus(): void {
    this.strip.current()?.focus();
  }

  private tab(centre: Centre): OpenTab | undefined {
    return centre.kind === 'Chat' ? undefined : this.tabs.find((one) => centreId(one.centre) === centreId(centre));
  }

  private close(slug: string): void {
    const at = this.tabs.findIndex((tab) => tab.slug === slug);
    const tab = this.tabs[at];
    if (tab === undefined) return;
    const wasShown = centreId(tab.centre) === centreId(this.shown);
    const hadFocus = this.strip.element.contains(document.activeElement);
    tab.panel.remove();
    this.tabs.splice(at, 1);
    if (!wasShown) {
      this.draw();
      return;
    }
    const next = this.tabs[at] ?? this.tabs[at - 1];
    this.hooks.select(next === undefined ? CHAT : next.centre);
    if (hadFocus) this.focus();
  }

  private draw(): void {
    const agent = this.context.view().conversation;
    const log = agent === this.context.info.directory;
    const chat: StripTab = { id: 'chat', label: conversationName(this.context.info, agent), tabId: 'tab-chat', panelId: 'chat-panel', icon: 'chat', mono: !log };
    const tabs: StripTab[] = [
      chat,
      ...this.tabs.map(
        (tab): StripTab => ({
          id: tab.slug,
          label: centreLabel(tab.centre, agent),
          tabId: `tab-${tab.slug}`,
          panelId: tab.panel.id,
          icon: ICONS[tab.centre.kind],
          mono: tab.centre.kind === 'Diff' || tab.centre.kind === 'File',
          closable: true,
          ...(tab.centre.kind === 'Diff' || tab.centre.kind === 'File' ? { tip: tab.centre.path } : {}),
        }),
      ),
    ];
    const shown = this.tab(this.shown);
    this.strip.update(tabs, shown === undefined ? 'chat' : shown.slug);
    this.chatPanel.hidden = shown !== undefined;
    for (const tab of this.tabs) tab.panel.hidden = tab !== shown;
  }

  private async fill(tab: OpenTab): Promise<void> {
    const centre = tab.centre;
    switch (centre.kind) {
      case 'Chat':
        return;
      case 'Diff':
        tab.view = this.diffView(tab.panel, centre.path);
        break;
      case 'File':
        tab.view = this.fileView(tab.panel, centre.path);
        break;
      case 'Graph':
        tab.view = new GraphTab(this.context, tab.panel);
        break;
      case 'Decisions':
        tab.view = new DecisionsTab(this.context, tab.panel);
        break;
      default: {
        const kind: SignalsKind = centre.kind;
        tab.panel.replaceChildren(el('p', { class: 'view-note' }, 'Loading…'));
        this.signals ??= import('./views/signals.ts');
        try {
          const made = await this.signals;
          tab.view = new made.SignalsView(this.context, tab.panel, kind);
        } catch (cause) {
          this.signals = undefined;
          tab.panel.replaceChildren(el('p', { class: 'view-problem' }, `Couldn't load ${kind}: ${message(cause)}`));
          return;
        }
      }
    }
    if (tab.panel.isConnected) tab.view?.show();
  }

  private diffView(panel: HTMLElement, path: string): LazyView {
    const conversation = this.context.view().conversation;
    const body = el('div', { class: 'view-body' });
    const scroll = el('div', { class: 'view-scroll' }, body);
    scrollable(scroll, `Diff of ${path}`);
    panel.replaceChildren(scroll);
    const draw = (parts: readonly HTMLElement[]): void => keepFocus(body, () => body.replaceChildren(...parts));
    const read = async (): Promise<void> => {
      draw([head(path, 'Loading…')]);
      const turn = turnOfPath(path);
      try {
        if (turn !== undefined) {
          const answer = await this.context.api.turnDiff(turn);
          const files = parseUnified(answer.diff);
          draw([head(`Turn ${turn}`, `${files.length} file${files.length === 1 ? '' : 's'}${answer.complete ? '' : ' · Truncated'}`), ...(files.length === 0 ? [el('p', { class: 'view-note' }, 'No changes')] : files.map((file) => (file.note === '' ? diffBlock(file.path, file.lines) : el('p', { class: 'view-note' }, `${file.path}: ${file.note}`))))]);
          return;
        }
        const layer = await this.context.api.layer(conversation);
        const file = layer.kind === 'Diff' ? parseUnified(layer.diff).find((one) => samePath(one.path, path)) : undefined;
        const lines = file?.lines ?? this.hooks.cardDiff(path);
        const truncated = layer.kind === 'Diff' && !layer.complete ? ' · Truncated' : '';
        if (file !== undefined && file.note !== '') draw([head(path, file.note)]);
        else if (lines === undefined || lines.length === 0) draw([head(path, `No changes${truncated}`)]);
        else draw([head(path, `${conversation}${truncated}`), diffBlock(path, lines)]);
      } catch (cause) {
        draw([head(path, ''), el('p', { class: 'view-problem' }, `Couldn't read diff: ${message(cause)}`), button('Retry', { onClick: () => void read() })]);
      }
    };
    let started = false;
    return {
      show: () => {
        if (!started) void read();
        started = true;
      },
      update: () => {},
    };
  }

  private fileView(panel: HTMLElement, path: string): LazyView {
    const conversation: ActorId = this.context.view().conversation;
    const title = head(path, 'Loading…');
    const content = el('pre', { class: 'file-content' });
    scrollable(content, path);
    panel.replaceChildren(el('div', { class: 'view-scroll' }, title, content));
    const meta = title.querySelector('.view-meta');
    const say = (text: string): void => {
      if (meta !== null) meta.textContent = text;
    };
    const read = async (): Promise<void> => {
      try {
        const pieces: Uint8Array[] = [];
        let held = 0;
        let size = 0;
        for (let first = true; ; first = false) {
          const next = first ? { kind: 'Some' as const, offset: 0, length: client.MAX_FILE_PIECE } : nextPiece(held, size);
          if (next.kind === 'None') break;
          const piece = await this.context.api.file(conversation, path, next.offset, Math.min(next.length, client.MAX_FILE_PIECE));
          size = piece.size;
          pieces.push(piece.bytes);
          held += piece.bytes.length;
          if (piece.bytes.length === 0) break;
        }
        const bytes = new Uint8Array(held);
        let at = 0;
        for (const piece of pieces) {
          bytes.set(piece, at);
          at += piece.length;
        }
        const shown = showFile(bytes, size);
        if (shown.kind === 'Text') {
          say(`${describeSize(size)}${shown.partial ? ` (first ${describeSize(held)})` : ''}`);
          content.textContent = shown.text;
        } else {
          say(`${describeSize(size)} · Binary`);
          content.hidden = true;
        }
      } catch (cause) {
        say(`Couldn't read: ${message(cause)}`);
        content.hidden = true;
      }
    };
    let started = false;
    return {
      show: () => {
        if (!started) void read();
        started = true;
      },
      update: () => {},
    };
  }
}
