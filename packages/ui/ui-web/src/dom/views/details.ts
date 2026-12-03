// The Details view (design 32.3, UI4 and UI5), loaded on first use. For an
// agent: its status, brief and result, what it has used against its budget,
// its children, its judges, its workspace layer as a diff against the layer
// it was forked from and whether its parent has merged it, and the two things
// a person may ask of it: a message, and to stop. For a workflow: its nodes as
// a graph laid out in layers, each node's state and agent, each edge with
// what it carries, and to cancel it. Both asks go through the session's own
// functions, which say why when they refuse; nothing here widens a sandbox, a
// grant or a policy.

import type { ActorId, Priority } from '@fwa/core';
import type { client } from '@fwa/codec';
import { GraphView, button, dataTable, diffBlock, el, keepFocus, openDialog, scrollable, statusBadge, usageMeter } from '@fwa/design';
import type { Child, GraphEdge as DrawnEdge, GraphNode as DrawnNode, Tone } from '@fwa/design';
import { childrenOf } from '../../pure/agents.ts';
import { parseUnified } from '../../pure/unified.ts';
import { COMPOSER_HELP, composerAction } from '../../pure/composer-key.ts';
import { composerKey } from '../composer-key.ts';
import { describeMergeState, emptyView, foldEvents, mergeStateOf } from '../../pure/view.ts';
import { formatCount, formatQuantity, formatUsage } from '../../pure/format.ts';
import { markdown } from '../markdown.ts';
import type { MergeState } from '../../pure/view.ts';
import { describeNodeState, workflowDag } from '../../pure/workflow-dag.ts';
import type { NodeState } from '@fwa/core';
import type { LazyView, ViewContext } from './context.ts';
import { message, readAll } from './context.ts';

/** The most of a parent's log read to find whether it merged a child. */
const PARENT_EVENTS = 20_000;

type Held =
  | { readonly kind: 'Reading' }
  | { readonly kind: 'Failed'; readonly detail: string }
  | { readonly kind: 'Read'; readonly info: client.AgentInfo };

type Layer = { readonly kind: 'Reading' } | { readonly kind: 'Failed'; readonly detail: string } | { readonly kind: 'Read'; readonly layer: client.LayerDiff };

function nodeTone(state: NodeState): Tone {
  switch (state.kind) {
    case 'Blocked':
      return 'neutral';
    case 'Ready':
      return 'info';
    case 'Preparing':
    case 'Running':
      return 'running';
    case 'Succeeded':
      return 'success';
    case 'Failed':
      return 'danger';
    case 'Skipped':
    case 'Cancelled':
      return 'warning';
  }
}

function childTone(status: client.ChildInfo['status']): Tone {
  return status === 'Succeeded' ? 'success' : status === 'Failed' ? 'danger' : status === 'Cancelled' || status === 'Cancelling' ? 'warning' : 'running';
}

/** A limit no session sets is shown as none. */
function limited(limit: number): boolean {
  return limit > 0 && limit < 2 ** 50;
}

function dollars(micro: number): string {
  return formatQuantity(micro, '{microUSD}');
}

function section(id: string, heading: string, ...children: Child[]): HTMLElement {
  return el('section', { class: 'details-section', 'aria-labelledby': id }, el('h3', { id }, heading), ...children);
}

function facts(rows: readonly (readonly [string, Child])[]): HTMLElement {
  const list = el('dl', { class: 'facts' });
  for (const [term, value] of rows) list.append(el('dt', {}, term), el('dd', {}, value));
  return list;
}

export class DetailsView implements LazyView {
  private readonly context: ViewContext;
  private readonly pane: HTMLElement;
  private readonly summary = el('div', { class: 'details-summary' });
  private readonly asks = el('div', { class: 'details-asks' });
  private readonly layerBox = el('div', { class: 'details-layer' });
  private readonly graphView: GraphView;
  private conversation: ActorId | undefined;
  private held: Held = { kind: 'Reading' };
  private layer: Layer = { kind: 'Reading' };
  private merge: MergeState | undefined;
  private readAt = -1;
  private reading = false;
  private generation = 0;
  private text: HTMLTextAreaElement | undefined;

  constructor(context: ViewContext, pane: HTMLElement) {
    this.context = context;
    this.pane = pane;
    this.graphView = new GraphView({
      label: 'The nodes of this workflow',
      onOpenNode: (id) => this.openNode(id),
      onOpenEdge: (id) => this.openEdge(id),
      linksLabel: 'The edges, as a list',
    });
    this.pane.replaceChildren(this.summary, this.asks, this.layerBox);
  }

  /** The tab opened, or the conversation changed under it: everything is read afresh. */
  show(): void {
    const conversation = this.context.view().conversation;
    const fresh = conversation !== this.conversation;
    this.conversation = conversation;
    this.generation += 1;
    if (fresh) {
      this.held = { kind: 'Reading' };
      this.layer = { kind: 'Reading' };
      this.merge = undefined;
      this.text = undefined;
      this.asks.replaceChildren();
    }
    this.readAt = -1;
    this.draw();
    void this.read(conversation, this.generation, true);
  }

  /** The conversation's events moved on: what they show is drawn again, and what the session holds is asked again. */
  update(): void {
    if (this.conversation !== this.context.view().conversation) return;
    this.draw();
    if (!this.reading && this.readAt !== this.context.view().next) void this.read(this.conversation, this.generation, false);
  }

  private async read(conversation: ActorId, generation: number, whole: boolean): Promise<void> {
    if (this.context.view().conversation === this.context.info.directory) {
      this.held = { kind: 'Failed', detail: 'The session directory is a log of the graph: it is not an agent.' };
      this.draw();
      return;
    }
    this.reading = true;
    const at = this.context.view().next;
    try {
      const info = await this.context.api.agent(conversation);
      if (generation !== this.generation) return;
      this.held = { kind: 'Read', info };
      this.readAt = at;
      this.draw();
      if (info.kind === 'Agent' && (whole || this.layer.kind !== 'Read')) {
        try {
          const layer = await this.context.api.layer(conversation);
          if (generation !== this.generation) return;
          this.layer = { kind: 'Read', layer };
        } catch (cause) {
          if (generation !== this.generation) return;
          this.layer = { kind: 'Failed', detail: message(cause) };
        }
        if (info.task.kind === 'Delegated') {
          try {
            const events = await readAll(this.context.api, info.task.parent, PARENT_EVENTS);
            if (generation !== this.generation) return;
            this.merge = mergeStateOf(foldEvents(emptyView(info.task.parent), events), conversation);
          } catch (cause) {
            if (generation !== this.generation) return;
            this.merge = { kind: 'MergeFailed', detail: `its parent's log cannot be read: ${message(cause)}` };
          }
        }
        this.draw();
        this.drawLayer();
      }
    } catch (cause) {
      if (generation !== this.generation) return;
      this.held = { kind: 'Failed', detail: message(cause) };
      this.draw();
    } finally {
      if (generation === this.generation) this.reading = false;
    }
  }

  private draw(): void {
    const held = this.held;
    keepFocus(this.summary, () => {
      if (held.kind === 'Reading') {
        this.summary.replaceChildren(el('p', { class: 'details-note' }, 'Reading…'));
      } else if (held.kind === 'Failed') {
        this.summary.replaceChildren(el('p', { class: 'details-note view-problem' }, held.detail));
        this.asks.replaceChildren();
        this.layerBox.replaceChildren();
      } else if (held.info.kind === 'Agent') {
        this.summary.replaceChildren(...this.agent(held.info));
      } else {
        this.summary.replaceChildren(...this.workflow(held.info));
      }
    });
    if (held.kind === 'Read') this.drawAsks(held.info);
  }

  // --- an agent ---

  private agent(info: Extract<client.AgentInfo, { readonly kind: 'Agent' }>): HTMLElement[] {
    const view = this.context.view();
    const entry = this.context.graph().conversations.find((candidate) => candidate.id === info.id);
    const state = entry?.state ?? (view.activity === 'Stopped' ? 'Stopped' : 'Running');
    const task: Child = info.task.kind === 'Root' ? "The session's main agent: its task is what the user sends it." : this.link(info.task.parent, 'Details', `Delegated by ${info.task.parent}`);
    const parts: HTMLElement[] = [
      section(
        'details-status',
        'Status',
        facts([
          ['State', statusBadge(state, /fail|cancel/i.test(state) ? 'danger' : /complete|succe/i.test(state) ? 'success' : 'running')],
          ['Role', info.role],
          ['Model', `${info.model.provider}/${info.model.model}`],
          ['Task', task],
          ['Conversation', this.link(info.id, 'Conversation', `${view.items.filter((item) => item.kind === 'Tool').length} tool calls, ${view.items.length} entries`)],
        ]),
      ),
    ];
    if (info.task.kind === 'Delegated') {
      const brief = info.task.brief;
      parts.push(
        section(
          'details-brief',
          'Brief',
          el('p', { class: 'details-objective' }, brief.objective),
          el('p', {}, `Acceptance checks: ${brief.acceptance.map((check) => `${check.name} (${check.kind === 'ModelJudged' ? 'judged by a model' : 'a program'})`).join(', ')}.`),
          el('p', {}, `Boundaries: ${brief.boundaries.kind === 'ReadOnly' ? 'read only' : `may write ${brief.boundaries.paths.join(', ')}`}. At most ${brief.stepCap} steps.`),
        ),
      );
    }
    // The answer shown is the last one given, which may be of a turn before the one that stopped: its turn is named.
    const answered = view.items.findLastIndex((item) => item.kind === 'Assistant');
    const turn = view.items.slice(0, Math.max(answered, 0)).filter((item) => item.kind === 'User').length;
    const heading = view.reply === '' ? 'Last answer' : turn === 0 ? 'Last answer' : `Last answer (turn ${turn})`;
    parts.push(section('details-result', heading, view.reply === '' ? el('p', { class: 'details-note' }, 'No answer yet.') : markdown(view.reply, 'details-reply'), view.stopped === '' ? '' : el('p', {}, view.stopped)));
    const usage = info.usage;
    const limits = info.limits;
    parts.push(
      section(
        'details-usage',
        'Cost and budget',
        el(
          'div',
          { class: 'meters' },
          limited(limits.tokens) ? usageMeter('Tokens', usage.tokens, limits.tokens, formatUsage(usage.tokens, limits.tokens, 'tokens')) : el('p', {}, `${formatCount(usage.tokens)} tokens, with no limit`),
          limited(limits.spend) ? usageMeter('Spend', usage.spend, limits.spend, `${dollars(usage.spend)} of ${dollars(limits.spend)}`) : el('p', {}, `${dollars(usage.spend)}, with no limit`),
          limited(limits.modelTurns) ? usageMeter('Model turns', usage.modelTurns, limits.modelTurns, formatUsage(usage.modelTurns, limits.modelTurns, 'model turns')) : el('p', {}, `${formatCount(usage.modelTurns)} model turns`),
        ),
        usage.reservedTokens + usage.reservedSpend > 0 ? el('p', {}, `Set aside for children until they report: ${usage.reservedTokens} tokens, ${dollars(usage.reservedSpend)}.`) : '',
      ),
    );
    const children = info.children;
    const started = childrenOf(this.context.graph(), info.id);
    if (children.length > 0 || started.length > 0) {
      const rows = children.map((child) => ({ key: child.id, cells: [this.link(child.id, 'Details', child.id), statusBadge(child.status, childTone(child.status)), `${child.budget.tokens} tokens, ${dollars(child.budget.spend)}`] }));
      for (const entry of started) if (!children.some((child) => child.id === entry.id)) rows.push({ key: entry.id, cells: [this.link(entry.id, 'Details', entry.id), statusBadge(entry.state, 'neutral'), entry.conversation === 'Workflow' ? 'a workflow' : ''] });
      parts.push(section('details-children', 'Children', dataTable('The agents and workflows it started', [{ key: 'id', label: 'Child' }, { key: 'status', label: 'Status' }, { key: 'budget', label: 'Budget' }], rows, { captionHidden: true })));
    }
    if (view.judgments.length > 0) {
      parts.push(
        section(
          'details-judges',
          'Judges',
          dataTable(
            'The acceptance checks a judge model was asked about',
            [{ key: 'name', label: 'Check' }, { key: 'status', label: 'Verdict' }, { key: 'said', label: 'What the judge said' }],
            view.judgments.map((judgment) => ({
              key: judgment.key,
              cells: [el('span', {}, judgment.name, el('br'), el('span', { class: 'node-detail' }, judgment.criterion)), statusBadge(judgment.status === 'Succeeded' ? 'passed' : judgment.status === 'Running' ? 'judging' : 'not passed', judgment.status === 'Succeeded' ? 'success' : judgment.status === 'Running' ? 'running' : 'danger'), judgment.verdict],
            })),
            { captionHidden: true },
          ),
        ),
      );
    }
    return parts;
  }

  private drawLayer(): void {
    const held = this.held;
    if (held.kind !== 'Read' || held.info.kind !== 'Agent') {
      this.layerBox.replaceChildren();
      return;
    }
    const layer = this.layer;
    const merge = this.merge === undefined ? (held.info.task.kind === 'Root' ? 'The main agent is not merged into another.' : 'Reading…') : describeMergeState(this.merge);
    const parts: Child[] = [facts([['Layer', held.info.layer], ['Merge state', merge]])];
    if (layer.kind === 'Reading') parts.push(el('p', { class: 'details-note' }, 'Reading the diff…'));
    else if (layer.kind === 'Failed') parts.push(el('p', { class: 'details-note' }, `The diff cannot be read: ${layer.detail}`));
    else if (layer.layer.kind === 'NoBase') parts.push(el('p', { class: 'details-note' }, layer.layer.reason));
    else {
      const files = parseUnified(layer.layer.diff);
      parts.push(el('p', {}, `Against layer ${layer.layer.base}: ${files.length === 0 ? 'nothing changed.' : `${files.length} file${files.length === 1 ? '' : 's'} changed.`}${layer.layer.complete ? '' : ' The diff is cut short.'}`));
      for (const file of files) parts.push(file.note === '' ? diffBlock(file.path, file.lines) : el('p', {}, `${file.path}: ${file.note}`));
    }
    keepFocus(this.layerBox, () => this.layerBox.replaceChildren(section('details-layer-heading', 'Workspace layer', ...parts)));
  }

  // --- a workflow ---

  private workflow(info: Extract<client.AgentInfo, { readonly kind: 'Workflow' }>): HTMLElement[] {
    const dag = workflowDag(info.workflow, this.context.view().workflow);
    const W = 200;
    const H = 58;
    const GX = 70;
    const GY = 24;
    const x = (column: number): number => 16 + column * (W + GX);
    const y = (row: number): number => 16 + row * (H + GY);
    const at = new Map(dag.nodes.map((node) => [node.id, node]));
    const nodes: DrawnNode[] = dag.nodes.map((node) => {
      const said = describeNodeState(node.state);
      const agent = node.agents[node.agents.length - 1];
      return {
        id: `node:${node.id}`,
        x: x(node.column),
        y: y(node.row),
        width: W,
        height: H,
        title: node.id.length > 24 ? `…${node.id.slice(-23)}` : node.id,
        subtitle: `${said.word} · ${node.role}`,
        tone: nodeTone(node.state),
        description: `Node ${node.id}, ${said.word}${said.detail === '' ? '' : `: ${said.detail}`}.${node.result ? ' Its output is a result of the workflow.' : ''} ${agent === undefined ? 'It has no agent yet.' : `Opens its agent, ${agent}.`}`,
        dashed: node.state.kind === 'Blocked' || node.state.kind === 'Skipped',
      };
    });
    const edges: DrawnEdge[] = [];
    for (const edge of dag.edges) {
      const from = at.get(edge.from);
      const to = at.get(edge.to);
      if (from === undefined || to === undefined) continue;
      const sx = x(from.column) + W;
      const sy = y(from.row) + H / 2;
      const tx = x(to.column);
      const ty = y(to.row) + H / 2;
      const mid = (sx + tx) / 2;
      edges.push({
        id: `edge:${edge.id}`,
        path: `M ${sx} ${sy} C ${mid} ${sy}, ${mid} ${ty}, ${tx - 6} ${ty}`,
        kind: 'data',
        arrow: true,
        description: `${edge.from} gives ${edge.input} to ${edge.to}: ${edge.payload.kind === 'Carried' ? 'carried' : 'waiting'}`,
      });
    }
    this.graphView.update(x(Math.max(1, dag.columns)) + 16, y(Math.max(1, dag.rows)) + 16, nodes, edges);
    const spawner = this.link(info.spawner, 'Details', info.spawner);
    const nodeRows = dag.nodes.map((node) => {
      const said = describeNodeState(node.state);
      const agent = node.agents[node.agents.length - 1];
      return {
        key: node.id,
        className: `node-${said.word}`,
        cells: [
          el('span', {}, node.id, el('br'), el('span', { class: 'node-detail' }, node.objective)),
          el('span', {}, statusBadge(said.word, nodeTone(node.state)), said.detail === '' ? '' : el('span', { class: 'node-detail' }, el('br'), said.detail)),
          String(node.attempts),
          agent === undefined ? 'none yet' : this.link(agent, 'Conversation', agent),
        ],
      };
    });
    const edgeList = el('ul', { class: 'edges' });
    for (const edge of dag.edges) {
      const payload = edge.payload.kind === 'Carried' ? edge.payload.text : '';
      const detail = el('details', { class: 'edge', 'data-edge': edge.id }, el('summary', { 'data-key': `edge:${edge.id}` }, `${edge.from} → ${edge.to}, as ${edge.input}: `, edge.payload.kind === 'Carried' ? 'carried' : 'waiting for its node'));
      if (payload !== '') {
        const pre = el('pre', { class: 'fwa-code' }, payload);
        scrollable(pre, `What ${edge.from} gives ${edge.to}`);
        detail.append(pre);
      }
      edgeList.append(el('li', {}, detail));
    }
    for (const input of dag.supplied) edgeList.append(el('li', {}, el('details', { class: 'edge' }, el('summary', { 'data-key': `input:${input.node}:${input.input}` }, `Supplied → ${input.node}, as ${input.input}`), el('pre', { class: 'fwa-code' }, input.text))));
    return [
      section('details-status', 'Status', facts([['State', statusBadge(info.status === 'Finished' ? this.context.view().stopped || 'Finished' : info.status, info.status === 'Running' ? 'running' : 'neutral')], ['Started by', spawner], ['Used', `${info.tokens} tokens, ${dollars(info.spend)}`]])),
      section('details-dag', 'Graph of nodes', el('p', { class: 'graph-summary' }, 'Each column runs after the one before it. Choose a node to open its agent; the arrow keys move between the nodes.'), this.graphView.element),
      section('details-nodes', 'Nodes', dataTable('Nodes of this workflow', [{ key: 'node', label: 'Node' }, { key: 'state', label: 'State' }, { key: 'attempts', label: 'Attempts', numeric: true }, { key: 'agent', label: 'Agent' }], nodeRows, { captionHidden: true })),
      section('details-edges', 'Edges and what they carry', edgeList),
    ];
  }

  private openNode(id: string): void {
    const held = this.held;
    if (held.kind !== 'Read' || held.info.kind !== 'Workflow') return;
    const dag = workflowDag(held.info.workflow, this.context.view().workflow);
    const node = dag.nodes.find((candidate) => `node:${candidate.id}` === id);
    const agent = node?.agents[node.agents.length - 1];
    if (agent === undefined) {
      this.context.announcer.say(`Node ${node?.id ?? id} has not started: it has no agent yet.`, 'polite');
      return;
    }
    this.context.open(agent, 'Conversation');
  }

  private openEdge(id: string): void {
    const wanted = id.slice('edge:'.length);
    for (const detail of this.pane.querySelectorAll('details.edge')) {
      if (!(detail instanceof HTMLDetailsElement) || detail.getAttribute('data-edge') !== wanted) continue;
      detail.open = true;
      const summary = detail.querySelector('summary');
      if (summary instanceof HTMLElement) summary.focus();
    }
  }

  // --- the asks: a message, and stop or cancel ---

  private drawAsks(info: client.AgentInfo): void {
    const id = info.id;
    if (this.asks.childElementCount === 0) {
      const parts: HTMLElement[] = [];
      if (info.kind === 'Agent') {
        const text = el('textarea', { id: 'details-message', class: 'fwa-input', rows: '3', 'aria-describedby': 'details-message-help details-message-why' });
        this.text = text;
        const priority = el('select', { id: 'details-priority', class: 'fwa-select' }, el('option', { value: 'Next' }, 'after the current step'), el('option', { value: 'Interrupt' }, 'now, interrupting'), el('option', { value: 'Later' }, 'when the agent is idle'));
        const send = button('Send', { variant: 'primary', attributes: { type: 'submit', 'data-key': 'details-send', 'aria-describedby': 'details-message-why' } });
        const form = el(
          'form',
          { class: 'details-message', 'aria-labelledby': 'details-message-heading' },
          el('h3', { id: 'details-message-heading' }, `Message to ${id}`),
          el('label', { for: 'details-message', class: 'fwa-visually-hidden' }, `Message to ${id}`),
          text,
          el('p', { id: 'details-message-help', class: 'fwa-field-help' }, COMPOSER_HELP),
          el('div', { class: 'composer-row' }, el('label', { for: 'details-priority' }, 'Deliver'), priority, send),
          el('p', { id: 'details-message-why', class: 'fwa-field-help' }),
        );
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          void this.sendMessage(id, text, priority.value === 'Interrupt' ? 'Interrupt' : priority.value === 'Later' ? 'Later' : 'Next');
        });
        text.addEventListener('keydown', (event) => {
          if (composerAction(composerKey(event)) !== 'Send') return;
          event.preventDefault();
          form.requestSubmit(send);
        });
        parts.push(form);
      }
      const label = info.kind === 'Agent' ? 'Stop this agent…' : 'Cancel this workflow…';
      parts.push(el('div', { class: 'details-cancel' }, button(label, { variant: 'danger', attributes: { id: 'details-cancel', 'data-key': 'details-cancel', 'aria-describedby': 'details-cancel-why' }, onClick: () => void this.cancel() }), el('p', { id: 'details-cancel-why', class: 'fwa-field-help' })));
      this.asks.replaceChildren(...parts);
    }
    const why = (target: string, allowed: client.Allowed, yes: string): void => {
      const note = this.asks.querySelector(`#${target}-why`);
      if (note !== null) note.textContent = allowed.kind === 'Allowed' ? yes : `Not now: ${allowed.reason}`;
    };
    if (info.kind === 'Agent') {
      why('details-message', info.message, 'The message joins the agent’s current turn, or starts a new one.');
      this.asks.querySelector('[data-key="details-send"]')?.setAttribute('aria-disabled', String(info.message.kind !== 'Allowed'));
    }
    why('details-cancel', info.cancel, info.kind === 'Agent' ? 'Stops it at once. A delegated agent that stopped cannot be started again.' : 'Cancels the nodes still running, and the workflow.');
    this.asks.querySelector('#details-cancel')?.setAttribute('aria-disabled', String(info.cancel.kind !== 'Allowed'));
  }

  private async sendMessage(id: ActorId, text: HTMLTextAreaElement, priority: Priority): Promise<void> {
    const held = this.held;
    if (held.kind === 'Read' && held.info.kind === 'Agent' && held.info.message.kind === 'NotNow') {
      this.context.say(`${id} takes no message now: ${held.info.message.reason}`, true);
      return;
    }
    if (text.value.trim() === '') return;
    try {
      await this.context.api.sendTo(id, text.value, priority);
      text.value = '';
      this.context.announcer.say(`Message sent to ${id}.`, 'polite');
    } catch (cause) {
      this.context.say(`The message to ${id} was not sent: ${message(cause)}`, true);
    }
  }

  private async cancel(): Promise<void> {
    const held = this.held;
    if (held.kind !== 'Read') return;
    const info = held.info;
    if (info.cancel.kind === 'NotNow') {
      this.context.say(`${info.id} cannot be ${info.kind === 'Agent' ? 'stopped' : 'cancelled'} now: ${info.cancel.reason}`, true);
      return;
    }
    const agent = info.kind === 'Agent';
    const chosen = await openDialog({
      title: agent ? `Stop ${info.id}?` : `Cancel ${info.id}?`,
      body: [
        el(
          'p',
          {},
          agent
            ? `${info.id} stops at once, in the middle of what it is doing.${info.task.kind === 'Delegated' ? ' A delegated agent that stopped cannot be started again; its parent is told it did not finish.' : ''}`
            : `The nodes of ${info.id} that are still running are stopped, and the workflow reports that it failed.`,
        ),
      ],
      actions: [
        { label: agent ? 'Keep it running' : 'Keep the workflow', value: 'keep' },
        { label: agent ? 'Stop it' : 'Cancel the workflow', value: 'cancel', variant: 'danger' },
      ],
      initial: 'keep',
    });
    if (chosen !== 'cancel') return;
    try {
      await this.context.api.cancel(info.id);
      this.context.announcer.say(agent ? `Stop requested for ${info.id}.` : `Cancel requested for ${info.id}.`, 'polite');
      this.readAt = -1;
      this.update();
    } catch (cause) {
      this.context.say(`${info.id} was not ${agent ? 'stopped' : 'cancelled'}: ${message(cause)}`, true);
    }
  }

  private link(conversation: ActorId, view: 'Conversation' | 'Details', text: string): HTMLElement {
    return button(text, { variant: 'link', attributes: { 'data-key': `${view}:${conversation}:${text}` }, onClick: () => this.context.open(conversation, view) });
  }
}

