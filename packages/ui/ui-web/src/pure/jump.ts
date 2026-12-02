// What the jump-to box can open (design 32.3, UI6): every agent's
// conversation, every workflow, every workflow node, the session's own log,
// and the files of the open agent's workspace that have been read. The
// matching is plain: a case-blind search for the typed text, the entries
// whose name starts with it first.

import type { ActorId, DirectoryState } from '@fwa/core';
import { conversationsInOrder } from './graph.ts';
import type { ViewName } from './route.ts';

export interface JumpEntry {
  readonly id: string;
  readonly kind: 'Agent' | 'Workflow' | 'Node' | 'Log' | 'File';
  readonly label: string;
  readonly detail: string;
  readonly conversation: ActorId;
  readonly view: ViewName;
  /** For a file: its path, to open in the Files view. */
  readonly path: string;
}

export function jumpEntries(state: DirectoryState, directory: ActorId, files: { readonly conversation: ActorId; readonly paths: readonly string[] }): readonly JumpEntry[] {
  const entries: JumpEntry[] = [];
  const nodeOf = new Map<string, ActorId>();
  for (const link of state.links) if (link.link === 'node_of') nodeOf.set(link.source, link.target);
  for (const entry of conversationsInOrder(state)) {
    if (entry.conversation === 'Workflow') {
      entries.push({ id: `workflow:${entry.id}`, kind: 'Workflow', label: entry.id, detail: `workflow, ${entry.state}`, conversation: entry.id, view: 'Details', path: '' });
      continue;
    }
    const workflow = nodeOf.get(entry.id);
    if (workflow !== undefined) {
      const node = entry.id.startsWith(`${workflow}.`) ? entry.id.slice(workflow.length + 1) : entry.id;
      entries.push({ id: `node:${entry.id}`, kind: 'Node', label: `${node} in ${workflow}`, detail: `workflow node, ${entry.role}, ${entry.state}`, conversation: entry.id, view: 'Conversation', path: '' });
    }
    entries.push({ id: `agent:${entry.id}`, kind: 'Agent', label: entry.id, detail: `${entry.role}, ${entry.state}`, conversation: entry.id, view: 'Conversation', path: '' });
  }
  entries.push({ id: `log:${directory}`, kind: 'Log', label: directory, detail: "the session graph's own log", conversation: directory, view: 'Conversation', path: '' });
  for (const path of files.paths) entries.push({ id: `file:${path}`, kind: 'File', label: path, detail: `file in ${files.conversation}'s workspace`, conversation: files.conversation, view: 'Files', path });
  return entries;
}

/** The entries that match `query`, at most `limit` of them; an empty query matches all. */
export function matchJump(entries: readonly JumpEntry[], query: string, limit: number): readonly JumpEntry[] {
  const wanted = query.trim().toLowerCase();
  if (wanted === '') return entries.slice(0, limit);
  const starts: JumpEntry[] = [];
  const contains: JumpEntry[] = [];
  for (const entry of entries) {
    const label = entry.label.toLowerCase();
    const leaf = label.slice(label.lastIndexOf('/') + 1);
    if (label.startsWith(wanted) || leaf.startsWith(wanted)) starts.push(entry);
    else if (label.includes(wanted) || entry.detail.toLowerCase().includes(wanted)) contains.push(entry);
  }
  return [...starts, ...contains].slice(0, limit);
}
