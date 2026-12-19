// The chat (DESIGN 32.4): the open agent's conversation as messages and tool
// lines on a rail, the line that says what it is doing, and the composer.
// Consecutive tool calls share one rail; a block is drawn again only when an
// item in it changed, and the focus stays on the control that had it (A3).

import type { ActorId, Priority, TaskStanding } from '@fwa/core';
import { ActorId as ActorIdBrand, userLine } from '@fwa/core';
import { MenuButton, button, chatMessage, contextRing, diffBlock, el, emptyState, focusedWithin, icon, iconButton, makeIconButton, notice, scrollable, stateDot, toolGroup, toolLine, turnDivider, visuallyHidden } from '@fwa/design';
import type { CardFacts, NoticeTone, StateKind, Tooltip } from '@fwa/design';
import { acceptedTypes, attachment, describeAttachment, describeImageLimits, refusedBeforeReading } from '../pure/attachments.ts';
import type { Attachment } from '../pure/attachments.ts';
import { composerAction } from '../pure/composer-key.ts';
import { formatCompact } from '../pure/format.ts';
import { runLabel } from '../pure/terminal.ts';
import { outputTail, toolLineFacts } from '../pure/tool-line.ts';
import { changedLine, currentStep } from '../pure/view.ts';
import type { ChatItem, ConversationView, PlanRow, ToolCard } from '../pure/view.ts';
import { composerKey } from './composer-key.ts';
import { markdown } from './markdown.ts';
import { limited, message, need } from './views/context.ts';
import type { AgentCache, ViewContext } from './views/context.ts';

/** What a line of the chat can open elsewhere in the page. */
export interface ChatHooks {
  readonly openRun: (key: string) => void;
  readonly openDiff: (path: string) => void;
  readonly turnDiff: (turn: number) => void;
  readonly rewind: (turn: number) => void;
  readonly facts: (agent: ActorId) => CardFacts | undefined;
}

const PLAN_STATES: { readonly [status: string]: { readonly kind: StateKind; readonly said: string } } = {
  Done: { kind: 'ok', said: 'Done' },
  InProgress: { kind: 'run', said: 'In progress' },
  Pending: { kind: 'idle', said: 'Not started' },
};

/** A plan: each step with a dot that says its state. */
export function planList(items: readonly { readonly text: string; readonly status: string }[]): HTMLElement {
  return el(
    'ul',
    { class: 'fwa-plan plan-list' },
    ...items.map((item) => {
      const state = PLAN_STATES[item.status] ?? { kind: 'idle' as const, said: item.status };
      const now = item.status === 'Done' ? 'fwa-plan-done' : item.status === 'InProgress' ? 'fwa-plan-now' : 'fwa-plan-todo';
      return el('li', { class: now }, stateDot(state.kind, state.said), el('span', {}, item.text));
    }),
  );
}

const STANDINGS: { readonly [standing in TaskStanding]: StateKind } = {
  Pending: 'idle',
  InProgress: 'run',
  Done: 'ok',
  Waiting: 'wait',
  Running: 'run',
  Succeeded: 'ok',
  Failed: 'fail',
  Skipped: 'idle',
  Cancelled: 'idle',
};

/**
 * A plan's graph (20.8): its tasks by stage, each with a dot that says how it
 * stands, who does it, and what it waits for. The tasks of a stage wait for
 * none of one another.
 */
export function planGraph(rows: readonly PlanRow[]): HTMLElement {
  const stages = [...new Set(rows.map((row) => row.stage))];
  return el(
    'ol',
    { class: 'plan-graph' },
    ...stages.map((stage) =>
      el(
        'li',
        { class: 'plan-stage', 'data-stage': String(stage + 1) },
        el('span', { class: 'plan-stage-name' }, `Stage ${stage + 1}`),
        el(
          'ul',
          { class: 'fwa-plan plan-list' },
          ...rows
            .filter((row) => row.stage === stage)
            .map((row) =>
              el(
                'li',
                { 'data-task': row.id, class: row.standing === 'Done' || row.standing === 'Succeeded' ? 'fwa-plan-done' : row.standing === 'InProgress' || row.standing === 'Running' ? 'fwa-plan-now' : 'fwa-plan-todo' },
                stateDot(STANDINGS[row.standing], row.said),
                el(
                  'span',
                  { class: 'plan-task' },
                  el('span', {}, row.text),
                  el('span', { class: 'plan-who' }, ` ${row.id} · ${row.who}${row.after.length === 0 ? '' : ` · after ${row.after.join(', ')}`}`),
                ),
              ),
            ),
        ),
      ),
    ),
  );
}

const DELIVERY: readonly { readonly id: Priority; readonly label: string }[] = [
  { id: 'Next', label: 'After this step' },
  { id: 'Interrupt', label: 'Now' },
  { id: 'Later', label: 'When idle' },
];

const NOTICE_TONES: { readonly [tone in Extract<ChatItem, { kind: 'Notice' }>['tone']]: NoticeTone } = { Info: 'info', Warning: 'warning', Error: 'error' };
const ORIGINS: { readonly [origin in ToolCard['origin']]: 'model' | 'code' | 'system' } = { Model: 'model', Code: 'code', System: 'system' };
/** Lines of a diff shown in an opened tool line; the whole diff is one click away. */
const DIFF_PREVIEW = 14;
const TAIL_LINES = 12;

function withClass<T extends HTMLElement>(node: T, ...classes: string[]): T {
  node.classList.add(...classes);
  return node;
}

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

function controls(root: Element): Element[] {
  return [...root.querySelectorAll('button, summary, a[href], [tabindex]')];
}

/** The items in blocks: a run of tool calls is one block, on one rail; anything else is a block of its own. */
function blocksOf(items: readonly ChatItem[]): ChatItem[][] {
  const blocks: ChatItem[][] = [];
  for (const item of items) {
    const last = blocks[blocks.length - 1];
    if (item.kind === 'Tool' && last !== undefined && last[0]?.kind === 'Tool') last.push(item);
    else blocks.push([item]);
  }
  return blocks;
}

function turnNumber(label: string): number | undefined {
  const found = /(\d+)/.exec(label);
  return found === null ? undefined : Number(found[1]);
}

function toolBody(card: ToolCard): Node[] {
  const body: Node[] = [];
  const detail = card.detail;
  switch (detail.kind) {
    case 'Plain':
      if (detail.text !== '') body.push(scrolled(detail.text, 'fwa-code', 'Input'));
      break;
    case 'Diff': {
      body.push(diffBlock(detail.path, detail.lines.slice(0, DIFF_PREVIEW)));
      const more = detail.lines.length - DIFF_PREVIEW;
      if (more > 0) body.push(el('p', { class: 'fwa-tool-note' }, `${more} more lines`));
      break;
    }
    case 'Terminal': {
      const prompt = detail.language === 'Shell' ? '$ ' : `${detail.language.toLowerCase()}> `;
      const source = el('pre', { class: 'fwa-code fwa-code--terminal' }, el('span', { class: 'fwa-terminal-prompt', 'aria-hidden': 'true' }, prompt), detail.source);
      scrollable(source, 'Command');
      body.push(source);
      if (card.output !== '') body.push(scrolled(outputTail(card.output, TAIL_LINES), 'fwa-code fwa-code--terminal fwa-code--output', 'Output'));
      break;
    }
    case 'Todo':
      body.push(planList(detail.items));
      break;
  }
  if (card.output !== '' && detail.kind !== 'Terminal') body.push(scrolled(card.output, 'fwa-code', 'Output'));
  const changed = changedLine(card);
  if (changed !== '') body.push(el('p', { class: 'fwa-tool-note' }, changed));
  return body;
}

interface Block {
  readonly items: readonly ChatItem[];
  readonly node: HTMLElement;
}

export class Chat {
  private readonly context: ViewContext;
  private readonly hooks: ChatHooks;
  private readonly agents: AgentCache;
  private readonly scroller = need('#chat-scroll', HTMLElement);
  private readonly list = need('#items', HTMLElement);
  private readonly streaming = need('#streaming', HTMLElement);
  private readonly working = need('#working', HTMLElement);
  private readonly workingWhat = el('span', { class: 'working-what' });
  private readonly composer = need('#composer', HTMLFormElement);
  readonly input = need('#input', HTMLTextAreaElement);
  private readonly sendButton = need('#send', HTMLButtonElement);
  private readonly attachButton = need('#attach', HTMLButtonElement);
  private readonly attachInput = need('#attach-input', HTMLInputElement);
  private readonly attachProblem = need('#attach-problem', HTMLElement);
  private readonly attachList = need('#attachments', HTMLElement);
  private readonly contextSlot = need('#context', HTMLElement);
  private readonly ring = contextRing();
  private readonly delivery: MenuButton;
  private readonly deliveryText = el('span', { class: 'prio-text' }, DELIVERY[0]?.label ?? '');
  private readonly sendTip: Tooltip;
  private readonly empty: HTMLElement;
  private blocks: Block[] = [];
  private readonly expanded = new Set<string>();
  private priority: Priority = 'Next';
  private attached: { readonly image: Attachment; readonly thumbnail: string }[] = [];
  private nextAttachment = 1;
  private sending = false;
  private connected = true;
  private view: ConversationView | undefined;
  /** The agent this chat is of, and the composer writes to: known from `reset`, before its first view comes. */
  private conversation: ActorId;

  constructor(context: ViewContext, hooks: ChatHooks, agents: AgentCache, suggestion: string | undefined) {
    this.context = context;
    this.conversation = context.info.main;
    this.hooks = hooks;
    this.agents = agents;
    this.empty = emptyState({
      title: 'No messages yet',
      body: 'Describe a task to start.',
      ...(suggestion === undefined ? {} : { action: { label: suggestion.replace(/\.$/, ''), attributes: { id: 'suggestion' }, onClick: () => this.sendText(suggestion) } }),
      attributes: { id: 'empty' },
    });
    this.empty.hidden = true;
    this.list.before(this.empty);
    // The pulse says that a turn runs; the line says only what it does now, Thinking or the call it makes.
    this.working.replaceChildren(stateDot('run', ''), visuallyHidden('Working: '), this.workingWhat);

    const info = context.info;
    this.attachInput.accept = acceptedTypes(info.images);
    makeIconButton(this.attachButton, 'attach', `Attach images · ${describeImageLimits(info.images)}`);
    this.sendTip = makeIconButton(this.sendButton, 'send', 'Send');
    this.delivery = new MenuButton({
      content: [this.deliveryText],
      name: `Delivery: ${DELIVERY[0]?.label ?? ''}`,
      items: DELIVERY,
      checked: 'Next',
      up: true,
      className: 'prio-button',
      onChoose: (id) => {
        const chosen = DELIVERY.find((entry) => entry.id === id);
        if (chosen === undefined) return;
        this.priority = chosen.id;
        this.deliveryText.textContent = chosen.label;
        this.delivery.setName(`Delivery: ${chosen.label}`);
        this.delivery.setChecked(chosen.id);
      },
    });
    document.querySelector('#delivery')?.replaceChildren(this.delivery.element);

    this.composer.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.sendButton.getAttribute('data-mode') === 'stop') this.stop();
      else void this.send();
    });
    this.input.addEventListener('keydown', (event) => {
      if (composerAction(composerKey(event)) === 'Send') {
        event.preventDefault();
        void this.send();
      }
    });
    this.input.addEventListener('input', () => this.renderControls());
    this.attachButton.addEventListener('click', () => this.attachInput.click());
    this.attachInput.addEventListener('change', () => {
      const files = [...(this.attachInput.files ?? [])];
      this.attachInput.value = '';
      void this.attach(files);
    });
    this.input.addEventListener('paste', (event) => {
      const data = event.clipboardData;
      if (data === null) return;
      // Some browsers list a pasted file only among the items, not in `files`.
      const files = data.files.length > 0 ? [...data.files] : [...data.items].flatMap((item) => (item.kind === 'file' ? [item.getAsFile()].filter((file) => file !== null) : []));
      if (files.length > 0) void this.attach(files);
    });
  }

  /** The chat of another agent: what was drawn goes, and the composer names who it writes to. */
  reset(conversation: ActorId): void {
    this.blocks = [];
    this.list.replaceChildren();
    this.expanded.clear();
    this.streaming.textContent = '';
    this.streaming.hidden = true;
    this.empty.hidden = true;
    this.view = undefined;
    this.conversation = conversation;
    const log = conversation === this.context.info.directory;
    this.composer.hidden = log;
    const name = `Message ${conversation}`;
    this.input.placeholder = name;
    this.input.setAttribute('aria-label', name);
    this.contextSlot.replaceChildren();
    this.refreshContext(conversation);
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
    this.renderControls();
  }

  isConnected(): boolean {
    return this.connected;
  }

  render(view: ConversationView, live: boolean): void {
    // Undefined just after a reset, which read the agent's context itself.
    const stops = this.view?.stops;
    this.view = view;
    const nearEnd = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 160;
    const blocks = blocksOf(view.items);
    blocks.forEach((items, index) => {
      const had = this.blocks[index];
      if (had !== undefined && had.items.length === items.length && had.items.every((item, at) => item === items[at])) return;
      const node = this.block(items);
      if (had === undefined) {
        this.list.append(node);
      } else {
        const focused = focusedWithin(had.node);
        const at = focused === undefined ? -1 : controls(had.node).indexOf(focused);
        had.node.replaceWith(node);
        const again = at < 0 ? undefined : controls(node)[at];
        if (again instanceof HTMLElement) again.focus();
      }
      if (live) for (const item of items.slice(had?.items.length ?? 0)) this.announce(item);
      this.blocks[index] = { items, node };
    });
    for (const gone of this.blocks.splice(blocks.length)) gone.node.remove();
    this.streaming.textContent = view.streaming;
    this.streaming.hidden = view.streaming === '';
    this.renderControls();
    // A turn that ended changed what the agent has used.
    if (stops !== undefined && view.stops !== stops) this.refreshContext(view.conversation);
    this.empty.hidden = !(live && view.conversation === this.context.info.main && view.items.length === 0 && view.streaming === '' && view.activity !== 'Working');
    if (nearEnd) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  /** Send, Stop or Offline in one place, and the line that says what the agent is doing. */
  renderControls(): void {
    const view = this.view;
    const working = view?.activity === 'Working';
    const isMain = this.conversation === this.context.info.main;
    const mode = !this.connected ? 'offline' : working && isMain && this.input.value.trim() === '' && this.attached.length === 0 ? 'stop' : this.input.value.trim() === '' ? 'idle' : 'send';
    if (this.sendButton.getAttribute('data-mode') !== mode) {
      this.sendButton.setAttribute('data-mode', mode);
      this.sendButton.querySelector('svg')?.replaceWith(icon(mode === 'stop' ? 'stop' : 'send'));
      this.sendTip.setText(mode === 'stop' ? 'Stop' : mode === 'offline' ? 'Offline' : 'Send');
    }
    this.sendButton.setAttribute('aria-disabled', String(mode === 'offline' || mode === 'idle' || this.sending));
    document.querySelector('#app')?.setAttribute('data-running', String(working));
    this.working.hidden = !working;
    const step = view === undefined ? '' : currentStep(view);
    if (this.workingWhat.textContent !== step) this.workingWhat.textContent = step;
  }

  focusInput(): void {
    if (!this.composer.hidden) this.input.focus();
  }

  /** Marks a tool line for a moment and gives it the focus: Go to call from a run. */
  flash(key: string): void {
    const line = [...this.list.querySelectorAll<HTMLElement>('.fwa-tool')].find((one) => one.getAttribute('data-key') === key);
    if (line === undefined) return;
    line.scrollIntoView({ block: 'center' });
    line.classList.add('fwa-tool-flash');
    setTimeout(() => line.classList.remove('fwa-tool-flash'), 1200);
    line.querySelector<HTMLElement>('.fwa-tool-toggle')?.focus();
  }

  /** Stops the main agent's turn: Stop in the composer, Escape, or Stop all. */
  stop(): void {
    this.context.api.stop().then(
      () => this.context.announcer.say('Stopping', 'polite'),
      (cause: unknown) => this.context.say(`Couldn't stop: ${message(cause)}`, true),
    );
  }

  private refreshContext(conversation: ActorId): void {
    if (conversation === this.context.info.directory) return;
    void this.agents.read(conversation).then((info) => {
      if (this.conversation !== conversation) return;
      if (info === undefined || info.kind !== 'Agent' || !limited(info.limits.tokens)) {
        this.contextSlot.replaceChildren();
        return;
      }
      this.ring.update(info.usage.tokens, info.limits.tokens, `Tokens ${formatCompact(info.usage.tokens)} / ${formatCompact(info.limits.tokens)}`);
      if (this.ring.element.parentElement !== this.contextSlot) this.contextSlot.replaceChildren(this.ring.element);
    });
  }

  private block(items: readonly ChatItem[]): HTMLElement {
    const first = items[0];
    if (first !== undefined && first.kind === 'Tool') return toolGroup(items.flatMap((item) => (item.kind === 'Tool' ? [this.toolLine(item)] : [])));
    if (first === undefined) return el('div');
    return this.item(first);
  }

  private toolLine(card: ToolCard): HTMLLIElement {
    const facts = toolLineFacts(card);
    const detail = card.detail;
    const agent = facts.agent;
    const running = card.status === 'Running' || card.status === 'Proposed';
    const line = toolLine({
      verb: facts.verb,
      object: facts.object,
      result: facts.result,
      ...(detail.kind === 'Terminal' ? { run: { label: `Open run: ${runLabel(detail)}`, onOpen: () => this.hooks.openRun(card.key) } } : {}),
      ...(facts.diff === undefined ? {} : { diff: { added: facts.diff.added, removed: facts.diff.removed, label: `diff of ${facts.diff.path}`, onOpen: () => this.hooks.openDiff(facts.diff?.path ?? '') } }),
      ...(agent !== '' && ActorIdBrand.is(agent)
        ? { agent: { name: agent, onOpen: () => this.context.open(agent), decorate: (link: HTMLButtonElement) => this.context.card.attach(link, () => this.hooks.facts(agent)) } }
        : {}),
      origin: ORIGINS[card.origin],
      expanded: this.expanded.has(card.key),
      onToggle: (open) => {
        if (open) this.expanded.add(card.key);
        else this.expanded.delete(card.key);
      },
      body: () => toolBody(card),
      ...(running && card.output !== '' ? { peek: outputTail(card.output, 3) } : {}),
      attributes: { 'data-key': card.key, 'data-status': card.status },
    });
    if (facts.verboseOnly) line.classList.add('verbose-only');
    return line;
  }

  private item(item: ChatItem): HTMLElement {
    switch (item.kind) {
      case 'User':
        return withClass(chatMessage('user', [typed(item.text), ...(item.images === 0 ? [] : [el('p', { class: 'msg-images' }, item.images === 1 ? '1 image' : `${item.images} images`)])]), 'msg-user');
      case 'Assistant':
        return withClass(chatMessage('agent', [markdown(item.text)]), 'msg-agent');
      case 'Tool':
        return toolGroup([this.toolLine(item)]);
      case 'Turn': {
        const status = item.card.status;
        if (status === 'Failed' || status === 'Denied' || status === 'OutcomeUnknown') return toolGroup([this.toolLine(item.card)]);
        const turn = turnNumber(item.label);
        const actions = turn === undefined || this.conversation !== this.context.info.main ? [] : [iconButton('diff', `Diff of turn ${turn}`, { onClick: () => this.hooks.turnDiff(turn) }), iconButton('rewind', `Rewind to turn ${turn}…`, { onClick: () => this.hooks.rewind(turn) })];
        return withClass(turnDivider(item.label, {}, actions), 'turn');
      }
      case 'Notice':
        return notice(item.text, {
          tone: NOTICE_TONES[item.tone],
          ...(item.more === '' ? {} : { more: { summary: 'Details', text: item.more } }),
          ...(item.retry ? { action: { label: 'Retry', onClick: () => this.sendAgain() } } : {}),
        });
      case 'Link': {
        const target = item.conversation;
        const link = button(target, { variant: 'link', onClick: () => this.context.open(target) });
        this.context.card.attach(link, () => this.hooks.facts(target));
        return el('p', { class: 'chat-link' }, item.label, link, item.text);
      }
      case 'Stopped':
        return el('p', { class: `fwa-divider stopped${item.completed ? '' : ' stopped-fail'}` }, el('span', { class: 'fwa-divider-text' }, item.text));
    }
  }

  /** Reads out the end of a turn and a failure in a conversation followed live (A6); the words as they stream are not. */
  private announce(item: ChatItem): void {
    if (item.kind === 'Stopped') this.context.announcer.say(item.text, 'polite');
    else if (item.kind === 'Notice' && item.tone === 'Error') this.context.announcer.say(item.text, 'assertive');
  }

  /** Puts the last message back in the composer, to be sent again as it is or changed. */
  private sendAgain(): void {
    const last = this.view?.items.findLast((item) => item.kind === 'User');
    if (last !== undefined && last.kind === 'User') this.input.value = last.text;
    this.input.focus();
    this.renderControls();
  }

  private sendText(text: string): void {
    this.input.value = text;
    this.input.focus();
    void this.send();
  }

  private attachSays(text: string): void {
    this.attachProblem.textContent = text;
  }

  private async attach(files: readonly File[]): Promise<void> {
    const limits = this.context.info.images;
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
      const fits = this.context.api.fits(this.input.value, [...this.attached.map((entry) => entry.image.bytes), taken.value.bytes]);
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
    if (added.length > 0) this.context.announcer.say(`${added.join(', ')} attached`, 'polite');
    this.renderControls();
  }

  private renderAttachments(): void {
    this.attachList.hidden = this.attached.length === 0;
    this.attachList.replaceChildren(
      ...this.attached.map(({ image, thumbnail }) =>
        el(
          'li',
          { class: 'attachment' },
          el('img', { src: thumbnail, alt: '' }),
          el('span', { class: 'attachment-name' }, describeAttachment(image)),
          iconButton('close', `Remove ${image.name}`, { attributes: { 'data-attachment': String(image.id) }, onClick: () => this.detach(image.id) }),
        ),
      ),
    );
  }

  /** Removes one image; the focus goes to the next one's remove button, or the one before, or Attach. */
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
    this.context.announcer.say(`${removed.image.name} removed`, 'polite');
    this.renderControls();
  }

  private clearAttachments(): void {
    for (const entry of this.attached) URL.revokeObjectURL(entry.thumbnail);
    this.attached = [];
    this.renderAttachments();
  }

  private async send(): Promise<void> {
    if (this.sending) return;
    if (!this.connected) {
      this.context.announcer.say('Offline: kept, not sent', 'polite');
      return;
    }
    const text = this.input.value;
    if (text.trim() === '') {
      if (this.attached.length > 0) this.attachSays('Add text to send images');
      return;
    }
    const conversation = this.conversation;
    const toMain = conversation === this.context.info.main;
    const line = userLine(text);
    if (line.kind === 'Command' && this.attached.length > 0) {
      this.attachSays("Commands can't carry images");
      return;
    }
    if (!toMain && this.attached.length > 0) {
      this.attachSays('Images go to main only');
      return;
    }
    // A template expands to a message for main (30.2): there is no command for another agent.
    if (!toMain && line.kind === 'Command') {
      this.attachSays('Commands go to main only');
      return;
    }
    this.sending = true;
    this.renderControls();
    try {
      // A `//` line is text with one `/` removed, to any agent.
      if (!toMain) await this.context.api.sendTo(conversation, line.kind === 'Text' ? line.text : text, this.priority);
      else if (line.kind === 'Command') await this.context.api.command(text, this.priority);
      else await this.context.api.send(line.text, this.attached.map((entry) => entry.image.bytes), this.priority);
      this.input.value = '';
      this.clearAttachments();
      this.attachSays('');
      this.context.announcer.say('Message sent', 'polite');
    } catch (cause) {
      this.context.say(`Not sent: ${message(cause)}`, true);
    } finally {
      this.sending = false;
      this.renderControls();
    }
  }
}
