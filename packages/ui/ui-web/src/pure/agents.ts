// Every agent of the session as a tree (design 32.3, UI4 and UI6): the main
// agent, the agents it delegated to, its workflows and their nodes' agents,
// each under the one that started it. The directory's state is the only
// input, so the tree matches the graph and the logs.

import type { ActorId, ConversationEntry, DirectoryState } from '@fwa/core';
import { conversationsInOrder, parentsOf } from './graph.ts';

export interface AgentNode {
  readonly id: ActorId;
  readonly entry: ConversationEntry;
  readonly children: readonly AgentNode[];
}

/** The conversations as a forest, by who started whom, each level in the order they were made. */
export function agentTree(state: DirectoryState): readonly AgentNode[] {
  const entries = conversationsInOrder(state);
  const parents = parentsOf(state);
  const children = new Map<string, ConversationEntry[]>();
  const roots: ConversationEntry[] = [];
  for (const entry of entries) {
    const parent = parents.get(entry.id);
    if (parent === undefined) roots.push(entry);
    else children.set(parent, [...(children.get(parent) ?? []), entry]);
  }
  const seen = new Set<string>();
  const build = (entry: ConversationEntry): AgentNode | undefined => {
    // A conversation is placed once: links that would make a cycle are not followed.
    if (seen.has(entry.id)) return undefined;
    seen.add(entry.id);
    const below: AgentNode[] = [];
    for (const child of children.get(entry.id) ?? []) {
      const node = build(child);
      if (node !== undefined) below.push(node);
    }
    return { id: entry.id, entry, children: below };
  };
  const forest: AgentNode[] = [];
  for (const entry of [...roots, ...entries]) {
    const node = build(entry);
    if (node !== undefined) forest.push(node);
  }
  return forest;
}

/** The conversations from the root down to `id`, `id` last: the breadcrumb's trail (UI6). */
export function pathTo(state: DirectoryState, id: ActorId): readonly ActorId[] {
  const parents = parentsOf(state);
  const path: ActorId[] = [id];
  const seen = new Set<string>([id]);
  for (let parent = parents.get(id); parent !== undefined && !seen.has(parent); parent = parents.get(parent)) {
    seen.add(parent);
    path.unshift(parent);
  }
  return path;
}

/** The conversation that started `id`, if one did. */
export function parentOf(state: DirectoryState, id: ActorId): ActorId | undefined {
  return parentsOf(state).get(id);
}

/** The conversations `id` started, in the order they were made. */
export function childrenOf(state: DirectoryState, id: ActorId): readonly ConversationEntry[] {
  const parents = parentsOf(state);
  return conversationsInOrder(state).filter((entry) => parents.get(entry.id) === id);
}
