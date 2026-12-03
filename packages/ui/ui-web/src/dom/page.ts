// The web client's views (design 5.1, 21.4, A2 to A4): the conversation list,
// the graph, and any conversation opened from either, followed live, with its
// program runs as a terminal and its agent's files as a tree. Everything
// shown is a fold over events the session sent, or a read of the workspace as
// it is; the page holds nothing a reload loses except the text being typed,
// and it writes nothing to the workspace. The session is reached through a
// `ClientApi`: over a WebSocket when a server runs it, over messages to a
// Worker when the browser does (7.3).
//
// The views are built from the design system's components and tokens (DESIGN
// 32.1, 32.2): the tabs, the tree and the graph follow their WAI-ARIA
// patterns, a redraw keeps the focus where it was, and what changes while the
// reader is elsewhere is said through live regions.
//
// 32.3 adds the agent tree in the sidebar, a breadcrumb from the root to the
// open conversation, a jump-to box, an address per conversation and view that
// Back and Forward move through, and the Details, Turns, Logs, Traces and
// Metrics views, each loaded the first time it is opened. Turns, Logs, Traces
// and Metrics are the four parts of one tab, Activity, each with its own
// address.

import type { ActorId, DirectoryState, LinkKind, Priority } from '@fwa/core';
import { ActorId as ActorIdBrand, userLine } from '@fwa/core';
import { client } from '@fwa/codec';
import { Announcer, Breadcrumb, Combobox, GraphView, SplitPane, Tabs, TerminalSurface, TreeView, button, chatMessage, diffBlock, el, emptyState, focusedWithin, iconButton, keepFocus, makeIconButton, notice, scrollable, statusBadge, themeButton, toolCard, turnDivider, visuallyHidden, wireSkipLink, dataTable } from '@fwa/design';
import type { GraphEdge as DrawnEdge, GraphNode as DrawnNode, NoticeTone, TerminalRun as DrawnRun, Tone, Tooltip, TreeNode } from '@fwa/design';
import { changedLine, currentStep, emptyView, foldFrames } from '../pure/view.ts';
import { describeTokens, metaLine } from '../pure/format.ts';
import { markdown } from './markdown.ts';
import type { ChatItem, ConversationView, ToolCard, ToolStatus } from '../pure/view.ts';
import { EMPTY_GRAPH, foldGraph, layoutGraph } from '../pure/graph.ts';
import { agentTree, pathTo } from '../pure/agents.ts';
import type { AgentNode } from '../pure/agents.ts';
import { jumpEntries, matchJump } from '../pure/jump.ts';
import { ACTIVITY_VIEWS, VIEWS, formatRoute, isActivityView, parseRoute, topView } from '../pure/route.ts';
import type { ActivityView, TopView, ViewName } from '../pure/route.ts';
import { describeRunEnd, terminalRuns } from '../pure/terminal.ts';
import type { RunEnd } from '../pure/terminal.ts';
import { describeSize, entryName, nextPiece, showFile, workspaceOf } from '../pure/files.ts';
import { acceptedTypes, attachment, describeAttachment, describeImageLimits, refusedBeforeReading } from '../pure/attachments.ts';
import type { Attachment } from '../pure/attachments.ts';
import { composerAction } from '../pure/composer-key.ts';
import { composerKey } from './composer-key.ts';
import { ApiError } from './api.ts';
import { wireSidebarPanel } from './sidebar-panel.ts';
import { wireStickyBars } from './sticky-bars.ts';
import type { ClientApi } from './api.ts';
import type { LazyView, ViewContext } from './views/context.ts';

const RETRY_MS = 1000;
/** What the status line says while a connection is down: a passing state, the same for the graph and the conversation. */
const RECONNECTING = 'Connection lost. Reconnecting…';
const APP_NAME = 'fun-with-agents';

export function need<T extends Element>(selector: string, type: { new (): T }): T {
  const found = document.querySelector(selector);
  if (!(found instanceof type)) throw new Error(`the page has no ${selector}`);
  return found;
}

export function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * What every host's page does once, before it shows anything: a theme button
 * in each place the page keeps for one, the button that opens the list of
 * agents on a phone, the scroll padding that keeps the focus clear of the bars
 * that stay in view on a phone, and the skip link moving the focus itself, since the
 * page's address holds its own state.
 */
export function preparePage(): void {
  for (const slot of document.querySelectorAll('.theme-slot')) slot.replaceChildren(themeButton());
  wireSidebarPanel();
  wireStickyBars();
  const skip = document.querySelector('.fwa-skip-link');
  if (skip instanceof HTMLAnchorElement) wireSkipLink(skip, 'main');
}

/**
 * Shows the gate (what is needed to open the session, or why it is not open)
 * or the session's views. The skip link leads to the views, so it is there
 * only while they are.
 */
export function showScreen(which: 'Gate' | 'App'): void {
  need('#gate', HTMLElement).hidden = which !== 'Gate';
  need('#app', HTMLElement).hidden = which !== 'App';
  const skip = document.querySelector('.fwa-skip-link');
  if (skip instanceof HTMLElement) skip.hidden = which !== 'App';
  if (which === 'Gate') document.title = APP_NAME;
}

// --- tones: the status of a thing, said in words and repeated by colour -----------------------------

/** The tone of a conversation's or a node's state. States are the agents' own words, so they are matched loosely. */
function stateTone(state: string): Tone {
  if (/fail|denied|cancel|error/i.test(state)) return 'danger';
  if (/complete|succe|done/i.test(state)) return 'success';
  if (/unknown|retry/i.test(state)) return 'warning';
  if (/run|work|start|prepar/i.test(state)) return 'running';
  return 'neutral';
}

function toolTone(status: ToolStatus): Tone {
  switch (status) {
    case 'Proposed':
      return 'neutral';
    case 'Running':
      return 'running';
    case 'Succeeded':
      // Colour is kept for what needs the reader: a call that went as asked is quiet.
      return 'neutral';
    case 'Failed':
    case 'Denied':
      return 'danger';
    case 'OutcomeUnknown':
      return 'warning';
  }
}

function runTone(end: RunEnd): DrawnRun['tone'] {
  switch (end.kind) {
    case 'Running':
      return 'neutral';
    case 'Succeeded':
      return 'success';
    case 'Failed':
    case 'Denied':
      return 'danger';
    case 'OutcomeUnknown':
      return 'warning';
  }
}

/** The design system's kinds of line, by the links they draw. */
function edgeKind(link: LinkKind): string {
  switch (link) {
    case 'spawned':
    case 'node_of':
      return 'structural';
    case 'data':
      return 'data';
    case 'mail':
      return 'mail';
    case 'workspace_base':
      return 'workspace';
    case 'reviewed':
    case 'reported':
      return 'review';
    case 'continued_as':
    case 'forked_from':
      return 'lineage';
  }
}

// --- rendering one conversation --------------------------------------------------------------------

/** A block of text a reader may need to scroll, reachable by the keyboard while it does. */
function scrolled(text: string, className: string, label: string): HTMLPreElement {
  const pre = el('pre', { class: className }, text);
  scrollable(pre, label);
  return pre;
}

/** The reader's own words, as typed: nothing in them is read as Markdown. */
function typed(text: string): HTMLElement {
  return el('div', { class: 'fwa-prose' }, el('p', {}, text));
}

const CARD_ORIGINS: { readonly [origin in ToolCard['origin']]: 'model' | 'code' | 'system' } = { Model: 'model', Code: 'code', System: 'system' };

function renderCard(card: ToolCard): HTMLDetailsElement {
  const body: Node[] = [];
  const detail = card.detail;
  switch (detail.kind) {
    case 'Plain':
      if (detail.text !== '') body.push(scrolled(detail.text, 'fwa-code', `What ${card.title} was given`));
      break;
    case 'Diff':
      body.push(diffBlock(detail.path, detail.lines));
      break;
    case 'Terminal': {
      const language = detail.language === 'Shell' ? 'shell' : detail.language;
      const source = el('pre', { class: 'fwa-code fwa-code--terminal' }, el('span', { class: 'fwa-terminal-prompt', 'aria-hidden': 'true' }, detail.language === 'Shell' ? '$ ' : `${detail.language}\n`), visuallyHidden(`${language} program: `), detail.source);
      scrollable(source, `The ${language} program`);
      body.push(source);
      break;
    }
    case 'Todo':
      body.push(renderTodo(detail.items));
      break;
  }
  if (card.output !== '') body.push(scrolled(card.output, detail.kind === 'Terminal' ? 'fwa-code fwa-code--terminal fwa-code--output' : 'fwa-code', `What ${card.title} wrote`));
  const changed = changedLine(card);
  if (changed !== '') body.push(el('p', { class: 'fwa-card-note' }, changed));
  // What needs a reader's eye is shown open; what the agent core did for itself is not.
  const open = card.origin !== 'System' && (card.status === 'Failed' || card.status === 'Denied' || card.status === 'OutcomeUnknown' || card.detail.kind === 'Diff');
  const status = card.status === 'OutcomeUnknown' ? 'outcome unknown' : card.status.toLowerCase();
  return toolCard({ title: card.title, subject: card.subject, status: { text: status, tone: toolTone(card.status) }, origin: CARD_ORIGINS[card.origin], open, body, attributes: { 'data-status': card.status } });
}

const TODO_WORDS: { readonly [status: string]: { readonly mark: string; readonly said: string } } = {
  Done: { mark: '✓', said: 'done' },
  InProgress: { mark: '▸', said: 'in progress' },
  Pending: { mark: '○', said: 'not started' },
};

function renderTodo(items: readonly { readonly text: string; readonly status: string }[]): HTMLElement {
  const list = el('ul', { class: 'todo' });
  for (const item of items) {
    const words = TODO_WORDS[item.status] ?? { mark: '○', said: item.status };
    // The mark is drawn for the eye and the state said in words (A9).
    list.append(el('li', { class: `todo-${item.status}` }, el('span', { class: 'todo-mark', 'aria-hidden': 'true' }, words.mark), visuallyHidden(`${words.said}: `), item.text));
  }
  return list;
}

const NOTICE_TONES: { readonly [tone in Extract<ChatItem, { kind: 'Notice' }>['tone']]: NoticeTone } = { Info: 'info', Warning: 'warning', Error: 'error' };

/** What an item can do in the page: open another conversation, or put the last message back in the composer. */
interface ItemActions {
  readonly open: (conversation: ActorId) => void;
  readonly sendAgain: () => void;
}

function withClass<T extends HTMLElement>(node: T, ...classes: string[]): T {
  node.classList.add(...classes);
  return node;
}

function renderItem(item: ChatItem, actions: ItemActions): HTMLElement {
  switch (item.kind) {
    case 'User':
      return withClass(chatMessage('user', [typed(item.text), item.images === 0 ? '' : el('p', { class: 'item-images' }, item.images === 1 ? 'With 1 image.' : `With ${item.images} images.`)]), 'item', 'user');
    case 'Assistant':
      return withClass(chatMessage('agent', [markdown(item.text)]), 'item', 'assistant');
    case 'Tool':
      return el('article', { class: 'item tool' }, renderCard(item));
    case 'Turn': {
      // A snapshot that went as asked is housekeeping, said in the divider; one that did not is a card to read.
      const status = item.card.status;
      if (status === 'Failed' || status === 'Denied' || status === 'OutcomeUnknown') return el('article', { class: 'item tool' }, renderCard(item.card));
      return withClass(turnDivider(`${item.label} · ${status === 'Succeeded' ? 'snapshot kept' : 'keeping a snapshot'}`), 'item', 'turn');
    }
    case 'Notice':
      return withClass(
        notice(item.text, {
          tone: NOTICE_TONES[item.tone],
          ...(item.more === '' ? {} : { more: { summary: 'Details', text: item.more } }),
          ...(item.retry ? { action: { label: 'Send again', onClick: actions.sendAgain } } : {}),
        }),
        'item',
        'notice',
      );
    case 'Link':
      return withClass(notice([`${item.label} `, button(el('span', { class: 'fwa-id' }, item.conversation), { variant: 'link', onClick: () => actions.open(item.conversation) }), item.text === '' ? '' : ` ${item.text}`], { tone: 'info' }), 'item', 'notice');
    case 'Stopped':
      return el('p', { class: `fwa-divider item stopped ${item.completed ? 'completed' : 'not-completed'}` }, el('span', { class: 'fwa-divider-text' }, item.text));
  }
}

/** The controls of an element, in order, for giving the focus back to the same one after a redraw. */
function controls(root: Element): Element[] {
  return [...root.querySelectorAll('button, summary, a[href], [tabindex]')];
}

type Showing = ViewName;

/** The tabs of the first row. */
const TOP_TAB_IDS: { readonly [view in TopView]: string } = {
  Conversation: 'tab-conversation',
  Details: 'tab-details',
  Graph: 'tab-graph',
  Files: 'tab-files',
  Terminal: 'tab-terminal',
  Activity: 'tab-activity',
};

/** The tabs inside the Activity tab. */
const ACTIVITY_TAB_IDS: { readonly [view in ActivityView]: string } = {
  Turns: 'tab-turns',
  Logs: 'tab-logs',
  Traces: 'tab-traces',
  Metrics: 'tab-metrics',
};

/** The views of one conversation, which stay open when another is opened; the others are of the whole session. */
const OF_A_CONVERSATION: readonly Showing[] = ['Conversation', 'Details', 'Files', 'Terminal'];

/** The views loaded the first time they are opened (32.3): the page starts without them. */
type Lazy = 'Details' | 'Turns' | 'Logs' | 'Traces' | 'Metrics';

function lazyName(view: Showing): Lazy | undefined {
  return view === 'Details' || view === 'Turns' || view === 'Logs' || view === 'Traces' || view === 'Metrics' ? view : undefined;
}

const SESSION_TITLES: { readonly [view in Showing]?: string } = { Graph: 'The session graph', Turns: "The main agent's turns", Logs: "The session's logs", Traces: "The session's traces", Metrics: "The session's metrics" };

/** The most matches the jump-to box lists. */
const JUMP_MATCHES = 12;

interface Status {
  readonly text: string;
  /** A fault, said in the danger colour and at once; else a passing state, such as waiting for the connection. */
  readonly problem: boolean;
}

/**
 * Lets a button be used or not, with the reason in its name while it cannot.
 * It stays in the tab order (`aria-disabled`, not `disabled`), so that its
 * tooltip can say why.
 */
function setUsable(control: HTMLButtonElement, tip: Tooltip, usable: boolean, name: string): void {
  if (usable) control.removeAttribute('aria-disabled');
  else control.setAttribute('aria-disabled', 'true');
  if (tip.element.textContent !== name) tip.setText(name);
}

/** What the Files tab holds for the open conversation: the directories read, and which are open. */
interface Tree {
  /** Raised each time the tree is read afresh, so that a late answer to an earlier read is dropped. */
  readonly generation: number;
  readonly listings: Map<string, client.WorkspaceListing>;
  readonly expanded: Set<string>;
  selected: string | undefined;
}

/** The folder the agent works in, listed first and open. */
const WORKSPACE = '/workspace';

function emptyTree(generation: number): Tree {
  return { generation, listings: new Map(), expanded: new Set(['/', WORKSPACE]), selected: undefined };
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
  /** Whether the open conversation has caught up once, after which what it adds is read out. */
  private live = false;
  private sending = false;
  /** Whether the open conversation's connection is up; while it is not, nothing can be sent. */
  private connected = true;
  /** The images waiting to go with the next message, in the order attached, each with the address of its thumbnail. */
  private attached: { readonly image: Attachment; readonly thumbnail: string }[] = [];
  private nextAttachment = 1;
  /** The paths of the directories in the tree as last drawn, so that choosing one opens it. */
  private directories = new Set<string>();
  /** The conversation whose event made each line of the graph, by the line's id. */
  private edgeActors = new Map<string, ActorId>();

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
  private readonly sendButton = need('#composer button[type="submit"]', HTMLButtonElement);
  private readonly attachButton = need('#attach', HTMLButtonElement);
  private readonly attachInput = need('#attach-input', HTMLInputElement);
  private readonly attachProblem = need('#attach-problem', HTMLElement);
  private readonly attachList = need('#attachments', HTMLElement);
  private readonly graphPane = need('#graph', HTMLElement);
  private readonly conversationPane = need('#conversation', HTMLElement);
  private readonly filesPane = need('#files', HTMLElement);
  private readonly treeBox = need('#tree', HTMLElement);
  private readonly viewer = need('#viewer', HTMLElement);
  private readonly viewerTitle = need('#viewer-title', HTMLElement);
  private readonly viewerContent = need('#viewer-content', HTMLElement);
  private readonly viewerEmpty = need('#viewer-empty', HTMLElement);
  private readonly terminalPane = need('#terminal', HTMLElement);
  private readonly working = need('#working', HTMLElement);
  private readonly workingStep = el('span', { class: 'working-step' });
  private readonly composerNote = need('#composer-note', HTMLElement);
  /** Shown in place of the conversation while the main agent's has nothing in it. */
  private readonly empty: HTMLElement;
  private readonly sendTip: Tooltip;
  private readonly stopTip: Tooltip;
  private readonly tabs: Tabs;
  private readonly activityTabs: Tabs;
  /** The part of the Activity tab last shown, which choosing the tab shows again. */
  private activity: ActivityView = ACTIVITY_VIEWS[0];
  private readonly announcer = new Announcer();
  private readonly graphView: GraphView;
  private readonly legend = el('ul', { class: 'legend', 'aria-label': 'What the lines are' });
  private readonly treeView: TreeView;
  private readonly terminal: TerminalSurface;
  /** The agent tree in the sidebar (32.3): every branch open but those the reader closed. */
  private readonly agents: TreeView;
  private readonly closedAgents = new Set<string>();
  private readonly breadcrumb: Breadcrumb;
  private readonly jump: Combobox;
  private readonly panes: { readonly [view in Lazy]: HTMLElement };
  /** The views loaded so far, and those on their way. */
  private readonly lazy = new Map<Lazy, LazyView>();
  private readonly loading = new Set<Lazy>();
  /** The user's terminals (32.5), loaded the first time the Terminal view opens. */
  private userTerminals: Promise<{ readonly show: () => void }> | undefined;

  /**
   * `suggestion`: a first message the empty conversation offers to send, for
   * a page whose visitor may not know what to ask (the demo).
   */
  constructor(api: ClientApi, info: client.SessionInfo, options: { readonly suggestion?: string } = {}) {
    this.api = api;
    this.info = info;
    const suggestion = options.suggestion;
    this.empty = emptyState({
      title: 'No messages yet.',
      body: 'Ask the agent to write, run or change code in its sandbox.',
      ...(suggestion === undefined ? {} : { action: { label: suggestion.replace(/\.$/, ''), attributes: { id: 'suggestion' }, onClick: () => this.sendText(suggestion) } }),
      attributes: { id: 'empty' },
    });
    this.empty.hidden = true;
    this.items.before(this.empty);
    this.view = emptyView(info.main);
    const sandbox = info.sandbox.kind === 'Own' ? 'its own sandbox' : `sandbox "${info.sandbox.name}", shared with any other session allocated to it`;
    need('#identity', HTMLElement).textContent = `${info.identity.name} ${info.identity.version} (${info.identity.commit.slice(0, 7)}) on ${info.identity.host}, in ${sandbox}`;
    document.body.append(this.announcer.element);

    this.tabs = new Tabs(need('#main > [role="tablist"]', HTMLElement), {
      onSelect: (id) => {
        // Each view has an address of its own: choosing a tab is a step Back returns from.
        const top = VIEWS.map(topView).find((view) => TOP_TAB_IDS[view] === id);
        const chosen = top === 'Activity' ? this.activity : top;
        if (chosen !== undefined && chosen !== this.showing) this.choose(chosen);
      },
    });
    this.activityTabs = new Tabs(need('#activity > [role="tablist"]', HTMLElement), {
      onSelect: (id) => {
        const chosen = ACTIVITY_VIEWS.find((view) => ACTIVITY_TAB_IDS[view] === id);
        if (chosen !== undefined && chosen !== this.showing) this.choose(chosen);
      },
    });
    this.panes = { Details: need('#details', HTMLElement), Turns: need('#turns', HTMLElement), Logs: need('#logs', HTMLElement), Traces: need('#traces', HTMLElement), Metrics: need('#metrics', HTMLElement) };

    this.agents = new TreeView({
      label: 'Agents',
      classes: { row: 'conversation', label: 'conversation-id', meta: 'conversation-meta' },
      onActivate: (id) => {
        if (!ActorIdBrand.is(id)) return;
        this.navigate(id, OF_A_CONVERSATION.includes(this.showing) ? this.showing : 'Conversation', true);
      },
      onToggle: (id, expand) => {
        if (expand) this.closedAgents.delete(id);
        else this.closedAgents.add(id);
        this.renderList();
      },
    });
    need('#conversations', HTMLElement).replaceChildren(this.agents.element);
    this.breadcrumb = new Breadcrumb({
      onOpen: (id) => {
        if (ActorIdBrand.is(id)) this.navigate(id, OF_A_CONVERSATION.includes(this.showing) ? this.showing : 'Conversation', true);
      },
    });
    need('#trail', HTMLElement).replaceChildren(this.breadcrumb.element);
    this.jump = new Combobox({
      label: 'Jump to',
      description: 'Type to find an agent, a workflow or a file.',
      search: (text) => matchJump(this.jumpEntries(), text, JUMP_MATCHES).map((entry) => ({ id: entry.id, label: entry.label, detail: entry.detail })),
      onChoose: (id) => {
        const entry = this.jumpEntries().find((candidate) => candidate.id === id);
        if (entry === undefined) return;
        this.navigate(entry.conversation, entry.view, true);
        if (entry.kind === 'File') {
          // The directories down to the file are opened and read, and the file shown.
          for (let at = entry.path.indexOf('/', 1); at > 0; at = entry.path.indexOf('/', at + 1)) this.tree.expanded.add(entry.path.slice(0, at));
          this.readTree();
          void this.openFile(entry.conversation, entry.path);
        }
      },
    });
    need('#jump', HTMLElement).replaceChildren(this.jump.element);

    this.graphView = new GraphView({
      label: 'The conversations of this session',
      onOpenNode: (id) => this.openFrom(id),
      onOpenEdge: (id) => {
        const actor = this.edgeActors.get(id);
        if (actor !== undefined) this.openFrom(actor);
      },
      linksLabel: 'The links, as a list',
    });
    this.graphPane.replaceChildren(
      el('p', { class: 'graph-summary' }, 'Choose a box to open its conversation, or a line, or a link in the list under the drawing, to open the conversation whose event made the link. The arrow keys move between the boxes.'),
      this.legend,
      this.graphView.element,
    );

    this.treeView = new TreeView({
      label: 'Files of the workspace',
      classes: { row: 'entry', label: 'entry-name', meta: 'entry-size' },
      onActivate: (id) => {
        if (this.directories.has(id)) this.toggleDirectory(id, !this.tree.expanded.has(id));
        else void this.openFile(this.view.conversation, id);
      },
      onToggle: (id, expand) => this.toggleDirectory(id, expand),
    });
    this.terminal = new TerminalSurface('Program runs', { run: 'run', source: 'run-source', output: 'run-output', end: 'run-end' }, need('#terminal-screen', HTMLElement));
    // The list and the file side by side, the list's share moved with the separator (DESIGN 32.1).
    const files = need('#files', HTMLElement);
    files.append(new SplitPane({ first: need('#files-tree', HTMLElement), second: this.viewer, label: 'Resize the file list', direction: 'horizontal', initial: 30, min: 15, max: 70 }).element);
    scrollable(this.viewer, 'The file shown');
    scrollable(this.side, 'Todo and nodes');

    this.composer.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.send();
    });
    this.input.addEventListener('keydown', (event) => {
      if (composerAction(composerKey(event)) === 'Send') {
        event.preventDefault();
        void this.send();
      }
    });
    // PJ3: images go with a message, from the file picker or pasted into the message.
    this.attachInput.accept = acceptedTypes(info.images);
    need('#attach-help', HTMLElement).textContent = describeImageLimits(info.images);
    // The composer's buttons are icons, each named by its tooltip.
    makeIconButton(this.attachButton, 'attach', 'Attach images');
    this.stopTip = makeIconButton(this.stopButton, 'stop', 'Stop');
    this.sendTip = makeIconButton(this.sendButton, 'send', 'Send');
    this.working.replaceChildren(statusBadge('Working', 'running'), ' ', this.workingStep);
    this.input.placeholder = 'Ask the agent to do something';
    makeIconButton(need('#files-refresh', HTMLButtonElement), 'refresh', 'Read the files again');
    this.attachButton.addEventListener('click', () => this.attachInput.click());
    this.attachInput.addEventListener('change', () => {
      const files = [...(this.attachInput.files ?? [])];
      // Emptied, so that choosing the same file again is a change.
      this.attachInput.value = '';
      void this.attach(files);
    });
    this.input.addEventListener('paste', (event) => {
      const files = [...(event.clipboardData?.files ?? [])];
      // Pasted text goes into the message as usual; pasted files are attached.
      if (files.length > 0) void this.attach(files);
    });
    this.stopButton.addEventListener('click', () => {
      if (this.stopButton.getAttribute('aria-disabled') === 'true') return;
      this.api.stop().then(
        () => this.announcer.say('Stop requested.', 'polite'),
        (cause: unknown) => this.say(`Stop was refused: ${message(cause)}`, true),
      );
    });
    need('#files-refresh', HTMLButtonElement).addEventListener('click', () => this.readTree());
    // Back, Forward, and an address typed or followed: the page shows what it names, with the focus on its title.
    const followAddress = (): void => {
      const route = this.addressed();
      if (route.conversation === this.view.conversation && route.view === this.showing) return;
      this.apply(route.conversation, route.view);
      this.title.focus();
    };
    window.addEventListener('popstate', followAddress);
    window.addEventListener('hashchange', followAddress);
  }

  /**
   * Follows the graph and opens the conversation and view the address names.
   * Called again, after the session refused the page and let it in again, it
   * follows the graph again if that had stopped, and opens the conversation afresh.
   */
  start(): void {
    if (!this.graphFollowed) void this.followGraph();
    const route = this.addressed();
    this.open(route.conversation, route.view);
  }

  /** What the address names; a conversation it does not name, or names wrongly, is the main agent's. */
  private addressed(): { readonly conversation: ActorId; readonly view: Showing } {
    const route = parseRoute(location.hash);
    const wanted = route.conversation;
    return { conversation: wanted !== undefined && ActorIdBrand.is(wanted) ? wanted : this.info.main, view: route.view };
  }

  /**
   * Opens a conversation in one of its views as a step of the browser's
   * history (32.3, UI6), so that Back returns to what was shown before. When
   * the reader chose it in a view that gives way to it, the focus goes to its title.
   */
  private navigate(conversation: ActorId, view: Showing, focusTitle: boolean): void {
    const fragment = formatRoute({ conversation, view });
    if (location.hash !== fragment) history.pushState(null, '', `${location.pathname}${location.search}${fragment}`);
    // A conversation chosen again is read afresh, as opening it always has been.
    this.open(conversation, view);
    if (focusTitle) this.title.focus();
  }

  /** A tab chosen: another view of the same conversation, as a step of the history. */
  private choose(view: Showing): void {
    const fragment = formatRoute({ conversation: this.view.conversation, view });
    if (location.hash !== fragment) history.pushState(null, '', `${location.pathname}${location.search}${fragment}`);
    this.show(view);
  }

  private apply(conversation: ActorId, view: Showing): void {
    if (conversation !== this.view.conversation) this.open(conversation, view);
    else this.show(view);
  }

  /** The things the jump-to box can open, the files of the Files view among them. */
  private jumpEntries(): ReturnType<typeof jumpEntries> {
    const paths: string[] = [];
    for (const listing of this.tree.listings.values()) for (const entry of listing.entries) if (entry.kind === 'File') paths.push(entry.path);
    return jumpEntries(this.graph, this.info.directory, { conversation: this.view.conversation, paths });
  }

  /** What a view loaded on first use is given. */
  private context(): ViewContext {
    return {
      api: this.api,
      info: this.info,
      announcer: this.announcer,
      graph: () => this.graph,
      view: () => this.view,
      open: (conversation, view) => this.navigate(conversation, view, true),
      say: (text, problem) => this.say(text, problem),
    };
  }

  /** Loads a view the first time it is shown, and shows it once it is there, if it is still wanted. */
  private showLazy(name: Lazy): void {
    const loaded = this.lazy.get(name);
    if (loaded !== undefined) {
      loaded.show();
      return;
    }
    if (this.loading.has(name)) return;
    this.loading.add(name);
    const pane = this.panes[name];
    pane.replaceChildren(el('p', { class: 'details-note' }, 'Loading the view…'));
    this.loadView(name, pane).then(
      (view) => {
        this.loading.delete(name);
        this.lazy.set(name, view);
        if (this.showing === name) view.show();
      },
      (cause: unknown) => {
        this.loading.delete(name);
        pane.replaceChildren(el('p', { class: 'details-note view-problem' }, `The ${name} view cannot be loaded: ${message(cause)}`));
      },
    );
  }

  private async loadView(name: Lazy, pane: HTMLElement): Promise<LazyView> {
    const context = this.context();
    switch (name) {
      case 'Details':
        return new (await import('./views/details.ts')).DetailsView(context, pane);
      case 'Turns':
        return new (await import('./views/turns.ts')).TurnsView(context, pane);
      case 'Logs':
      case 'Traces':
      case 'Metrics':
        return new (await import('./views/signals.ts')).SignalsView(context, pane, name);
    }
  }

  /** Builds the user's terminals around the agent's runs, the first time, and reads their log each time the view opens. */
  private showUserTerminals(): void {
    this.userTerminals ??= import('./views/user-terminals.ts').then((loaded) => new loaded.UserTerminals(this.api, this.announcer, this.terminalPane));
    this.userTerminals.then(
      (terminals) => terminals.show(),
      (cause: unknown) => this.say(`The terminals cannot be loaded: ${message(cause)}`, true),
    );
  }

  /** Says something about the open conversation. */
  private say(text: string, problem: boolean): void {
    if (problem && text !== '' && text !== this.conversationStatus.text) this.announcer.say(text, 'assertive');
    this.conversationStatus = { text, problem };
    this.renderStatus();
  }

  private sayGraph(text: string, problem: boolean): void {
    if (problem && text !== '' && text !== this.graphStatus.text) this.announcer.say(text, 'assertive');
    this.graphStatus = { text, problem };
    this.renderStatus();
  }

  /**
   * Send waits for the connection, and Stop for a turn to stop; while it cannot
   * be used, each says why in its name (32.1). A running turn is shown under
   * the conversation, in words.
   */
  private renderControls(): void {
    setUsable(this.sendButton, this.sendTip, this.connected && !this.sending, this.connected ? 'Send' : 'Send: not while the connection is lost');
    const working = this.view.activity === 'Working';
    setUsable(this.stopButton, this.stopTip, working, working ? 'Stop' : 'Stop: no turn is running');
    this.stopButton.classList.toggle('fwa-button--danger', working);
    this.working.hidden = !working;
    const step = currentStep(this.view);
    if (this.workingStep.textContent !== step) this.workingStep.textContent = step;
  }

  /** The empty state, while the main agent's conversation has caught up and holds nothing. */
  private renderEmpty(): void {
    this.empty.hidden = !(this.live && this.view.conversation === this.info.main && this.view.items.length === 0 && this.view.streaming === '' && this.view.activity !== 'Working');
  }

  /** Puts the last message the reader sent back in the composer, to be sent again as it is or changed. */
  private sendAgain(): void {
    const last = this.view.items.findLast((item) => item.kind === 'User');
    if (last !== undefined && last.kind === 'User') this.input.value = last.text;
    this.input.focus();
  }

  /** Sends a message offered to the reader, as if typed. */
  private sendText(text: string): void {
    this.input.value = text;
    // The button that sent it goes with the empty state: the focus waits in the composer for the next message.
    this.input.focus();
    void this.send();
  }

  private renderStatus(): void {
    const parts = [this.graphStatus, this.conversationStatus].filter((part) => part.text !== '');
    this.status.textContent = [...new Set(parts.map((part) => part.text))].join(' ');
    this.status.classList.toggle('problem', parts.some((part) => part.problem));
  }

  private show(what: Showing): void {
    const was = this.showing;
    this.showing = what;
    this.tabs.select(TOP_TAB_IDS[topView(what)]);
    if (isActivityView(what)) {
      this.activity = what;
      this.activityTabs.select(ACTIVITY_TAB_IDS[what]);
    }
    if (what === 'Graph') this.renderGraph();
    // The files are read when the tab is opened: nothing announces a change to them.
    if (what === 'Files' && was !== 'Files') this.readTree();
    if (what === 'Terminal') {
      this.renderTerminal(true);
      this.showUserTerminals();
    }
    const lazy = lazyName(what);
    if (lazy !== undefined && was !== what) this.showLazy(lazy);
    this.renderMeta();
  }

  /** Says why something the user gave the composer was refused, beside it; an empty text clears it. */
  private attachSays(text: string): void {
    this.attachProblem.textContent = text;
  }

  /**
   * Attaches the images among `files` that the session's limits and the
   * connection allow, in order, and says why each other one was refused.
   */
  private async attach(files: readonly File[]): Promise<void> {
    const limits = this.info.images;
    const refusals: string[] = [];
    const added: string[] = [];
    for (const file of files) {
      const early = refusedBeforeReading(file.name, file.size, limits, this.attached.length);
      if (!early.ok) {
        refusals.push(early.error);
        continue;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const taken = attachment(this.nextAttachment, file.name, bytes, limits);
      if (!taken.ok) {
        refusals.push(taken.error);
        continue;
      }
      const fits = this.api.fits(this.input.value, [...this.attached.map((entry) => entry.image.bytes), taken.value.bytes]);
      if (!fits.ok) {
        refusals.push(`${file.name} was not attached: ${fits.error}.`);
        continue;
      }
      this.nextAttachment += 1;
      this.attached.push({ image: taken.value, thumbnail: URL.createObjectURL(new Blob([bytes], { type: taken.value.mediaType })) });
      added.push(file.name);
    }
    this.renderAttachments();
    this.attachSays(refusals.join(' '));
    if (added.length > 0) this.announcer.say(`${added.join(', ')} attached.`, 'polite');
  }

  private renderAttachments(): void {
    this.attachList.hidden = this.attached.length === 0;
    this.attachList.replaceChildren(
      ...this.attached.map(({ image, thumbnail }) =>
        el(
          'li',
          { class: 'attachment' },
          // The name beside it says what it is: the thumbnail adds nothing a screen reader needs.
          el('img', { src: thumbnail, alt: '' }),
          el('span', { class: 'attachment-name' }, describeAttachment(image)),
          iconButton('close', `Remove ${image.name}`, { attributes: { 'data-attachment': String(image.id) }, onClick: () => this.detach(image.id) }),
        ),
      ),
    );
  }

  /** Removes one attached image. The focus goes to the next one's remove button, or the one before, or the attach button. */
  private detach(id: number): void {
    const at = this.attached.findIndex((entry) => entry.image.id === id);
    const removed = this.attached[at];
    if (removed === undefined) return;
    URL.revokeObjectURL(removed.thumbnail);
    this.attached.splice(at, 1);
    this.renderAttachments();
    this.attachSays('');
    const next = this.attached[at] ?? this.attached[at - 1];
    const target = next === undefined ? this.attachButton : this.attachList.querySelector(`[data-attachment="${next.image.id}"]`);
    if (target instanceof HTMLElement) target.focus();
    this.announcer.say(`${removed.image.name} removed.`, 'polite');
  }

  private clearAttachments(): void {
    for (const entry of this.attached) URL.revokeObjectURL(entry.thumbnail);
    this.attached = [];
    this.renderAttachments();
  }

  private async send(): Promise<void> {
    if (this.sending) return;
    if (!this.connected) {
      this.announcer.say('Not sent: the connection is lost. The message is kept until it is back.', 'polite');
      return;
    }
    const text = this.input.value;
    if (text.trim() === '') {
      if (this.attached.length > 0) this.attachSays('Write a message to go with the images: a message needs text.');
      return;
    }
    const priority: Priority = this.priority.value === 'Interrupt' ? 'Interrupt' : this.priority.value === 'Later' ? 'Later' : 'Next';
    // 30.2: a line "/name args" runs the prompt template of that name; the session expands it and sends it.
    // A line starting `//` is text with one `/` removed.
    const line = userLine(text);
    if (line.kind === 'Command' && this.attached.length > 0) {
      this.attachSays('A command cannot carry images: remove them, or send them with a message that is not a command.');
      return;
    }
    // One message at a time: a second press while the first is on its way does nothing (A11).
    this.sending = true;
    this.renderControls();
    try {
      if (line.kind === 'Command') {
        const sent = await this.api.command(text, priority);
        this.say(`/${sent.name} was sent as its template.`, false);
      } else {
        await this.api.send(line.text, this.attached.map((entry) => entry.image.bytes), priority);
      }
      this.input.value = '';
      this.clearAttachments();
      this.attachSays('');
      this.announcer.say('Message sent.', 'polite');
      if (this.view.conversation !== this.info.main) this.navigate(this.info.main, 'Conversation', false);
    } catch (cause) {
      this.say(`The message was not sent: ${message(cause)}`, true);
    } finally {
      this.sending = false;
      this.renderControls();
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
          // A passing state, not a fault: said once, politely, and without the socket's code.
          if (this.graphStatus.text === '' && this.conversationStatus.text !== RECONNECTING) this.announcer.say(RECONNECTING, 'polite');
          this.sayGraph(RECONNECTING, false);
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
      this.updateLazy();
    });
  }

  /** The view loaded on first use that is shown, if one is, draws what changed. */
  private updateLazy(): void {
    const name = lazyName(this.showing);
    if (name !== undefined) this.lazy.get(name)?.update();
  }

  /** The agent tree (32.3, UI4): each agent under the one that started it, the one open chosen, the graph's own log last. */
  private renderList(): void {
    const open = this.view.conversation;
    const node = (agent: AgentNode): TreeNode => {
      const role = agent.entry.conversation === 'Workflow' ? 'workflow' : agent.entry.role;
      const children = agent.children.map(node);
      return {
        id: agent.id,
        label: agent.id,
        meta: `${role} · ${agent.entry.state}`,
        kind: children.length === 0 ? 'leaf' : 'branch',
        expanded: !this.closedAgents.has(agent.id),
        children,
        selected: agent.id === open,
        className: `state-${agent.entry.state} tone-${stateTone(agent.entry.state)}`,
      };
    };
    const directory: TreeNode = { id: this.info.directory, label: this.info.directory, meta: 'Session log', kind: 'leaf', selected: open === this.info.directory, className: 'apart' };
    this.agents.update([...agentTree(this.graph).map(node), directory]);
    this.renderTrail();
  }

  /** The breadcrumb (32.3, UI6): the conversations from the root down to the one open, each a link to its own address. */
  private renderTrail(): void {
    const sessionWide = !OF_A_CONVERSATION.includes(this.showing);
    this.breadcrumb.element.hidden = sessionWide;
    if (sessionWide) return;
    const view = this.showing;
    const path = pathTo(this.graph, this.view.conversation);
    this.breadcrumb.update(path.map((id) => ({ id, label: id, href: formatRoute({ conversation: id, view }) })));
    // One step is the conversation the title already names. Set after update(), which shows any trail that has a step.
    this.breadcrumb.element.hidden = path.length < 2;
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

    const others = layout.edges.filter((edge) => !edge.structural);
    const edges: DrawnEdge[] = [];
    this.edgeActors = new Map();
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
      const id = `${edge.event.actor}#${edge.event.seq}#${edge.link}#${edge.source}#${edge.target}`;
      this.edgeActors.set(id, edge.event.actor);
      edges.push({
        id,
        path,
        kind: edgeKind(edge.link),
        arrow: !edge.structural,
        description: `${edge.source} ${edge.link.replace('_', ' ')} ${edge.target}${edge.detail === '' ? '' : ` (${edge.detail})`}: event ${edge.event.seq} of ${edge.event.actor}`,
      });
    }
    const nodes: DrawnNode[] = layout.nodes.map((node) => {
      const role = node.entry.conversation === 'Workflow' ? 'workflow' : node.entry.role;
      return {
        id: node.id,
        x: x(node.column),
        y: y(node.row),
        width: W,
        height: H,
        title: node.id.length > 24 ? `…${node.id.slice(-23)}` : node.id,
        subtitle: `${role} · ${node.entry.state}`,
        tone: stateTone(node.entry.state),
        // The whole name is said, as the box may show only its end (A8).
        description: `Opens the conversation ${node.id}.`,
        dashed: node.entry.conversation === 'Workflow',
      };
    });
    this.graphView.update(width, height, nodes, edges);
    const kinds = [...new Set(layout.edges.map((edge) => edge.link))];
    this.legend.replaceChildren(...kinds.map((kind) => el('li', {}, el('span', { class: `fwa-graph-swatch fwa-edge-${edgeKind(kind)}`, 'aria-hidden': 'true' }), kind.replace('_', ' '))));
    this.legend.hidden = kinds.length === 0;
  }

  // --- one conversation, followed while it is open ---

  /** Opens a conversation the reader chose in a view that then gives way to it, and moves the focus to its title (A3). */
  private openFrom(id: string): void {
    if (!ActorIdBrand.is(id)) return;
    this.navigate(id, 'Conversation', true);
  }

  /** Opens a conversation in a view, replacing what the address says with that, not adding a step to the history. */
  open(conversation: ActorId, view: Showing): void {
    this.selection.abort();
    this.selection = new AbortController();
    this.view = emptyView(conversation);
    this.rendered = [];
    this.pending = [];
    this.live = false;
    this.items.replaceChildren();
    this.empty.hidden = true;
    this.streaming.textContent = '';
    this.terminal.update([], 'Nothing has run yet.');
    this.tree = emptyTree(this.tree.generation + 1);
    this.treeBox.replaceChildren();
    this.viewerTitle.textContent = '';
    this.viewerContent.textContent = '';
    this.viewerEmpty.hidden = false;
    const fragment = formatRoute({ conversation, view });
    if (location.hash !== fragment) history.replaceState(null, '', `${location.pathname}${location.search}${fragment}`);
    // Shown afresh, as the conversation under it changed.
    this.showing = 'Conversation';
    this.show(view);
    this.renderList();
    this.renderMeta();
    this.renderControls();
    void this.followConversation(conversation, this.selection.signal);
  }

  private async followConversation(conversation: ActorId, signal: AbortSignal): Promise<void> {
    this.say('Loading the conversation…', false);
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
        // A passing state, not a fault: said once, politely, and without the socket's code; Send waits for it.
        if (this.connected && this.graphStatus.text !== RECONNECTING) this.announcer.say(RECONNECTING, 'polite');
        this.connected = false;
        this.renderControls();
        this.say(RECONNECTING, false);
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
    const wasWorking = this.view.activity === 'Working';
    this.view = folded.value.view;
    // The start of a turn is said once; its end is said by its Stopped line. Each word as it streams is not.
    if (this.live && !wasWorking && this.view.activity === 'Working') this.announcer.say('The agent is working.', 'polite');
    const status = folded.value.status;
    if (status.kind === 'Clear') {
      this.connected = true;
      this.say('', false);
    }
    else if (status.kind === 'Fault') this.say(`A fault in the agent core: ${status.detail}`, true);
    this.render();
    this.renderControls();
    // What came before the first catch-up is the conversation as it was; what comes after is news, and is read out.
    if (status.kind === 'Clear') this.live = true;
    this.renderEmpty();
  }

  private render(): void {
    const nearEnd = this.conversationPane.scrollHeight - this.conversationPane.scrollTop - this.conversationPane.clientHeight < 160;
    const actions: ItemActions = { open: (conversation) => this.openFrom(conversation), sendAgain: () => this.sendAgain() };
    const items = this.view.items;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === undefined || this.rendered[index] === item) continue;
      const node = renderItem(item, actions);
      const existing = this.items.children[index];
      if (existing === undefined) {
        this.items.append(node);
        if (this.live) this.announce(item);
      } else {
        // A card keeps the open or closed state its reader gave it, and the focus stays on the control that had it (A3).
        const was = existing.querySelector('details');
        const now = node.querySelector('details');
        if (was !== null && now !== null && was.open) now.open = true;
        const focused = focusedWithin(existing);
        const at = focused === undefined ? -1 : controls(existing).indexOf(focused);
        existing.replaceWith(node);
        const again = at < 0 ? undefined : controls(node)[at];
        if (again instanceof HTMLElement) again.focus();
      }
    }
    this.rendered = [...items];
    if (this.showing === 'Terminal') this.renderTerminal(false);
    this.streaming.textContent = this.view.streaming;
    this.streaming.hidden = this.view.streaming === '';
    this.updateLazy();
    this.renderMeta();
    if (nearEnd) this.conversationPane.scrollTop = this.conversationPane.scrollHeight;
  }

  /**
   * Reads out the end of a turn and a failure in a conversation followed live
   * (A6). The start is said when the turn starts; what the agent writes is not
   * read out as it comes, which would talk over the reader, and is in the
   * conversation to be read when the turn ends.
   */
  private announce(item: ChatItem): void {
    if (item.kind === 'Stopped') {
      this.announcer.say(item.text, 'polite');
    } else if (item.kind === 'Notice' && item.tone === 'Error') {
      this.announcer.say(item.text, 'assertive');
    }
  }

  private renderMeta(): void {
    this.renderTrail();
    const tabName = this.showing === 'Conversation' ? '' : `${this.showing} · `;
    const sessionTitle = SESSION_TITLES[this.showing];
    if (sessionTitle !== undefined) {
      this.title.replaceChildren(sessionTitle);
      this.meta.textContent = this.showing === 'Graph' ? `${this.graph.conversations.length} conversations, ${this.graph.links.length} links` : '';
      this.hideComposer(true);
      this.composerNote.hidden = true;
      this.side.hidden = true;
      document.title = `${sessionTitle} · ${APP_NAME}`;
      return;
    }
    const id = this.view.conversation;
    const entry = this.graph.conversations.find((candidate) => candidate.id === id);
    // The title is the conversation's id, set as an id; the session-wide titles are words.
    if (this.title.textContent !== id || this.title.firstElementChild === null) this.title.replaceChildren(el('span', { class: 'fwa-id' }, id));
    document.title = `${tabName}${id} · ${APP_NAME}`;
    const kind = entry === undefined ? (id === this.info.directory ? 'Session log' : '') : metaLine([entry.conversation === 'Workflow' ? 'workflow' : entry.role, entry.state]);
    this.meta.textContent = metaLine([kind, describeTokens(this.view.tokens)]);
    const isMain = id === this.info.main;
    this.hideComposer(!isMain || this.showing === 'Files' || this.showing === 'Details');
    // A conversation the reader cannot write to says where messages go, where its composer would be.
    const noted = !isMain && (this.showing === 'Conversation' || this.showing === 'Terminal');
    if (noted && this.composerNote.childElementCount === 0) {
      const main = this.info.main;
      this.composerNote.replaceChildren('Messages go to ', el('span', { class: 'fwa-id' }, main), '. ', button(`Open ${main}`, { variant: 'link', onClick: () => this.navigate(main, 'Conversation', true) }), ' to send one.');
    }
    this.composerNote.hidden = !noted;
    if (this.showing === 'Details') {
      // The details hold their own table of nodes, and the asks of the agent.
      this.side.hidden = true;
      return;
    }

    keepFocus(this.side, () => {
      const side: HTMLElement[] = [];
      if (this.view.todo.length > 0) side.push(el('section', { 'aria-labelledby': 'side-todo' }, el('h2', { id: 'side-todo' }, 'Todo'), renderTodo(this.view.todo)));
      if (this.view.nodes.length > 0) {
        const rows = this.view.nodes.map((row) => {
          const agent = row.agent.kind === 'Some' ? row.agent.value : undefined;
          return {
            key: row.node,
            className: `node-${row.state}`,
            cells: [
              // The detail is shown under the node, not in a tooltip (A8).
              el('span', {}, row.node, row.detail === '' ? '' : el('span', { class: 'node-detail' }, el('br'), row.detail)),
              statusBadge(row.state, stateTone(row.state)),
              agent === undefined ? '' : button(agent, { variant: 'link', attributes: { 'data-key': `agent:${agent}` }, onClick: () => this.openFrom(agent) }),
            ],
          };
        });
        const table = dataTable(
          'Nodes of this workflow',
          [
            { key: 'node', label: 'Node' },
            { key: 'state', label: 'State' },
            { key: 'agent', label: 'Conversation' },
          ],
          rows,
          { captionHidden: true },
        );
        table.classList.add('nodes');
        side.push(el('section', { 'aria-labelledby': 'side-nodes' }, el('h2', { id: 'side-nodes' }, 'Nodes'), table));
      }
      this.side.replaceChildren(...side);
      this.side.hidden = side.length === 0;
    });
  }

  /** Hides or shows the composer. A composer hidden while it has the focus gives it to the title (A11). */
  private hideComposer(hide: boolean): void {
    if (hide && !this.composer.hidden && focusedWithin(this.composer) !== undefined) this.title.focus();
    this.composer.hidden = hide;
  }

  // --- the terminal: the program runs of the open conversation ---

  private renderTerminal(jump: boolean): void {
    const screen = this.terminalPane;
    const nearEnd = jump || screen.scrollHeight - screen.scrollTop - screen.clientHeight < 160;
    const runs = terminalRuns(this.view).map(
      (run): DrawnRun => ({
        // The call's key, not the event's number: the runs a model asks for in one reply are shown by one event.
        key: run.key,
        prompt: run.language === 'Shell' ? '$ ' : `${run.language.toLowerCase()}> `,
        source: run.source,
        ...(run.origin === 'Code' ? { note: '(from code)' } : {}),
        output: run.output,
        end: describeRunEnd(run.end),
        tone: runTone(run.end),
        className: `end-${run.end.kind}`,
      }),
    );
    this.terminal.update(runs, this.view.next === 0 ? 'Nothing has run yet.' : 'No program has run in this conversation.');
    if (!nearEnd) return;
    // Opened, the screen shows the last run from its command line, which a long output would push out of view; the
    // browser stops at the end when the run is short. Followed, it keeps to the end as output comes.
    const drawn = jump ? screen.querySelectorAll('.fwa-terminal-run') : [];
    const last = drawn[drawn.length - 1];
    screen.scrollTop = last === undefined ?screen.scrollHeight : last.getBoundingClientRect().top - screen.getBoundingClientRect().top + screen.scrollTop;
  }

  // --- the files of the open conversation's agent, read-only ---

  /** A sentence in place of the tree: why there is none, or that it is being read. */
  private treeNote(text: string): void {
    keepFocus(this.treeBox, () => this.treeBox.replaceChildren(el('p', { class: 'tree-note' }, text)));
  }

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
      this.treeNote(workspace === 'Directory' ? 'The session directory has no workspace.' : 'A workflow has no workspace of its own; open one of its nodes.');
      return;
    }
    if (!this.treeBox.contains(this.treeView.element)) this.treeNote('Reading…');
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
        this.treeNote(`The workspace cannot be read: ${message(cause)}`);
        return;
      }
      // Shown closed, so that opening it reads it again. A directory gone since it was listed needs no more said.
      this.tree.expanded.delete(path);
      this.renderTree();
      if (!(cause instanceof ApiError && cause.refusal === 'NotFound')) this.say(`${path} cannot be read: ${message(cause)}`, true);
    }
  }

  private toggleDirectory(path: string, expand: boolean): void {
    if (!expand) {
      this.tree.expanded.delete(path);
    } else {
      this.tree.expanded.add(path);
      if (!this.tree.listings.has(path)) void this.readDirectory(this.view.conversation, path, this.tree.generation);
    }
    this.renderTree();
  }

  private renderTree(): void {
    const root = this.tree.listings.get('/');
    if (root === undefined) return;
    this.directories = new Set();
    const nodes = this.treeNodes(root);
    if (!this.treeBox.contains(this.treeView.element)) {
      const hadFocus = focusedWithin(this.treeBox) !== undefined;
      this.treeBox.replaceChildren(this.treeView.element);
      this.treeView.update(nodes);
      if (hadFocus) this.treeView.focus(this.treeView.data()[0]?.id);
      return;
    }
    this.treeView.update(nodes);
  }

  private treeNodes(listing: client.WorkspaceListing): TreeNode[] {
    // The workspace first: it is what the agent works in; the agent's own folders follow it.
    const entries = listing.path === '/' ? [...listing.entries].sort((a, b) => Number(b.path === WORKSPACE) - Number(a.path === WORKSPACE)) : listing.entries;
    const nodes: TreeNode[] = entries.map((entry): TreeNode => {
      if (entry.kind === 'Directory') {
        this.directories.add(entry.path);
        const open = this.tree.expanded.has(entry.path);
        const inner = this.tree.listings.get(entry.path);
        const children = inner === undefined ? [{ id: `${entry.path}\u0000reading`, label: 'Reading…', kind: 'note' as const }] : this.treeNodes(inner);
        return { id: entry.path, label: entryName(entry.path), kind: 'branch', expanded: open, children, className: 'entry-Directory' };
      }
      return { id: entry.path, label: entryName(entry.path), kind: 'leaf', meta: describeSize(entry.size), selected: this.tree.selected === entry.path, className: 'entry-File' };
    });
    if (!listing.complete) nodes.push({ id: `${listing.path}\u0000partial`, label: `Only the first ${listing.entries.length} entries are shown.`, kind: 'note', className: 'tree-note' });
    if (listing.entries.length === 0) nodes.push({ id: `${listing.path}\u0000empty`, label: 'Empty.', kind: 'note', className: 'tree-note' });
    return nodes;
  }

  /** Reads one file in pieces, up to what is shown, and shows it as text, read-only. */
  private async openFile(conversation: ActorId, path: string): Promise<void> {
    const generation = this.tree.generation;
    this.tree.selected = path;
    this.renderTree();
    this.viewerEmpty.hidden = true;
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
