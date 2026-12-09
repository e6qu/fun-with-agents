// The page of the web client (DESIGN 32.3): a workbench of islands. The top
// bar names the agent open and finds anything; the strip chooses the left side
// bar (agents or files); the centre holds the chat and the tabs opened beside
// it; Review is on the right; the panel at the bottom holds the runs and the
// reader's shells; the status bar is at the foot. On a phone one of them shows
// at a time, chosen in a bar at the bottom.
//
// The page follows the session's graph for as long as it is open, and the
// conversation of the agent open. Its address names the agent and the centre
// tab, so Back returns to what was shown before.

import type { ActorId, DirectoryState } from '@fwa/core';
import { ActorId as ActorIdBrand } from '@fwa/core';
import type { client } from '@fwa/codec';
import { Announcer, Breadcrumb, HoverCard, activityStrip, countBadge, icon, makeIconButton, setCount, themeButton, wireSkipLink } from '@fwa/design';
import type { CardFacts, DiffLine, StateKind, StripButton, Tone, TreeNode } from '@fwa/design';
import { agentTree, childrenOf, parentOf, pathTo } from '../pure/agents.ts';
import type { AgentNode } from '../pure/agents.ts';
import { formatCompact, formatQuantity } from '../pure/format.ts';
import { EMPTY_GRAPH, foldGraph } from '../pure/graph.ts';
import { jumpEntries } from '../pure/jump.ts';
import type { JumpEntry } from '../pure/jump.ts';
import { CHAT, formatRoute, parseRoute } from '../pure/route.ts';
import type { Centre, CentreViewName } from '../pure/route.ts';
import { emptyView, fileChanges, foldFrames } from '../pure/view.ts';
import type { ConversationView } from '../pure/view.ts';
import { ApiError, endingWith } from './api.ts';
import type { ClientApi } from './api.ts';
import { CentreTabs } from './centre.ts';
import { Chat } from './chat.ts';
import { Palette } from './palette.ts';
import { Panel } from './panel.ts';
import { Phone } from './phone.ts';
import type { Surface } from './phone.ts';
import { Review, confirmRewind } from './review.ts';
import { SessionsView } from './sessions.ts';
import type { HomeApi } from './sessions.ts';
import { Side, confirmCancel } from './side.ts';
import { Status } from './status.ts';
import { AgentCache, conversationName, message, need, stateKind } from './views/context.ts';
import type { ViewContext } from './views/context.ts';

export { message, need };
export { SessionsView } from './sessions.ts';
export type { HomeApi } from './sessions.ts';

const RETRY_MS = 1000;
const RECONNECTING = 'Reconnecting…';
const APP_NAME = 'fun-with-agents';
const NARROW = '(max-width: 72rem)';
const PHONE = '(max-width: 40rem)';

/** What every host's page does once, before it shows anything: a theme button in each place kept for one, and the skip link. */
/** `#app` as the document has it before any page fills it, so that each page after the first starts from it (`Page.dispose`). */
let pristineApp: Node | undefined;

export function preparePage(): void {
  pristineApp = need('#app', HTMLElement).cloneNode(true);
  for (const slot of document.querySelectorAll('.theme-slot')) slot.replaceChildren(themeButton());
  const skip = document.querySelector('.fwa-skip-link');
  if (skip instanceof HTMLAnchorElement) wireSkipLink(skip, 'chat-panel');
}

/** Shows the gate (what is needed to open the session, or why it is not open) or the session. The skip link is there only with the session. */
export function showScreen(which: 'Gate' | 'App'): void {
  need('#gate', HTMLElement).hidden = which !== 'Gate';
  need('#app', HTMLElement).hidden = which !== 'App';
  const skip = document.querySelector('.fwa-skip-link');
  if (skip instanceof HTMLElement) skip.hidden = which !== 'App';
  if (which === 'Gate') document.title = APP_NAME;
}

const STATE_TONES: { readonly [kind in StateKind]: Tone } = { run: 'running', ok: 'success', fail: 'danger', wait: 'warning', idle: 'neutral' };

const ACTIONS = [
  { id: 'terminal', label: 'Toggle terminal', keys: 'Ctrl `' },
  { id: 'shell', label: 'New shell', keys: 'Ctrl Shift `' },
  { id: 'left', label: 'Toggle side bar', keys: 'Ctrl B' },
  { id: 'right', label: 'Toggle Review', keys: 'Ctrl Alt B' },
  { id: 'density', label: 'Toggle verbose', keys: 'Ctrl O' },
] as const;

/** Offered when the page is part of a home of sessions. */
const SESSIONS_ACTION = { id: 'sessions', label: 'Sessions', keys: 'Alt 3' } as const;

type Left = 'agents' | 'files' | 'sessions';

const LEFT_LABELS: { readonly [left in Left]: string } = { agents: 'Agents', files: 'Files', sessions: 'Sessions' };

function samePath(a: string, b: string): boolean {
  const x = a.replace(/^\/+/, '');
  const y = b.replace(/^\/+/, '');
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** A path as the address keeps it: from the root. */
function rooted(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

/** The first control in a region, for F6. */
function firstControl(region: Element): HTMLElement | undefined {
  const found = [...region.querySelectorAll<HTMLElement>('button, a[href], input, textarea, select, [tabindex="0"]')].find((one) => one.checkVisibility() && !one.closest('[hidden]') && one.tabIndex >= 0);
  return found;
}

export class Page {
  private readonly api: ClientApi;
  private readonly info: client.SessionInfo;
  private readonly app = need('#app', HTMLElement);
  private readonly announcer = new Announcer();
  private readonly card = new HoverCard();
  private readonly agents: AgentCache;
  private readonly context: ViewContext;
  private graph: DirectoryState = EMPTY_GRAPH;
  private view: ConversationView;
  private selection = new AbortController();
  /** Aborted when the page is disposed: its listeners on the document and the window go, and its API answers nothing more. */
  private readonly lifetime = new AbortController();
  private pending: client.Frame[] = [];
  private scheduled = false;
  private listsScheduled = false;
  private live = false;
  private graphFollowed = false;
  private wantedRun: string | undefined;
  private changedPaths: readonly string[] = [];
  /** The open conversation could not be shown: choosing it again reads it afresh. */
  private broken = false;

  private readonly chat: Chat;
  private readonly centre: CentreTabs;
  private readonly panel: Panel;
  private readonly side: Side;
  private readonly review: Review;
  private readonly status: Status;
  private readonly palette: Palette;
  private readonly phone: Phone;
  /** The phone's surface before the terminal, which comes back when the panel closes. */
  private beforeTerminal: Surface = 'chat';
  private readonly breadcrumb: Breadcrumb;
  private readonly strip: ReadonlyMap<string, StripButton>;
  private readonly rightToggle = need('#toggle-right', HTMLButtonElement);
  private readonly rightBadge = countBadge(0);
  private readonly stopAll = need('#stop-all', HTMLButtonElement);
  private readonly density = need('#density', HTMLButtonElement);

  /** The sessions of the home this page is part of; none when its server keeps one session. */
  private readonly sessions: SessionsView | undefined;
  /** The end of the tab's title: the session's name, on a server of many, before the app's. */
  private readonly titleEnd: string;

  constructor(api: ClientApi, info: client.SessionInfo, options: { readonly suggestion?: string; readonly home?: HomeApi } = {}) {
    // A page that has ended is not answered: whatever it still waits for cannot draw into the page after it.
    this.api = endingWith(api, this.lifetime.signal);
    api = this.api;
    this.info = info;
    this.titleEnd = options.home?.current === undefined ? APP_NAME : `${options.home.current} · ${APP_NAME}`;
    this.view = emptyView(info.main);
    this.agents = new AgentCache(api);
    document.body.append(this.announcer.element, this.card.element);
    this.context = {
      api,
      info,
      announcer: this.announcer,
      card: this.card,
      graph: () => this.graph,
      view: () => this.view,
      open: (conversation, centre) => {
        this.navigate(conversation, centre ?? CHAT);
        // What had the focus (a graph's box) may be hidden now: the focus goes to the tab shown.
        const active = document.activeElement;
        if (!(active instanceof HTMLElement) || active === document.body || !active.checkVisibility()) this.centre.focus();
      },
      say: (text, problem) => this.status.say(text, problem),
      lifetime: this.lifetime.signal,
    };
    need('#session-name', HTMLElement).textContent = info.directory;

    this.status = new Status(this.context, this.agents, {
      openRunning: () => {
        const run = this.panel.running().at(-1);
        if (run !== undefined) this.panel.openRun(run.key);
      },
      openErrors: () => void this.openErrors(),
    });
    this.chat = new Chat(
      this.context,
      {
        openRun: (key) => this.panel.openRun(key),
        openDiff: (path) => this.navigate(this.view.conversation, { kind: 'Diff', path: rooted(path) }),
        turnDiff: (turn) => this.navigate(this.view.conversation, { kind: 'Diff', path: `/turn ${turn}` }),
        rewind: (turn) =>
          void confirmRewind(this.context, turn, this.review.lastTurn()).then((done) => {
            if (done) this.review.refresh();
          }),
        facts: (agent) => this.facts(agent),
      },
      this.agents,
      options.suggestion,
    );
    this.centre = new CentreTabs(this.context, {
      select: (centre) => this.navigate(this.view.conversation, centre),
      // What the file became, from main's turns or from the calls that succeeded; else what the last call on it asked, as its card shows.
      cardDiff: (path) =>
        (this.review.turnDiffs().find((file) => samePath(file.path, path)) ?? this.cardDiffs().find((diff) => samePath(diff.path, path)) ?? this.askedDiffs().find((diff) => samePath(diff.path, path)))?.lines,
    });
    this.panel = new Panel(this.context, {
      goToCall: (key) => this.goToCall(key),
      changed: () => this.drawBadges(),
      back: () => this.chat.focusInput(),
      showing: () => this.showTerminalSurface(),
      closed: () => {
        if (this.app.getAttribute('data-surface') === 'terminal') this.setSurface(this.beforeTerminal);
      },
    });
    this.side = new Side(this.context, {
      facts: (agent) => this.facts(agent),
      openFile: (path) => this.navigate(this.view.conversation, { kind: 'File', path: rooted(path) }),
    });
    this.review = new Review(this.context, {
      openDiff: (path) => this.navigate(this.view.conversation, { kind: 'Diff', path: rooted(path) }),
      turnDiff: (turn) => this.navigate(this.view.conversation, { kind: 'Diff', path: `/turn ${turn}` }),
      changed: (paths) => {
        this.changedPaths = paths;
        this.side.setModified(paths);
        this.drawBadges();
      },
      cardDiffs: () => this.cardDiffs(),
    });
    this.palette = new Palette(
      () => this.jumpEntries(),
      (entry) => this.jump(entry),
    );
    this.phone = new Phone(this.context, {
      surface: (surface) => this.setSurface(surface),
      openView: (view) => this.navigate(this.view.conversation, { kind: view }),
      usage: () => this.status.openUsage(),
      agentNodes: () => this.agentNodes(),
    });
    this.phone.setSurface('chat');

    // The top bar.
    this.breadcrumb = new Breadcrumb({
      label: 'Breadcrumb',
      buttons: true,
      onOpen: (id) => {
        if (ActorIdBrand.is(id)) this.navigate(id, CHAT);
      },
      decorate: (crumb, id) => {
        if (ActorIdBrand.is(id)) this.card.attach(crumb, () => this.facts(id));
      },
    });
    need('#crumbs', HTMLElement).replaceChildren(this.breadcrumb.element);
    const jump = need('#jump', HTMLButtonElement);
    jump.prepend(icon('search'));
    jump.addEventListener('click', () => this.palette.open());
    makeIconButton(this.stopAll, 'stop', 'Stop all');
    this.stopAll.addEventListener('click', () => this.chat.stop());
    makeIconButton(this.rightToggle, 'panelRight', 'Review', 'Ctrl Alt B');
    this.rightToggle.append(this.rightBadge);
    this.rightToggle.addEventListener('click', () => this.toggleRight());

    // The strip.
    const strip = activityStrip({
      label: 'Views',
      views: [
        { id: 'agents', icon: 'agents', label: 'Agents', keys: 'Alt 1' },
        { id: 'files', icon: 'files', label: 'Files', keys: 'Alt 2' },
        ...(options.home === undefined ? [] : [{ id: 'sessions', icon: 'sessions' as const, label: 'Sessions', keys: 'Alt 3' }]),
      ],
      bottom: [{ id: 'terminal', icon: 'terminal', label: 'Terminal', keys: 'Ctrl `' }],
      onPress: (id) => {
        if (id === 'terminal') this.panel.toggleFromStrip();
        else this.toggleLeft(id === 'files' || id === 'sessions' ? id : 'agents', false);
      },
    });
    this.sessions = options.home === undefined ? undefined : new SessionsView(options.home, { say: (text, problem) => this.announcer.say(text, problem ? 'assertive' : 'polite'), lifetime: this.lifetime.signal });
    if (this.sessions !== undefined) need('#left', HTMLElement).append(this.sessions.element);
    this.strip = strip.buttons;
    for (const [id, button] of strip.buttons) button.button.id = id === 'terminal' ? 'toggle-panel' : `strip-${id}`;
    need('#strip-slot', HTMLElement).replaceChildren(strip.element);
    this.drawLeft();
    if (window.matchMedia(NARROW).matches) this.setRight(false);

    // The centre bar.
    makeIconButton(this.density, 'density', 'Verbose', 'Ctrl O');
    this.density.addEventListener('click', () => this.toggleDensity());

    const signal = this.lifetime.signal;
    document.addEventListener('keydown', (event) => this.key(event), { signal });
    const followAddress = (): void => {
      const route = parseRoute(location.hash);
      if (route.run !== undefined) {
        this.panel.openRun(route.run);
        return;
      }
      const conversation = route.conversation !== undefined && ActorIdBrand.is(route.conversation) ? route.conversation : info.main;
      this.apply(conversation, route.centre);
    };
    window.addEventListener('popstate', followAddress, { signal });
    window.addEventListener('hashchange', followAddress, { signal });
  }

  /**
   * Ends the page, so that another can show a session in this document: its
   * listeners on the document and the window go, what it put in the body goes,
   * nothing it asked of the API is answered any more, and `#app` is put back as
   * the document had it, without the content and listeners this page gave it.
   */
  dispose(): void {
    if (pristineApp === undefined) throw new Error('a page is disposed of only after preparePage');
    this.lifetime.abort();
    this.selection.abort();
    this.announcer.element.remove();
    this.card.element.remove();
    this.status.dispose();
    this.palette.dispose();
    this.phone.dispose();
    const fresh = pristineApp.cloneNode(true);
    if (!(fresh instanceof HTMLElement)) throw new Error('#app is not an element');
    for (const slot of fresh.querySelectorAll('.theme-slot')) slot.replaceChildren(themeButton());
    this.app.replaceWith(fresh);
  }

  /**
   * Follows the graph and opens what the address names. Called again, after
   * the session let the page in again, it follows the graph again if that had
   * stopped, and opens the agent afresh.
   */
  start(): void {
    if (!this.graphFollowed) void this.followGraph();
    const route = parseRoute(location.hash);
    this.wantedRun = route.run;
    const conversation = route.conversation !== undefined && ActorIdBrand.is(route.conversation) ? route.conversation : this.info.main;
    this.open(conversation);
    this.centre.show(route.centre);
    this.panel.start();
    this.status.readErrors();
  }

  // --- moving ---

  /** Opens an agent on a centre tab, as a step the browser's Back returns from. */
  private navigate(conversation: ActorId, centre: Centre): void {
    const fragment = formatRoute({ conversation, centre });
    if (location.hash !== fragment) history.pushState(null, '', `${location.pathname}${location.search}${fragment}`);
    this.apply(conversation, centre);
  }

  private apply(conversation: ActorId, centre: Centre): void {
    if (conversation !== this.view.conversation || this.broken) this.open(conversation);
    this.centre.show(centre);
    if (this.app.getAttribute('data-surface') === 'chat' || this.app.getAttribute('data-surface') === 'view') this.setSurface(centre.kind === 'Chat' ? 'chat' : 'view');
    document.title = `${conversationName(this.info, conversation)} · ${this.titleEnd}`;
  }

  /** Shows another agent: everything of the one before goes, and its conversation is followed afresh. */
  private open(conversation: ActorId): void {
    this.selection.abort();
    this.selection = new AbortController();
    this.pending = [];
    this.view = emptyView(conversation);
    this.live = false;
    this.broken = false;
    this.chat.reset(conversation);
    this.chat.setConnected(true);
    this.centre.reset();
    this.panel.reset();
    this.side.reset();
    this.side.renderAgents();
    if (this.app.getAttribute('data-left') === 'files') this.side.readTree();
    this.review.refresh();
    this.review.update(this.view);
    this.drawTop();
    need('#chat-heading', HTMLElement).textContent = conversationName(this.info, conversation);
    document.title = `${conversationName(this.info, conversation)} · ${this.titleEnd}`;
    void this.followConversation(conversation, this.selection.signal);
  }

  private jumpEntries(): readonly JumpEntry[] {
    return jumpEntries(this.graph, this.info.directory, { conversation: this.view.conversation, paths: this.side.filePaths() }, this.sessions === undefined ? ACTIONS : [...ACTIONS, SESSIONS_ACTION]);
  }

  private jump(entry: JumpEntry): void {
    const target = entry.target;
    if (target.kind === 'Open') {
      this.navigate(target.conversation ?? this.view.conversation, target.centre);
      return;
    }
    switch (target.action) {
      case 'terminal':
        this.panel.toggle();
        break;
      case 'shell':
        void this.panel.newShell();
        break;
      case 'left':
        this.toggleLeft(this.lastShownLeft(), true);
        break;
      case 'sessions':
        // A phone has no side bar beside the conversation: its sessions are the home page's.
        if (window.matchMedia(PHONE).matches && this.sessions !== undefined) location.assign(this.sessions.homeAddress);
        else this.toggleLeft('sessions', true);
        break;
      case 'right':
        this.toggleRight();
        break;
      case 'density':
        this.toggleDensity();
        break;
    }
  }

  private goToCall(key: string): void {
    if (this.app.getAttribute('data-panel') === 'max') this.app.setAttribute('data-panel', 'open');
    if (this.centre.current().kind !== 'Chat') this.navigate(this.view.conversation, CHAT);
    this.setSurface('chat');
    requestAnimationFrame(() => this.chat.flash(key));
  }

  private async openErrors(): Promise<void> {
    this.navigate(this.view.conversation, { kind: 'Logs' });
    (await this.centre.logs())?.filterErrors();
  }

  // --- the bars ---

  /** On a phone the panel is a surface of its own: whatever opens or focuses it shows that surface first. */
  private showTerminalSurface(): void {
    if (!window.matchMedia(PHONE).matches || this.app.getAttribute('data-surface') === 'terminal') return;
    this.app.setAttribute('data-surface', 'terminal');
    this.phone.setSurface('terminal');
  }

  private setSurface(surface: Surface): void {
    if (surface !== 'terminal') this.beforeTerminal = surface;
    this.app.setAttribute('data-surface', surface);
    this.phone.setSurface(surface);
    if (surface === 'changes') this.review.refresh();
    if (surface === 'files') {
      this.app.setAttribute('data-left', 'files');
      this.side.readTree();
      this.drawLeft();
    }
    if (surface === 'terminal' && !this.panel.isOpen()) this.panel.toggleFromStrip();
    if (surface === 'chat' && this.centre.current().kind !== 'Chat') this.navigate(this.view.conversation, CHAT);
  }

  private toggleLeft(which: Left, focus: boolean): void {
    const now = this.app.getAttribute('data-left');
    const next = now === which && !focus ? 'none' : which;
    this.app.setAttribute('data-left', next);
    this.drawLeft();
    if (next === 'files') this.side.readTree();
    if (next === 'sessions') this.sessions?.refresh();
    if (focus || next !== 'none') {
      if (next === 'agents') this.side.focusAgents();
      if (next === 'files') this.side.focusFiles();
      if (next === 'sessions') this.sessions?.focus();
    }
  }

  /** The side bar shown now, or the one shown last when none is. */
  private lastShownLeft(): Left {
    const now = this.app.getAttribute('data-left');
    return now === 'files' || now === 'agents' || (now === 'sessions' && this.sessions !== undefined) ? now : this.lastLeft;
  }

  /** Ctrl+B: hides the side bar, or shows the one last shown. */
  private toggleSideBar(): void {
    const now = this.app.getAttribute('data-left');
    if (now === 'none') this.toggleLeft(this.lastLeft, true);
    else {
      this.lastLeft = now === 'files' || now === 'sessions' ? now : 'agents';
      this.app.setAttribute('data-left', 'none');
      this.drawLeft();
      this.chat.focusInput();
    }
  }

  private lastLeft: Left = 'agents';

  private drawLeft(): void {
    const left = this.app.getAttribute('data-left');
    for (const id of ['agents', 'files', 'sessions']) this.strip.get(id)?.button.setAttribute('aria-pressed', String(left === id));
    need('#left', HTMLElement).setAttribute('aria-label', left === 'files' || left === 'sessions' ? LEFT_LABELS[left] : LEFT_LABELS.agents);
  }

  private toggleRight(): void {
    const open = this.app.getAttribute('data-right') !== 'closed';
    this.setRight(!open);
    if (!open) need('#right', HTMLElement).querySelector<HTMLElement>('.fwa-section-toggle')?.focus();
  }

  private setRight(open: boolean): void {
    this.app.setAttribute('data-right', open ? 'open' : 'closed');
    this.rightToggle.setAttribute('aria-pressed', String(open));
    this.drawBadges();
  }

  private toggleDensity(): void {
    const verbose = this.app.getAttribute('data-density') !== 'verbose';
    this.app.setAttribute('data-density', verbose ? 'verbose' : 'compact');
    this.density.setAttribute('aria-pressed', String(verbose));
  }

  private drawBadges(): void {
    const unseen = this.panel.unseen();
    const terminal = this.strip.get('terminal');
    if (terminal !== undefined) {
      setCount(terminal.badge, unseen);
      terminal.tip.setText(unseen === 0 ? 'Terminal' : `Terminal, ${unseen} new runs`);
      terminal.button.setAttribute('aria-pressed', String(this.panel.isOpen()));
    }
    const rightOpen = this.app.getAttribute('data-right') !== 'closed';
    setCount(this.rightBadge, rightOpen ? 0 : this.changedPaths.length);
    this.phone.setBadges(this.changedPaths.length, unseen);
    this.status.setRunning(this.panel.running().length);
  }

  /** The breadcrumb, Stop all, and the phone's agent button. */
  private drawTop(): void {
    const path = pathTo(this.graph, this.view.conversation);
    const crumbs = path.length === 0 ? [this.view.conversation] : path;
    this.breadcrumb.update(crumbs.map((id) => ({ id, label: conversationName(this.info, id), href: formatRoute({ conversation: id, centre: CHAT }) })));
    this.phone.setAgent(conversationName(this.info, this.view.conversation));
    const main = this.graph.conversations.find((entry) => entry.id === this.info.main);
    const running = (main !== undefined && stateKind(main.state) === 'run') || (this.view.conversation === this.info.main && this.view.activity === 'Working');
    this.stopAll.hidden = !running;
  }

  private agentNodes(): readonly TreeNode[] {
    const open = this.view.conversation;
    const node = (agent: AgentNode): TreeNode => ({
      id: agent.id,
      label: agent.id,
      ...(agent.id === this.info.main ? {} : { meta: agent.entry.conversation === 'Workflow' ? 'workflow' : agent.entry.role }),
      description: agent.entry.state,
      kind: agent.children.length === 0 ? 'leaf' : 'branch',
      expanded: true,
      children: agent.children.map(node),
      selected: agent.id === open,
      state: stateKind(agent.entry.state),
    });
    return agentTree(this.graph).map(node);
  }

  /** An agent's facts, for its hover card: what the graph says now, and what it was last read to be. */
  private facts(id: ActorId): CardFacts | undefined {
    const entry = this.graph.conversations.find((candidate) => candidate.id === id);
    if (entry === undefined) return undefined;
    const info = this.agents.get(id);
    void this.agents.read(id);
    const facts: [string, string][] = [];
    if (info !== undefined && info.kind === 'Agent') {
      facts.push(['Role', info.role], ['Model', info.model.model]);
      if (info.task.kind === 'Delegated') facts.push(['Task', info.task.brief.objective]);
      facts.push(['Tokens', formatCompact(info.usage.tokens)], ['Cost', formatQuantity(info.usage.spend, '{microUSD}')]);
    } else if (info !== undefined && info.kind === 'Workflow') {
      facts.push(['Status', info.status], ['Tokens', formatCompact(info.tokens)], ['Cost', formatQuantity(info.spend, '{microUSD}')]);
    } else {
      facts.push(['Role', entry.conversation === 'Workflow' ? 'workflow' : entry.role]);
    }
    return { title: id, badge: { text: entry.state, tone: STATE_TONES[stateKind(entry.state)] }, facts };
  }

  /** What each file the open agent wrote or edited became, from its calls: what Changes shows when no layer diff can. */
  private cardDiffs(): readonly { readonly path: string; readonly lines: readonly DiffLine[] }[] {
    return fileChanges(this.view.fileEdits);
  }

  /** The last diff each file's cards show, whether or not the call succeeded: what a card's +N −M opens when nothing changed. */
  private askedDiffs(): readonly { readonly path: string; readonly lines: readonly DiffLine[] }[] {
    const byPath = new Map<string, readonly DiffLine[]>();
    for (const item of this.view.items) if (item.kind === 'Tool' && item.detail.kind === 'Diff') byPath.set(item.detail.path, item.detail.lines);
    return [...byPath.entries()].map(([path, lines]) => ({ path, lines }));
  }

  // --- keys ---

  private key(event: KeyboardEvent): void {
    const ctrl = event.ctrlKey || event.metaKey;
    const inDialog = event.target instanceof Element && event.target.closest('dialog') !== null;
    if (this.app.hidden || inDialog) return;
    if (ctrl && !event.altKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.palette.open();
    } else if (event.ctrlKey && event.code === 'Backquote') {
      event.preventDefault();
      if (event.shiftKey) void this.panel.newShell();
      else this.panel.toggle();
    } else if (ctrl && event.altKey && event.code === 'KeyB') {
      event.preventDefault();
      this.toggleRight();
    } else if (ctrl && !event.altKey && !event.shiftKey && event.code === 'KeyB') {
      event.preventDefault();
      this.toggleSideBar();
    } else if (ctrl && !event.altKey && !event.shiftKey && event.code === 'KeyO') {
      event.preventDefault();
      this.toggleDensity();
    } else if (event.altKey && !ctrl && (event.code === 'Digit1' || event.code === 'Digit2' || (event.code === 'Digit3' && this.sessions !== undefined))) {
      event.preventDefault();
      this.toggleLeft(event.code === 'Digit1' ? 'agents' : event.code === 'Digit2' ? 'files' : 'sessions', true);
    } else if (event.altKey && !ctrl && event.code === 'KeyW') {
      event.preventDefault();
      this.centre.closeShown();
    } else if (event.altKey && !ctrl && (event.key === 'ArrowUp' || event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !(event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement)) {
      const next = this.neighbour(event.key);
      if (next !== undefined) {
        event.preventDefault();
        this.navigate(next, CHAT);
      }
    } else if (event.key === 'F6') {
      event.preventDefault();
      this.nextRegion(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape' && !event.defaultPrevented && this.view.conversation === this.info.main && this.view.activity === 'Working') {
      const target = event.target instanceof Element ? event.target : null;
      if (target !== null && (target.closest('#composer') !== null || target.closest('#chat-panel') !== null)) {
        event.preventDefault();
        this.chat.stop();
      }
    }
  }

  /** Alt+Up: the agent that started this one; Alt+Left and Alt+Right: the one before or after it among its siblings. */
  private neighbour(key: string): ActorId | undefined {
    const parent = parentOf(this.graph, this.view.conversation);
    if (key === 'ArrowUp') return parent;
    if (parent === undefined) return undefined;
    const siblings = childrenOf(this.graph, parent).map((entry) => entry.id);
    const at = siblings.indexOf(this.view.conversation);
    return siblings[at + (key === 'ArrowLeft' ? -1 : 1)];
  }

  private nextRegion(step: number): void {
    const regions = ['header.topbar', '#strip-slot', '#left', '#centre', '#right', '#panel', '#status-slot']
      .map((selector) => document.querySelector(selector))
      .filter((region): region is HTMLElement => region instanceof HTMLElement && !region.hidden && region.checkVisibility());
    const at = regions.findIndex((region) => region.contains(document.activeElement));
    for (let tried = 1; tried <= regions.length; tried += 1) {
      const region = regions[(at + step * tried + regions.length * 2) % regions.length];
      const target = region === undefined ? undefined : firstControl(region);
      if (target !== undefined) {
        target.focus();
        return;
      }
    }
  }

  // --- the graph, followed for as long as the page is open (A4) ---

  private async followGraph(): Promise<void> {
    this.graphFollowed = true;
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
                  broken.abort();
                  this.status.sayGraph(`Couldn't show the graph: ${message(cause)}`, true);
                  return;
                }
                this.scheduleLists();
              } else if (frame.kind === 'CaughtUp') {
                this.status.sayGraph('', false);
                this.status.connected(true);
                this.scheduleLists();
              }
            },
            broken.signal,
          );
          if (end.kind === 'Aborted') return;
          this.status.connected(false);
          this.status.sayGraph(RECONNECTING, false);
        } catch (cause) {
          this.status.sayGraph(`Graph updates stopped: ${message(cause)}`, true);
          if (cause instanceof ApiError && cause.refusal !== 'TooSlow') return;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    } finally {
      this.graphFollowed = false;
    }
  }

  private scheduleLists(): void {
    if (this.listsScheduled) return;
    this.listsScheduled = true;
    requestAnimationFrame(() => {
      this.listsScheduled = false;
      this.side.renderAgents();
      this.drawTop();
      this.centre.update();
    });
  }

  // --- the conversation of the agent open ---

  private async followConversation(conversation: ActorId, signal: AbortSignal): Promise<void> {
    this.status.say('Loading…', false);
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
        if (this.chat.isConnected()) this.announcer.say(RECONNECTING, 'polite');
        this.chat.setConnected(false);
        this.status.connected(false);
        this.status.say(RECONNECTING, false);
      } catch (cause) {
        if (signal.aborted) return;
        this.status.say(`Updates stopped: ${message(cause)}`, true);
        if (cause instanceof ApiError && cause.refusal !== 'TooSlow') return;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      if (signal.aborted) return;
    }
  }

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
      this.selection.abort();
      this.broken = true;
      this.status.say(`Couldn't show ${this.view.conversation}: ${folded.error}`, true);
      return;
    }
    const wasWorking = this.view.activity === 'Working';
    const stops = this.view.stops;
    this.view = folded.value.view;
    if (this.live && !wasWorking && this.view.activity === 'Working') this.announcer.say('Working', 'polite');
    const status = folded.value.status;
    if (status.kind === 'Clear') {
      this.chat.setConnected(true);
      this.status.connected(true);
      this.status.say('', false);
    } else if (status.kind === 'Fault') {
      this.status.say(`Agent fault: ${status.detail}`, true);
    }
    const live = this.live || status.kind === 'Clear';
    this.chat.render(this.view, live);
    this.panel.updateRuns(this.view, live);
    this.review.update(this.view);
    this.centre.update();
    this.drawTop();
    if (this.view.stops !== stops) {
      // A turn ended, though its working may not have been seen: what it changed, spent and logged is read afresh.
      this.review.refresh();
      this.status.readUsage();
      this.status.readErrors();
    }
    if (status.kind === 'Clear' && !this.live) {
      this.live = true;
      this.status.readUsage();
      const run = this.wantedRun;
      this.wantedRun = undefined;
      if (run !== undefined) this.panel.openRun(run);
    }
  }
}

export type { CentreViewName };
