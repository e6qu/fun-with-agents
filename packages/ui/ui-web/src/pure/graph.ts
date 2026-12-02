// The session's graph, laid out for drawing (design 21.2, 21.4): one box per
// conversation, placed as a tree by who started whom, and one line per link.
// The directory's state is the only input, so the drawing matches the logs.

import type { ActorId, ConversationEntry, DirectoryEvent, DirectoryState, LinkEntry, LinkKind } from '@fwa/core';
import { directoryActor } from '@fwa/core';

export interface GraphNode {
  readonly id: ActorId;
  readonly entry: ConversationEntry;
  /** Column and row, in whole steps; the drawing scales them. */
  readonly column: number;
  readonly row: number;
}

export interface GraphEdge {
  readonly link: LinkKind;
  readonly source: ActorId;
  readonly target: ActorId;
  readonly detail: string;
  /** The event that made the link, which the client can open (D29). */
  readonly event: { readonly actor: ActorId; readonly seq: number };
  /** True for the links the tree is built from. */
  readonly structural: boolean;
}

export interface GraphLayout {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly columns: number;
  readonly rows: number;
}

/** The conversation that started `link`'s other end, when the link says so. */
function parentage(link: LinkEntry): { readonly parent: ActorId; readonly child: ActorId } | undefined {
  // `spawned` runs from the parent; `node_of` runs from a node's agent to its workflow.
  if (link.link === 'spawned') return { parent: link.source, child: link.target };
  if (link.link === 'node_of') return { parent: link.target, child: link.source };
  return undefined;
}

/** The conversations in the order they were made, the first made first. */
export function conversationsInOrder(state: DirectoryState): readonly ConversationEntry[] {
  return [...state.conversations].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

/** Who started each conversation that was started by another: an agent's parent, a node's workflow (32.3). */
export function parentsOf(state: DirectoryState): ReadonlyMap<string, ActorId> {
  const known = new Set<string>(state.conversations.map((entry) => entry.id));
  const parentOf = new Map<string, ActorId>();
  for (const link of state.links) {
    const pair = parentage(link);
    if (pair !== undefined && known.has(pair.parent) && known.has(pair.child) && !parentOf.has(pair.child) && pair.parent !== pair.child) {
      parentOf.set(pair.child, pair.parent);
    }
  }
  return parentOf;
}

export function layoutGraph(state: DirectoryState): GraphLayout {
  const entries = conversationsInOrder(state);
  const known = new Set<string>(entries.map((entry) => entry.id));
  const parentOf = parentsOf(state);
  const children = new Map<string, ConversationEntry[]>();
  const roots: ConversationEntry[] = [];
  for (const entry of entries) {
    const parent = parentOf.get(entry.id);
    if (parent === undefined) {
      roots.push(entry);
    } else {
      children.set(parent, [...(children.get(parent) ?? []), entry]);
    }
  }

  const nodes: GraphNode[] = [];
  let nextRow = 0;
  let columns = 0;
  const seen = new Set<string>();
  const place = (entry: ConversationEntry, column: number): void => {
    // A conversation is placed once; links that would make a cycle are drawn, not followed.
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    nodes.push({ id: entry.id, entry, column, row: nextRow });
    nextRow += 1;
    columns = Math.max(columns, column + 1);
    for (const child of children.get(entry.id) ?? []) place(child, column + 1);
  };
  for (const root of roots) place(root, 0);
  for (const entry of entries) place(entry, 0);

  const edges: GraphEdge[] = state.links
    .filter((link) => known.has(link.source) && known.has(link.target))
    .map((link) => ({
      link: link.link,
      source: link.source,
      target: link.target,
      detail: link.detail,
      event: { actor: link.event.actor, seq: link.event.seq },
      structural: parentage(link) !== undefined,
    }));
  return { nodes, edges, columns, rows: nextRow };
}

export const EMPTY_GRAPH: DirectoryState = directoryActor.initial;

/** The graph after one more directory event, by the directory actor's own rule. */
export function foldGraph(state: DirectoryState, event: DirectoryEvent): DirectoryState {
  if (event.seq !== state.seq) throw new Error(`the graph is at event ${state.seq} and was given event ${event.seq}`);
  return directoryActor.apply(state, event);
}
