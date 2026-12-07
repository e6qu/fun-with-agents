// The Graph tab (design 32.3), loaded on first use: for a workflow, its nodes
// laid out in layers, each with its state and agent, and its edges with what
// they carry; for anything else, the session's graph of agents and the links
// between them. A box opens its agent's chat.

import type { ActorId, LinkKind, NodeState } from '@fwa/core';
import { ActorId as ActorIdBrand } from '@fwa/core';
import type { client } from '@fwa/codec';
import { GraphView, button, dataTable, el, keepFocus, scrollable, statusBadge } from '@fwa/design';
import type { GraphEdge as DrawnEdge, GraphNode as DrawnNode, Tone } from '@fwa/design';
import { layoutGraph } from '../../pure/graph.ts';
import { describeNodeState, workflowDag } from '../../pure/workflow-dag.ts';
import type { LazyView, ViewContext } from './context.ts';
import { message } from './context.ts';

/** The design system's kinds of line, by the links they draw. */
export function edgeKind(link: LinkKind): string {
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

/** The tone of a conversation's state. States are the agents' own words, so they are matched loosely. */
function stateTone(state: string): Tone {
  if (/fail|denied|cancel|error/i.test(state)) return 'danger';
  if (/complete|succe|done/i.test(state)) return 'success';
  if (/unknown|retry/i.test(state)) return 'warning';
  if (/run|work|start|prepar/i.test(state)) return 'running';
  return 'neutral';
}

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

function shortName(id: string): string {
  return id.length > 24 ? `…${id.slice(-23)}` : id;
}

type Workflow = Extract<client.AgentInfo, { readonly kind: 'Workflow' }>;

export class GraphTab implements LazyView {
  private readonly context: ViewContext;
  private readonly body = el('div', { class: 'graph-body' });
  private readonly legend = el('ul', { class: 'legend', 'aria-label': 'Legend' });
  private readonly session: GraphView;
  private readonly nodes: GraphView;
  /** The conversation whose event made each line of the session graph, by the line's id. */
  private edgeActors = new Map<string, ActorId>();
  private workflow: { readonly id: ActorId; readonly info: Workflow | undefined; readonly problem: string } | undefined;

  constructor(context: ViewContext, pane: HTMLElement) {
    this.context = context;
    this.session = new GraphView({
      label: 'Session graph',
      onOpenNode: (id) => {
        if (ActorIdBrand.is(id)) context.open(id);
      },
      onOpenEdge: (id) => {
        const actor = this.edgeActors.get(id);
        if (actor !== undefined) context.open(actor);
      },
      linksLabel: 'Links',
    });
    this.nodes = new GraphView({ label: 'Nodes', onOpenNode: (id) => this.openNode(id), onOpenEdge: (id) => this.openEdge(id), linksLabel: 'Edges' });
    const scroll = el('div', { class: 'view-scroll' }, this.body);
    scrollable(scroll, 'Graph');
    pane.replaceChildren(scroll);
  }

  private isWorkflow(): boolean {
    const conversation = this.context.view().conversation;
    return this.context.graph().conversations.some((entry) => entry.id === conversation && entry.conversation === 'Workflow');
  }

  show(): void {
    this.draw();
  }

  update(): void {
    this.draw();
  }

  /** Reads the open workflow's nodes, once: on a page opened afresh, the graph may say it is a workflow only after the tab is shown. */
  private follow(): void {
    const conversation = this.context.view().conversation;
    if (this.isWorkflow() && this.workflow?.id !== conversation) {
      this.workflow = { id: conversation, info: undefined, problem: '' };
      this.context.api.agent(conversation).then(
        (info) => {
          if (this.workflow?.id !== conversation) return;
          this.workflow = { id: conversation, info: info.kind === 'Workflow' ? info : undefined, problem: info.kind === 'Workflow' ? '' : 'Not a workflow' };
          this.draw();
        },
        (cause: unknown) => {
          if (this.workflow?.id !== conversation) return;
          this.workflow = { id: conversation, info: undefined, problem: `Couldn't load graph: ${message(cause)}` };
          this.draw();
        },
      );
    }
  }

  private draw(): void {
    this.follow();
    keepFocus(this.body, () => {
      if (!this.isWorkflow()) {
        this.drawSession();
        this.body.replaceChildren(this.legend, this.session.element);
        return;
      }
      const held = this.workflow;
      if (held?.info === undefined) {
        this.body.replaceChildren(el('p', { class: `details-note${held !== undefined && held.problem !== '' ? ' view-problem' : ''}` }, held?.problem === '' || held === undefined ? 'Loading…' : held.problem));
        return;
      }
      this.body.replaceChildren(...this.drawWorkflow(held.info));
    });
  }

  private drawSession(): void {
    const layout = layoutGraph(this.context.graph());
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
        path = `M ${x(parent.column) + 14} ${y(parent.row) + H} V ${y(child.row) + H / 2} H ${x(child.column)}`;
      } else {
        const sx = x(from.column) + W;
        const tx = x(to.column) + W;
        const bend = Math.max(sx, tx) + 30 + 14 * (others.indexOf(edge) % 6);
        path = `M ${sx} ${y(from.row) + H / 2} C ${bend} ${y(from.row) + H / 2}, ${bend} ${y(to.row) + H / 2}, ${tx + 6} ${y(to.row) + H / 2}`;
      }
      const id = `${edge.event.actor}#${edge.event.seq}#${edge.link}#${edge.source}#${edge.target}`;
      this.edgeActors.set(id, edge.event.actor);
      edges.push({ id, path, kind: edgeKind(edge.link), arrow: !edge.structural, description: `${edge.source} → ${edge.target}${edge.detail === '' ? '' : ` (${edge.detail})`}` });
    }
    const nodes: DrawnNode[] = layout.nodes.map((node) => ({
      id: node.id,
      x: x(node.column),
      y: y(node.row),
      width: W,
      height: H,
      title: shortName(node.id),
      subtitle: `${node.entry.conversation === 'Workflow' ? 'workflow' : node.entry.role} · ${node.entry.state}`,
      tone: stateTone(node.entry.state),
      // The whole name is said, as the box may show only its end.
      description: `Open ${node.id}`,
      dashed: node.entry.conversation === 'Workflow',
    }));
    this.session.update(width, height, nodes, edges);
    const kinds = [...new Set(layout.edges.map((edge) => edge.link))];
    this.legend.replaceChildren(...kinds.map((kind) => el('li', {}, el('span', { class: `fwa-graph-swatch fwa-edge-${edgeKind(kind)}`, 'aria-hidden': 'true' }), kind.replace('_', ' '))));
    this.legend.hidden = kinds.length === 0;
  }

  private drawWorkflow(info: Workflow): HTMLElement[] {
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
        title: shortName(node.id),
        subtitle: `${said.word} · ${node.role}`,
        tone: nodeTone(node.state),
        description: agent === undefined ? `${node.id}: not started` : `Open ${agent}`,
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
      edges.push({ id: `edge:${edge.id}`, path: `M ${sx} ${sy} C ${mid} ${sy}, ${mid} ${ty}, ${tx - 6} ${ty}`, kind: 'data', arrow: true, description: `${edge.from} → ${edge.to}: ${edge.input}` });
    }
    this.nodes.update(x(Math.max(1, dag.columns)) + 16, y(Math.max(1, dag.rows)) + 16, nodes, edges);
    const rows = dag.nodes.map((node) => {
      const said = describeNodeState(node.state);
      const agent = node.agents[node.agents.length - 1];
      return {
        key: node.id,
        className: `node-${said.word}`,
        cells: [
          el('span', {}, node.id, el('br'), el('span', { class: 'node-detail' }, node.objective)),
          el('span', {}, statusBadge(said.word, nodeTone(node.state)), said.detail === '' ? '' : el('span', { class: 'node-detail' }, el('br'), said.detail)),
          String(node.attempts),
          agent === undefined ? '—' : button(agent, { variant: 'link', attributes: { 'data-key': `agent:${agent}` }, onClick: () => this.context.open(agent) }),
        ],
      };
    });
    // The list is drawn again on every event of the workflow: an edge the reader opened stays open.
    const opened = new Set([...this.body.querySelectorAll('details.edge[open] > summary')].map((summary) => summary.getAttribute('data-key')));
    const edgeDetails = (key: string, attributes: { readonly [name: string]: string }, summary: readonly (string | Node)[], body: readonly Node[]): HTMLDetailsElement => {
      const detail = el('details', { class: 'edge', ...attributes }, el('summary', { 'data-key': key }, ...summary), ...body);
      detail.open = opened.has(key);
      return detail;
    };
    const edgeList = el('ul', { class: 'edges' });
    for (const edge of dag.edges) {
      const carried = edge.payload.kind === 'Carried' && edge.payload.text !== '' ? [el('pre', { class: 'fwa-code' }, edge.payload.text)] : [];
      edgeList.append(el('li', {}, edgeDetails(`edge:${edge.id}`, { 'data-edge': edge.id }, [`${edge.from} → ${edge.to}: ${edge.input}`, edge.payload.kind === 'Carried' ? '' : ' (waiting)'], carried)));
    }
    for (const input of dag.supplied) {
      const key = `input:${input.node}:${input.input}`;
      edgeList.append(el('li', {}, edgeDetails(key, {}, [`→ ${input.node}.${input.input}`], [el('pre', { class: 'fwa-code' }, input.text)])));
    }
    return [
      this.nodes.element,
      dataTable('Nodes', [{ key: 'node', label: 'Node' }, { key: 'state', label: 'State' }, { key: 'attempts', label: 'Attempts', numeric: true }, { key: 'agent', label: 'Agent' }], rows, { captionHidden: true }),
      el('h3', { class: 'view-subhead' }, 'Edges'),
      edgeList,
    ];
  }

  private openNode(id: string): void {
    const held = this.workflow?.info;
    if (held === undefined) return;
    const dag = workflowDag(held.workflow, this.context.view().workflow);
    const node = dag.nodes.find((candidate) => `node:${candidate.id}` === id);
    const agent = node?.agents[node.agents.length - 1];
    if (agent === undefined) {
      this.context.announcer.say('Not started', 'polite');
      return;
    }
    this.context.open(agent);
  }

  private openEdge(id: string): void {
    const wanted = id.slice('edge:'.length);
    for (const detail of this.body.querySelectorAll('details.edge')) {
      if (!(detail instanceof HTMLDetailsElement) || detail.getAttribute('data-edge') !== wanted) continue;
      detail.open = true;
      detail.querySelector('summary')?.focus();
    }
  }
}
