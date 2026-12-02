// The web client's views (design 5.1, 21.4, A2 to A4): the conversation list,
// the graph, and any conversation opened from either, followed live, with its
// program runs as a terminal and its agent's files as a tree. Everything
// shown is a fold over events the session sent, or a read of the workspace as
// it is; the page holds nothing a reload loses except the text being typed,
// and it writes nothing to the workspace. The session is reached through a
// `ClientApi`: over a WebSocket when a server runs it, over messages to a
// Worker when the browser does (7.3).

import type { ActorId, DirectoryState, Priority } from '@fwa/core';
import { ActorId as ActorIdBrand, parseUserCommand } from '@fwa/core';
import { client } from '@fwa/codec';
import { emptyView, foldFrames } from '../pure/view.ts';
import type { ChatItem, ConversationView, ToolCard } from '../pure/view.ts';
import { EMPTY_GRAPH, foldGraph, layoutGraph } from '../pure/graph.ts';
import { describeRunEnd, terminalRuns } from '../pure/terminal.ts';
import { describeSize, entryName, nextPiece, showFile, workspaceOf } from '../pure/files.ts';
import { ApiError } from './api.ts';
import type { ClientApi } from './api.ts';

const RETRY_MS = 1000;
const SVG = 'http://www.w3.org/2000/svg';

type Attributes = { readonly [name: string]: string };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Attributes = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Attributes = {}, ...children: (Node | string)[]): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

export function need<T extends Element>(selector: string, type: { new (): T }): T {
  const found = document.querySelector(selector);
  if (!(found instanceof type)) throw new Error(`the page has no ${selector}`);
  return found;
}

export function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function selectedInAddress(): string | undefined {
  const fragment = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : '');
  return fragment.get('c') ?? undefined;
}

// --- rendering one conversation --------------------------------------------------------------------

/** Text with fenced code shown as code. Nothing is interpreted as markup. */
function prose(text: string): HTMLElement {
  const box = el('div', { class: 'prose' });
  const parts = text.split(/^```[^\n]*$/m);
  parts.forEach((part, index) => {
    const body = index % 2 === 1 ? part.replace(/^\n/, '').replace(/\n$/, '') : part.trim();
    if (body === '') return;
    box.append(index % 2 === 1 ? el('pre', { class: 'code' }, body) : el('p', {}, body));
  });
  return box;
}

function renderCard(card: ToolCard): HTMLElement {
  const box = el('details', { class: `card status-${card.status} origin-${card.origin}` });
  // What needs a reader's eye is shown open; what the agent core did for itself is not.
  if (card.origin !== 'System' && (card.status === 'Failed' || card.status === 'Denied' || card.status === 'OutcomeUnknown' || card.detail.kind === 'Diff')) box.setAttribute('open', '');
  const status = card.status === 'OutcomeUnknown' ? 'outcome unknown' : card.status.toLowerCase();
  const origin = card.origin === 'Code' ? el('span', { class: 'tag' }, 'from code') : card.origin === 'System' ? el('span', { class: 'tag' }, 'by the agent core') : '';
  box.append(el('summary', {}, el('span', { class: 'dot' }), el('span', { class: 'card-title' }, card.title), origin, el('span', { class: 'card-status' }, status)));
  const detail = card.detail;
  switch (detail.kind) {
    case 'Plain':
      if (detail.text !== '') box.append(el('pre', { class: 'plain' }, detail.text));
      break;
    case 'Diff': {
      const diff = el('div', { class: 'diff', role: 'figure', 'aria-label': `Changes to ${detail.path}` });
      for (const line of detail.lines) {
        diff.append(el('div', { class: `diff-line diff-${line.kind}` }, el('span', { class: 'diff-mark' }, line.kind === 'Added' ? '+' : line.kind === 'Removed' ? '−' : ' '), el('span', {}, line.text)));
      }
      box.append(diff);
      break;
    }
    case 'Terminal':
      box.append(el('pre', { class: 'terminal' }, el('span', { class: 'terminal-language' }, detail.language === 'Shell' ? '$ ' : `${detail.language}\n`), detail.source));
      break;
    case 'Todo':
      box.append(renderTodo(detail.items));
      break;
  }
  if (card.output !== '') box.append(el('pre', { class: detail.kind === 'Terminal' ? 'terminal output' : 'output' }, card.output));
  if (card.changed.length > 0) box.append(el('p', { class: 'changed' }, `Changed: ${card.changed.join(', ')}`));
  return box;
}

function renderTodo(items: readonly { readonly text: string; readonly status: string }[]): HTMLElement {
  const list = el('ul', { class: 'todo' });
  for (const item of items) list.append(el('li', { class: `todo-${item.status}` }, el('span', { class: 'todo-mark' }, item.status === 'Done' ? '✓' : item.status === 'InProgress' ? '▸' : '○'), item.text));
  return list;
}

function renderItem(item: ChatItem, open: (conversation: ActorId) => void): HTMLElement {
  switch (item.kind) {
    case 'User':
      return el('article', { class: 'item user' }, el('h3', {}, 'You'), prose(item.text));
    case 'Assistant':
      return el('article', { class: 'item assistant' }, el('h3', {}, 'Agent'), prose(item.text));
    case 'Tool':
      return el('article', { class: 'item tool' }, renderCard(item));
    case 'Notice':
      return el('p', { class: `item notice tone-${item.tone}` }, item.text);
    case 'Link': {
      const button = el('button', { class: 'link', type: 'button' }, item.conversation);
      button.addEventListener('click', () => open(item.conversation));
      return el('p', { class: 'item notice tone-Info' }, `${item.label} `, button, item.text === '' ? '' : ` ${item.text}`);
    }
    case 'Stopped':
      return el('p', { class: `item stopped ${item.completed ? 'completed' : 'not-completed'}` }, item.text);
  }
}

type Showing = 'Conversation' | 'Graph' | 'Files' | 'Terminal';

interface Status {
  readonly text: string;
  readonly problem: boolean;
}

/** What the Files tab holds for the open conversation: the directories read, and which are open. */
interface Tree {
  /** Raised each time the tree is read afresh, so that a late answer to an earlier read is dropped. */
  readonly generation: number;
  readonly listings: Map<string, client.WorkspaceListing>;
  readonly expanded: Set<string>;
  selected: string | undefined;
}

function emptyTree(generation: number): Tree {
  return { generation, listings: new Map(), expanded: new Set(['/', '/workspace']), selected: undefined };
}

// --- the page ----------------------------------------------------------------------------------------

export class Page {
  private readonly api: ClientApi;
  private readonly info: client.SessionInfo;
  private graph: DirectoryState = EMPTY_GRAPH;
  private view: ConversationView;
  private rendered: ChatItem[] = [];
  private selection = new AbortController();
  private pending: client.Frame[] = [];
  private scheduled = false;
  private showing: Showing = 'Conversation';
  private tree: Tree = emptyTree(0);
  /** Whether the graph's follow is running; `start` begins it again once it has ended. */
  private graphFollowed = false;
  /**
   * The status line has two parts: the open conversation's, which its next
   * catch-up clears, and the graph's, which only the graph's own catch-up
   * clears, so that a graph that stopped is not hidden by a conversation that goes on.
   */
  private conversationStatus: Status = { text: '', problem: false };
  private graphStatus: Status = { text: '', problem: false };

  private readonly list = need('#conversations', HTMLElement);
  private readonly items = need('#items', HTMLElement);
  private readonly streaming = need('#streaming', HTMLElement);
  private readonly title = need('#title', HTMLElement);
  private readonly meta = need('#meta', HTMLElement);
  private readonly side = need('#side', HTMLElement);
  private readonly status = need('#status', HTMLElement);
  private readonly composer = need('#composer', HTMLFormElement);
  private readonly input = need('#input', HTMLTextAreaElement);
  private readonly priority = need('#priority', HTMLSelectElement);
  private readonly stopButton = need('#stop', HTMLButtonElement);
  private readonly graphPane = need('#graph', HTMLElement);
  private readonly conversationPane = need('#conversation', HTMLElement);
  private readonly tabConversation = need('#tab-conversation', HTMLButtonElement);
  private readonly tabGraph = need('#tab-graph', HTMLButtonElement);
  private readonly tabFiles = need('#tab-files', HTMLButtonElement);
  private readonly tabTerminal = need('#tab-terminal', HTMLButtonElement);
  private readonly filesPane = need('#files', HTMLElement);
  private readonly treeList = need('#tree', HTMLElement);
  private readonly viewerTitle = need('#viewer-title', HTMLElement);
  private readonly viewerContent = need('#viewer-content', HTMLElement);
  private readonly terminalPane = need('#terminal', HTMLElement);
  private readonly terminalScreen = need('#terminal-screen', HTMLElement);

  constructor(api: ClientApi, info: client.SessionInfo) {
    this.api = api;
    this.info = info;
    this.view = emptyView(info.main);
    const sandbox = info.sandbox.kind === 'Own' ? 'its own sandbox' : `sandbox "${info.sandbox.name}", shared with any other session allocated to it`;
    need('#identity', HTMLElement).textContent = `${info.identity.name} ${info.identity.version} (${info.identity.commit.slice(0, 7)}) on ${info.identity.host}, in ${sandbox}`;

    this.composer.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.send();
    });
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void this.send();
      }
    });
    this.stopButton.addEventListener('click', () => {
      this.api.stop().catch((cause: unknown) => this.say(`Stop was refused: ${message(cause)}`, true));
    });
    this.tabConversation.addEventListener('click', () => this.show('Conversation'));
    this.tabGraph.addEventListener('click', () => this.show('Graph'));
    this.tabFiles.addEventListener('click', () => this.show('Files'));
    this.tabTerminal.addEventListener('click', () => this.show('Terminal'));
    need('#files-refresh', HTMLButtonElement).addEventListener('click', () => this.readTree());
    window.addEventListener('hashchange', () => {
      const wanted = selectedInAddress();
      if (wanted !== undefined && wanted !== this.view.conversation && ActorIdBrand.is(wanted)) this.open(wanted);
    });
  }

  /**
   * Follows the graph and opens the conversation the address names. Called
   * again, after the session refused the page and let it in again, it follows
   * the graph again if that had stopped, and opens the conversation afresh.
   */
  start(): void {
    if (!this.graphFollowed) void this.followGraph();
    const wanted = selectedInAddress();
    this.open(wanted !== undefined && ActorIdBrand.is(wanted) ? wanted : this.info.main);
  }

  /** Says something about the open conversation. */
  private say(text: string, problem: boolean): void {
    this.conversationStatus = { text, problem };
    this.renderStatus();
  }

  private sayGraph(text: string, problem: boolean): void {
    this.graphStatus = { text, problem };
    this.renderStatus();
  }

  private renderStatus(): void {
    const parts = [this.graphStatus, this.conversationStatus].filter((part) => part.text !== '');
    this.status.textContent = parts.map((part) => part.text).join(' ');
    this.status.classList.toggle('problem', parts.some((part) => part.problem));
  }

  private show(what: Showing): void {
    const was = this.showing;
    this.showing = what;
    this.conversationPane.hidden = what !== 'Conversation';
    this.graphPane.hidden = what !== 'Graph';
    this.filesPane.hidden = what !== 'Files';
    this.terminalPane.hidden = what !== 'Terminal';
    this.tabConversation.setAttribute('aria-selected', String(what === 'Conversation'));
    this.tabGraph.setAttribute('aria-selected', String(what === 'Graph'));
    this.tabFiles.setAttribute('aria-selected', String(what === 'Files'));
    this.tabTerminal.setAttribute('aria-selected', String(what === 'Terminal'));
    if (what === 'Graph') this.renderGraph();
    // The files are read when the tab is opened: nothing announces a change to them.
    if (what === 'Files' && was !== 'Files') this.readTree();
    if (what === 'Terminal') this.renderTerminal(true);
    this.renderMeta();
  }

  private async send(): Promise<void> {
    const text = this.input.value;
    if (text.trim() === '') return;
    const priority: Priority = this.priority.value === 'Interrupt' ? 'Interrupt' : this.priority.value === 'Later' ? 'Later' : 'Next';
    try {
      // 30.2: a line "/name args" runs the prompt template of that name; the session expands it and sends it.
      if (parseUserCommand(text).ok) {
        const sent = await this.api.command(text, priority);
        this.say(`/${sent.name} was sent as its template.`, false);
      } else {
        await this.api.send(text, priority);
      }
      this.input.value = '';
      if (this.view.conversation !== this.info.main) this.open(this.info.main);
    } catch (cause) {
      this.say(`The message was not sent: ${message(cause)}`, true);
    }
  }

  // --- the graph, followed for as long as the page is open (A4) ---

  private async followGraph(): Promise<void> {
    this.graphFollowed = true;
    // Aborted only when the graph is found wrong: then nothing more is folded into it.
    const broken = new AbortController();
    try {
      for (;;) {
        try {
          const end = await this.api.follow(
            this.info.directory,
            this.graph.seq,
            (frame) => {
              if (broken.signal.aborted) return;
              if (frame.kind === 'Event' && frame.event.kind === 'Directory') {
                try {
                  this.graph = foldGraph(this.graph, frame.event.event);
                } catch (cause) {
                  // A fault in the client or the server: said, and not folded over.
                  broken.abort();
                  this.sayGraph(`The graph cannot be shown: ${message(cause)}. Reload the page to read it afresh.`, true);
                  return;
                }
                this.scheduleLists();
              } else if (frame.kind === 'CaughtUp') {
                this.sayGraph('', false);
                this.scheduleLists();
              }
            },
            broken.signal,
          );
          if (end.kind === 'Aborted') return;
          this.sayGraph(`The graph's connection was lost (${end.detail}); reconnecting…`, true);
        } catch (cause) {
          this.sayGraph(`The graph cannot be followed: ${message(cause)}`, true);
          if (cause instanceof ApiError && cause.refusal !== 'TooSlow') return;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    } finally {
      this.graphFollowed = false;
    }
  }

  private listsScheduled = false;

  private scheduleLists(): void {
    if (this.listsScheduled) return;
    this.listsScheduled = true;
    requestAnimationFrame(() => {
      this.listsScheduled = false;
      this.renderList();
      this.renderMeta();
      if (this.showing === 'Graph') this.renderGraph();
    });
  }

  private renderList(): void {
    const layout = layoutGraph(this.graph);
    const rows = layout.nodes.map((node) => {
      const button = el(
        'button',
        { type: 'button', class: `conversation state-${node.entry.state}`, 'aria-current': String(node.id === this.view.conversation) },
        el('span', { class: 'conversation-id' }, node.id),
        el('span', { class: 'conversation-role' }, node.entry.conversation === 'Workflow' ? 'workflow' : node.entry.role),
        el('span', { class: 'conversation-state' }, node.entry.state),
      );
      // Set through the style object: the page's policy allows no style written into markup.
      button.style.paddingLeft = `${0.75 + node.column * 1.1}rem`;
      button.addEventListener('click', () => this.open(node.id));
      return el('li', {}, button);
    });
    const directory = el('button', { type: 'button', class: 'conversation', 'aria-current': String(this.view.conversation === this.info.directory) }, el('span', { class: 'conversation-id' }, this.info.directory), el('span', { class: 'conversation-role' }, 'the graph\'s own log'));
    directory.addEventListener('click', () => this.open(this.info.directory));
    this.list.replaceChildren(...rows, el('li', { class: 'apart' }, directory));
  }

  private renderGraph(): void {
    const layout = layoutGraph(this.graph);
    const W = 190;
    const H = 54;
    const GX = 60;
    const GY = 22;
    const x = (column: number): number => 16 + column * (W / 2 + GX);
    const y = (row: number): number => 16 + row * (H + GY);
    const width = Math.max(1, layout.columns) * (W / 2 + GX) + W / 2 + 200;
    const height = Math.max(1, layout.rows) * (H + GY) + 16;
    const at = new Map(layout.nodes.map((node) => [node.id as string, node]));
    const picture = svg('svg', { viewBox: `0 0 ${width} ${height}`, width: String(width), height: String(height), role: 'img', 'aria-label': 'The conversations of this session and the links between them' });

    const others = layout.edges.filter((edge) => !edge.structural);
    for (const edge of layout.edges) {
      const from = at.get(edge.source);
      const to = at.get(edge.target);
      if (from === undefined || to === undefined) continue;
      let path: string;
      if (edge.structural) {
        // Parent to child: down the parent's left edge, then across to the child.
        const parent = edge.link === 'spawned' ? from : to;
        const child = edge.link === 'spawned' ? to : from;
        const px = x(parent.column) + 14;
        path = `M ${px} ${y(parent.row) + H} V ${y(child.row) + H / 2} H ${x(child.column)}`;
      } else {
        const sx = x(from.column) + W;
        const tx = x(to.column) + W;
        const bend = Math.max(sx, tx) + 30 + 14 * (others.indexOf(edge) % 6);
        path = `M ${sx} ${y(from.row) + H / 2} C ${bend} ${y(from.row) + H / 2}, ${bend} ${y(to.row) + H / 2}, ${tx + 6} ${y(to.row) + H / 2}`;
      }
      const line = svg('path', { d: path, class: `edge edge-${edge.link}`, fill: 'none', ...(edge.structural ? {} : { 'marker-end': 'url(#arrow)' }) }, svg('title', {}, `${edge.source} ${edge.link} ${edge.target}${edge.detail === '' ? '' : ` (${edge.detail})`}: event ${edge.event.seq} of ${edge.event.actor}`));
      line.addEventListener('click', () => this.open(edge.event.actor));
      picture.append(line);
    }
    picture.prepend(svg('defs', {}, svg('marker', { id: 'arrow', viewBox: '0 0 8 8', refX: '7', refY: '4', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' }, svg('path', { d: 'M 0 0 L 8 4 L 0 8 z', class: 'arrowhead' }))));
    for (const node of layout.nodes) {
      const group = svg('g', { class: `node state-${node.entry.state} kind-${node.entry.conversation}`, transform: `translate(${x(node.column)} ${y(node.row)})`, tabindex: '0', role: 'button', 'aria-label': `Open ${node.id}` });
      group.append(
        svg('rect', { width: String(W), height: String(H), rx: '6' }),
        svg('text', { x: '10', y: '21', class: 'node-id' }, node.id.length > 24 ? `…${node.id.slice(-23)}` : node.id),
        svg('text', { x: '10', y: '40', class: 'node-role' }, `${node.entry.conversation === 'Workflow' ? 'workflow' : node.entry.role} · ${node.entry.state}`),
        svg('title', {}, node.id),
      );
      const open = (): void => this.open(node.id);
      group.addEventListener('click', open);
      group.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') open();
      });
      picture.append(group);
    }
    const kinds = [...new Set(layout.edges.map((edge) => edge.link))];
    const legend = el('ul', { class: 'legend' }, ...kinds.map((kind) => el('li', {}, el('span', { class: `swatch edge-${kind}` }), kind)));
    this.graphPane.replaceChildren(
      el('p', { class: 'graph-summary' }, 'Select a box to open its conversation, or a line to open the conversation whose event made the link.'),
      legend,
      el('div', { class: 'graph-scroll' }, picture),
    );
  }

  // --- one conversation, followed while it is open ---

  open(conversation: ActorId): void {
    this.selection.abort();
    this.selection = new AbortController();
    this.view = emptyView(conversation);
    this.rendered = [];
    this.pending = [];
    this.items.replaceChildren();
    this.streaming.textContent = '';
    this.terminalScreen.replaceChildren();
    this.tree = emptyTree(this.tree.generation + 1);
    this.treeList.replaceChildren();
    this.viewerTitle.textContent = '';
    this.viewerContent.textContent = '';
    const fragment = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : '');
    if (fragment.get('c') !== conversation) {
      fragment.set('c', conversation);
      history.replaceState(null, '', `${location.pathname}${location.search}#${fragment.toString()}`);
    }
    // The Files and Terminal tabs stay open on the next conversation; the graph gives way to it.
    const showing = this.showing;
    this.showing = 'Conversation';
    this.show(showing === 'Graph' ? 'Conversation' : showing);
    this.renderList();
    this.renderMeta();
    void this.followConversation(conversation, this.selection.signal);
  }

  private async followConversation(conversation: ActorId, signal: AbortSignal): Promise<void> {
    this.say('Loading…', false);
    for (;;) {
      try {
        const end = await this.api.follow(
          conversation,
          this.nextWanted(),
          (frame) => {
            if (signal.aborted) return;
            this.pending.push(frame);
            this.schedule();
          },
          signal,
        );
        if (end.kind === 'Aborted' || signal.aborted) return;
        this.say(`The connection was lost (${end.detail}); reconnecting…`, true);
      } catch (cause) {
        if (signal.aborted) return;
        this.say(`${conversation} cannot be followed: ${message(cause)}`, true);
        if (cause instanceof ApiError && cause.refusal !== 'TooSlow') return;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      if (signal.aborted) return;
    }
  }

  /** The first event not yet held: what is shown, plus what waits to be shown. */
  private nextWanted(): number {
    let next = this.view.next;
    for (const frame of this.pending) if (frame.kind === 'Event') next += 1;
    return next;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  private flush(): void {
    const frames = this.pending;
    this.pending = [];
    const folded = foldFrames(this.view, frames);
    if (!folded.ok) {
      // A fault in the client or the server. Following on would show the conversation wrongly: it stops, and says so.
      this.selection.abort();
      this.say(`${this.view.conversation} cannot be shown: ${folded.error}. Open it again to read it afresh.`, true);
      return;
    }
    this.view = folded.value.view;
    const status = folded.value.status;
    if (status.kind === 'Clear') this.say('', false);
    else if (status.kind === 'Fault') this.say(`A fault in the agent core: ${status.detail}`, true);
    this.render();
  }

  private render(): void {
    const nearEnd = this.conversationPane.scrollHeight - this.conversationPane.scrollTop - this.conversationPane.clientHeight < 160;
    const open = (conversation: ActorId): void => this.open(conversation);
    const items = this.view.items;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === undefined || this.rendered[index] === item) continue;
      const node = renderItem(item, open);
      const existing = this.items.children[index];
      if (existing === undefined) {
        this.items.append(node);
      } else {
        // A card keeps the open or closed state its reader gave it.
        const was = existing.querySelector('details');
        const now = node.querySelector('details');
        if (was !== null && now !== null && was.open) now.open = true;
        existing.replaceWith(node);
      }
    }
    this.rendered = [...items];
    if (this.showing === 'Terminal') this.renderTerminal(false);
    this.streaming.textContent = this.view.streaming;
    this.streaming.hidden = this.view.streaming === '';
    this.renderMeta();
    if (nearEnd) this.conversationPane.scrollTop = this.conversationPane.scrollHeight;
  }

  private renderMeta(): void {
    if (this.showing === 'Graph') {
      this.title.textContent = 'The session graph';
      this.meta.textContent = `${this.graph.conversations.length} conversations, ${this.graph.links.length} links`;
      this.composer.hidden = true;
      this.side.hidden = true;
      return;
    }
    const id = this.view.conversation;
    const entry = this.graph.conversations.find((candidate) => candidate.id === id);
    this.title.textContent = id;
    const tokens = this.view.tokens;
    const parts = [
      entry === undefined ? (id === this.info.directory ? 'the session directory' : '') : `${entry.conversation === 'Workflow' ? 'workflow' : entry.role} · ${entry.state}`,
      this.view.activity === 'Working' ? 'working…' : '',
      tokens.input + tokens.output > 0 ? `${tokens.input} tokens in (${tokens.cacheRead} from cache), ${tokens.output} out` : '',
    ];
    this.meta.textContent = parts.filter((part) => part !== '').join(' — ');
    const isMain = id === this.info.main;
    this.composer.hidden = !isMain || this.showing === 'Files';

    const side: HTMLElement[] = [];
    if (this.view.todo.length > 0) side.push(el('section', {}, el('h2', {}, 'Todo'), renderTodo(this.view.todo)));
    if (this.view.nodes.length > 0) {
      const table = el('table', { class: 'nodes' }, el('thead', {}, el('tr', {}, el('th', {}, 'Node'), el('th', {}, 'State'), el('th', {}, 'Conversation'))));
      const body = el('tbody');
      for (const row of this.view.nodes) {
        const cell = el('td');
        if (row.agent.kind === 'Some') {
          const agent = row.agent.value;
          const button = el('button', { type: 'button', class: 'link' }, agent);
          button.addEventListener('click', () => this.open(agent));
          cell.append(button);
        }
        body.append(el('tr', { class: `node-${row.state}`, title: row.detail }, el('td', {}, row.node), el('td', {}, row.state), cell));
      }
      table.append(body);
      side.push(el('section', {}, el('h2', {}, 'Nodes'), table));
    }
    this.side.replaceChildren(...side);
    this.side.hidden = side.length === 0;
  }

  // --- the terminal: the program runs of the open conversation ---

  private renderTerminal(jump: boolean): void {
    const screen = this.terminalPane;
    const nearEnd = jump || screen.scrollHeight - screen.scrollTop - screen.clientHeight < 160;
    const runs = terminalRuns(this.view);
    if (runs.length === 0) {
      this.terminalScreen.replaceChildren(el('p', { class: 'terminal-empty' }, this.view.next === 0 ? 'Nothing has run yet.' : 'No program has run in this conversation.'));
      return;
    }
    this.terminalScreen.replaceChildren(
      ...runs.map((run) =>
        el(
          'div',
          { class: `run end-${run.end.kind}`, 'data-seq': String(run.seq) },
          el('pre', { class: 'run-source' }, el('span', { class: 'run-prompt' }, run.language === 'Shell' ? '$ ' : `${run.language.toLowerCase()}> `), run.source, run.origin === 'Code' ? el('span', { class: 'run-from' }, '  (from code)') : ''),
          run.output === '' ? '' : el('pre', { class: 'run-output' }, run.output),
          el('div', { class: `run-end end-${run.end.kind}` }, describeRunEnd(run.end)),
        ),
      ),
    );
    if (nearEnd) screen.scrollTop = screen.scrollHeight;
  }

  // --- the files of the open conversation's agent, read-only ---

  /**
   * Reads afresh every directory that is open, and the file that is shown.
   * Answers to an earlier read are dropped, so the file is read again here
   * rather than left waiting for an answer that is no longer taken.
   */
  private readTree(): void {
    const conversation = this.view.conversation;
    const previous = this.tree;
    this.tree = { ...emptyTree(previous.generation + 1), expanded: previous.expanded, selected: previous.selected };
    const workspace = workspaceOf(this.graph, this.info.directory, conversation);
    if (workspace !== 'Read') {
      this.treeList.replaceChildren(el('li', { class: 'tree-note' }, workspace === 'Directory' ? 'The session directory has no workspace.' : 'A workflow has no workspace of its own; open one of its nodes.'));
      return;
    }
    this.treeList.replaceChildren(el('li', { class: 'tree-note' }, 'Reading…'));
    void this.readDirectory(conversation, '/', this.tree.generation);
    if (previous.selected !== undefined) void this.openFile(conversation, previous.selected);
  }

  private async readDirectory(conversation: ActorId, path: string, generation: number): Promise<void> {
    try {
      const listing = await this.api.files(conversation, path);
      if (generation !== this.tree.generation || conversation !== this.view.conversation) return;
      this.tree.listings.set(path, listing);
      this.renderTree();
      for (const entry of listing.entries) {
        if (entry.kind === 'Directory' && this.tree.expanded.has(entry.path) && !this.tree.listings.has(entry.path)) void this.readDirectory(conversation, entry.path, generation);
      }
    } catch (cause) {
      if (generation !== this.tree.generation || conversation !== this.view.conversation) return;
      if (path === '/') {
        // Nothing of the tree is shown yet: the reason takes the place of "Reading…". Refresh reads it again.
        this.treeList.replaceChildren(el('li', { class: 'tree-note' }, `The workspace cannot be read: ${message(cause)}`));
        return;
      }
      // Shown closed, so that opening it reads it again. A directory gone since it was listed needs no more said.
      this.tree.expanded.delete(path);
      this.renderTree();
      if (!(cause instanceof ApiError && cause.refusal === 'NotFound')) this.say(`${path} cannot be read: ${message(cause)}`, true);
    }
  }

  private renderTree(): void {
    const root = this.tree.listings.get('/');
    if (root === undefined) return;
    this.treeList.replaceChildren(...this.treeItems(root));
  }

  private treeItems(listing: client.WorkspaceListing): HTMLElement[] {
    const conversation = this.view.conversation;
    const items = listing.entries.map((entry) => {
      const open = entry.kind === 'Directory' && this.tree.expanded.has(entry.path);
      const button = el(
        'button',
        { type: 'button', class: `entry entry-${entry.kind}`, 'aria-current': String(this.tree.selected === entry.path), title: entry.path },
        el('span', { class: 'entry-mark' }, entry.kind === 'Directory' ? (open ? '▾' : '▸') : ''),
        el('span', { class: 'entry-name' }, entryName(entry.path)),
        entry.kind === 'File' ? el('span', { class: 'entry-size' }, describeSize(entry.size)) : '',
      );
      const item = el('li', { role: 'treeitem', ...(entry.kind === 'Directory' ? { 'aria-expanded': String(open) } : {}) }, button);
      if (entry.kind === 'Directory') {
        button.addEventListener('click', () => {
          if (this.tree.expanded.has(entry.path)) {
            this.tree.expanded.delete(entry.path);
          } else {
            this.tree.expanded.add(entry.path);
            if (!this.tree.listings.has(entry.path)) void this.readDirectory(conversation, entry.path, this.tree.generation);
          }
          this.renderTree();
        });
        const inner = this.tree.listings.get(entry.path);
        if (open && inner !== undefined) item.append(el('ul', { role: 'group' }, ...this.treeItems(inner)));
      } else {
        button.addEventListener('click', () => void this.openFile(conversation, entry.path));
      }
      return item;
    });
    if (!listing.complete) items.push(el('li', { class: 'tree-note' }, `Only the first ${listing.entries.length} entries are shown.`));
    if (listing.entries.length === 0) items.push(el('li', { class: 'tree-note' }, 'Empty.'));
    return items;
  }

  /** Reads one file in pieces, up to what is shown, and shows it as text, read-only. */
  private async openFile(conversation: ActorId, path: string): Promise<void> {
    const generation = this.tree.generation;
    this.tree.selected = path;
    this.renderTree();
    this.viewerTitle.textContent = `${path} — reading…`;
    this.viewerContent.textContent = '';
    try {
      const pieces: Uint8Array[] = [];
      let held = 0;
      let size = 0;
      for (let first = true; ; first = false) {
        const next = first ? { kind: 'Some' as const, offset: 0, length: client.MAX_FILE_PIECE } : nextPiece(held, size);
        if (next.kind === 'None') break;
        const piece = await this.api.file(conversation, path, next.offset, Math.min(next.length, client.MAX_FILE_PIECE));
        if (generation !== this.tree.generation || this.tree.selected !== path) return;
        size = piece.size;
        pieces.push(piece.bytes);
        held += piece.bytes.length;
        // The file shrank while it was read: what was read is what there is.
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
        this.viewerTitle.textContent = `${path} — ${describeSize(size)}${shown.partial ? `, the first ${describeSize(held)} shown` : ''}`;
        this.viewerContent.textContent = shown.text;
      } else {
        this.viewerTitle.textContent = `${path} — ${describeSize(size)}, not text`;
        this.viewerContent.textContent = '';
      }
    } catch (cause) {
      // Only the file shown now may say why it is not: a read of another file, or of an earlier tree, is over.
      if (generation !== this.tree.generation || this.tree.selected !== path) return;
      this.viewerTitle.textContent = `${path} cannot be read: ${message(cause)}`;
    }
  }
}
