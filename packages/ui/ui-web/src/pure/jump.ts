// What the palette can open (design 32.3, UI6): every agent's chat, every
// workflow's graph, every workflow node, the session's own log, the files of
// the open agent's workspace that have been read, the centre views and the
// page's actions. The matching is plain: a case-blind search for the typed
// text, the entries whose name starts with it first; the answer is grouped
// as the palette shows it.

import type { ActorId, DirectoryState } from '@fwa/core';
import { conversationsInOrder } from './graph.ts';
import { CENTRE_VIEWS } from './route.ts';
import type { Centre } from './route.ts';

export const JUMP_GROUPS = ['Agents', 'Files', 'Views', 'Actions'] as const;

export type JumpGroup = (typeof JUMP_GROUPS)[number];

export type JumpTarget = { readonly kind: 'Open'; readonly conversation: ActorId | undefined; readonly centre: Centre } | { readonly kind: 'Action'; readonly action: string };

export interface JumpEntry {
  readonly id: string;
  readonly group: JumpGroup;
  readonly label: string;
  /** The kind column: "workflow", "node", "log", "file", a role and state, or an action's keys. */
  readonly detail: string;
  /** An action's keys, shown as keys. */
  readonly keys: string;
  readonly target: JumpTarget;
}

/** An action of the page the palette offers: its id, its label and its keys. */
export interface JumpAction {
  readonly id: string;
  readonly label: string;
  readonly keys: string;
}

export function jumpEntries(
  state: DirectoryState,
  directory: ActorId,
  files: { readonly conversation: ActorId; readonly paths: readonly string[] },
  actions: readonly JumpAction[] = [],
): readonly JumpEntry[] {
  const entries: JumpEntry[] = [];
  const nodeOf = new Map<string, ActorId>();
  for (const link of state.links) if (link.link === 'node_of') nodeOf.set(link.source, link.target);
  for (const entry of conversationsInOrder(state)) {
    if (entry.conversation === 'Workflow') {
      entries.push({ id: `workflow:${entry.id}`, group: 'Agents', label: entry.id, detail: 'workflow', keys: '', target: { kind: 'Open', conversation: entry.id, centre: { kind: 'Graph' } } });
      continue;
    }
    const workflow = nodeOf.get(entry.id);
    if (workflow !== undefined) {
      const node = entry.id.startsWith(`${workflow}.`) ? entry.id.slice(workflow.length + 1) : entry.id;
      entries.push({ id: `node:${entry.id}`, group: 'Agents', label: `${workflow} › ${node}`, detail: 'node', keys: '', target: { kind: 'Open', conversation: entry.id, centre: { kind: 'Chat' } } });
      continue;
    }
    entries.push({ id: `agent:${entry.id}`, group: 'Agents', label: entry.id, detail: entry.role, keys: '', target: { kind: 'Open', conversation: entry.id, centre: { kind: 'Chat' } } });
  }
  for (const path of files.paths) entries.push({ id: `file:${path}`, group: 'Files', label: path, detail: 'file', keys: '', target: { kind: 'Open', conversation: files.conversation, centre: { kind: 'File', path } } });
  for (const view of CENTRE_VIEWS) entries.push({ id: `view:${view}`, group: 'Views', label: view, detail: 'view', keys: '', target: { kind: 'Open', conversation: undefined, centre: { kind: view } } });
  // The session's own log is not an agent: it is a view of the session.
  entries.push({ id: `log:${directory}`, group: 'Views', label: 'Session log', detail: 'log', keys: '', target: { kind: 'Open', conversation: directory, centre: { kind: 'Chat' } } });
  for (const action of actions) entries.push({ id: `action:${action.id}`, group: 'Actions', label: action.label, detail: '', keys: action.keys, target: { kind: 'Action', action: action.id } });
  return entries;
}

/** The entries that match `query`, at most `limit` of them, in the palette's groups; an empty query matches all. */
export function matchJump(entries: readonly JumpEntry[], query: string, limit: number): readonly JumpEntry[] {
  const wanted = query.trim().toLowerCase();
  const starts: JumpEntry[] = [];
  const contains: JumpEntry[] = [];
  for (const entry of entries) {
    if (wanted === '') {
      starts.push(entry);
      continue;
    }
    const label = entry.label.toLowerCase();
    const leaf = label.slice(label.lastIndexOf('/') + 1);
    if (label.startsWith(wanted) || leaf.startsWith(wanted)) starts.push(entry);
    else if (label.includes(wanted) || entry.detail.toLowerCase().includes(wanted)) contains.push(entry);
  }
  const ranked = [...starts, ...contains].slice(0, limit);
  return JUMP_GROUPS.flatMap((group) => ranked.filter((entry) => entry.group === group));
}
