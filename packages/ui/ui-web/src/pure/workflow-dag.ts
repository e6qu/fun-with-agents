// A workflow as a graph of its nodes (design 32.3, UI5): each node's state,
// folded from the workflow's own events by the workflow's own rule, each edge
// with the output it carries once its upstream node succeeded, and a layered
// layout that is the same for the same workflow every time. No layout library:
// a node's column is the length of the longest path of edges that leads to it,
// and its row is its place among the nodes of that column, in the order the
// workflow declares them.

import { applyWorkflowEvent, initialWorkflowState } from '@fwa/core';
import type { ActorId, NodeProgress, NodeState, Workflow, WorkflowEvent, WorkflowState } from '@fwa/core';
import { payloadText } from './view.ts';

export interface DagNode {
  readonly id: string;
  readonly role: string;
  readonly objective: string;
  readonly state: NodeState;
  readonly attempts: number;
  /** The agents that ran the node, the first attempt first. The last is the one to open. */
  readonly agents: readonly ActorId[];
  readonly column: number;
  readonly row: number;
  /** Whether its output is one of the workflow's results. */
  readonly result: boolean;
}

export interface DagEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly input: string;
  /** What the edge carries: the upstream node's output once it succeeded. */
  readonly payload: { readonly kind: 'Waiting' } | { readonly kind: 'Carried'; readonly text: string };
}

export interface Dag {
  readonly status: WorkflowState['status'];
  readonly nodes: readonly DagNode[];
  readonly edges: readonly DagEdge[];
  /** The inputs the spawning agent supplied, by node. */
  readonly supplied: readonly { readonly node: string; readonly input: string; readonly text: string }[];
  readonly columns: number;
  readonly rows: number;
  readonly tokens: number;
  readonly spend: number;
}

/** Each node's column: the longest path of edges that leads to it. A cycle, which a checked workflow has not, is cut. */
function columnsOf(workflow: Workflow): ReadonlyMap<string, number> {
  const column = new Map<string, number>(workflow.nodes.map((node) => [node.id, 0]));
  // Relaxation, at most once per node: enough for any acyclic graph.
  for (let round = 0; round < workflow.nodes.length; round += 1) {
    let changed = false;
    for (const edge of workflow.edges) {
      const from = column.get(edge.from);
      const to = column.get(edge.to);
      if (from === undefined || to === undefined || to >= from + 1) continue;
      column.set(edge.to, from + 1);
      changed = true;
    }
    if (!changed) break;
  }
  return column;
}

/** The workflow's graph after `events`, its own events from the first. */
export function workflowDag(workflow: Workflow, events: readonly WorkflowEvent[]): Dag {
  let state = initialWorkflowState(workflow);
  const agents = new Map<string, ActorId[]>();
  for (const event of events) {
    state = applyWorkflowEvent(state, event);
    if (event.kind === 'node_started') agents.set(event.node, [...(agents.get(event.node) ?? []), event.agent]);
  }
  const columns = columnsOf(workflow);
  const rowsUsed = new Map<number, number>();
  const progress = new Map<string, NodeProgress>(state.nodes.map((node) => [node.id, node]));
  const results = new Set<string>(workflow.results);
  const nodes: DagNode[] = workflow.nodes.map((spec) => {
    const column = columns.get(spec.id) ?? 0;
    const row = rowsUsed.get(column) ?? 0;
    rowsUsed.set(column, row + 1);
    const known = progress.get(spec.id);
    return {
      id: spec.id,
      role: spec.brief.role.role,
      objective: spec.brief.objective,
      state: known === undefined ? { kind: 'Ready' } : known.state,
      attempts: known === undefined ? 0 : known.attempts,
      agents: agents.get(spec.id) ?? [],
      column,
      row,
      result: results.has(spec.id),
    };
  });
  const edges: DagEdge[] = workflow.edges.map((edge) => {
    const upstream = progress.get(edge.from);
    return {
      id: `${edge.from}->${edge.to}:${edge.input}`,
      from: edge.from,
      to: edge.to,
      input: edge.input,
      payload: upstream !== undefined && upstream.state.kind === 'Succeeded' ? { kind: 'Carried', text: payloadText(upstream.state.output) } : { kind: 'Waiting' },
    };
  });
  return {
    status: state.status,
    nodes,
    edges,
    supplied: workflow.inputs.map((input) => ({ node: input.node, input: input.input, text: payloadText(input.content) })),
    columns: Math.max(0, ...nodes.map((node) => node.column + 1)),
    rows: Math.max(0, ...rowsUsed.values()),
    tokens: state.tokens,
    spend: state.spend,
  };
}

/** A node's state in the workflow's own word, and what more there is to say about it. */
export function describeNodeState(state: NodeState): { readonly word: string; readonly detail: string } {
  switch (state.kind) {
    case 'Blocked':
      return { word: 'Blocked', detail: `waiting for ${state.waiting.join(', ')}` };
    case 'Ready':
      return { word: 'Ready', detail: 'waiting for a free slot' };
    case 'Preparing':
      return { word: 'Preparing', detail: 'its workspace layer is being made' };
    case 'Running':
      return { word: 'Running', detail: `as ${state.agent}` };
    case 'Succeeded':
      return { word: 'Succeeded', detail: state.provenance.kind === 'Verified' ? `verified by ${state.provenance.checks.join(', ')}` : 'unverified' };
    case 'Failed':
      return { word: 'Failed', detail: state.reason };
    case 'Skipped':
      return { word: 'Skipped', detail: 'a node it depends on failed' };
    case 'Cancelled':
      return { word: 'Cancelled', detail: '' };
  }
}
