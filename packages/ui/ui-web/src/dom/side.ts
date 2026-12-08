// The left side bar (DESIGN 32.3): the agents, as a tree under main with each
// workflow's nodes under it, or the open agent's files. The strip chooses which.

import type { ActorId } from '@fwa/core';
import { ActorId as ActorIdBrand } from '@fwa/core';
import type { client } from '@fwa/codec';
import { TreeView, button, el, focusedWithin, iconButton, keepFocus, openDialog, sideBar } from '@fwa/design';
import type { CardFacts, TreeNode } from '@fwa/design';
import { agentTree } from '../pure/agents.ts';
import type { AgentNode } from '../pure/agents.ts';
import { describeSize, entryName, workspaceOf } from '../pure/files.ts';
import { ApiError } from './api.ts';
import { message, need, stateKind } from './views/context.ts';
import type { ViewContext } from './views/context.ts';

export interface SideHooks {
  readonly facts: (agent: ActorId) => CardFacts | undefined;
  readonly openFile: (path: string) => void;
}

const WORKSPACE = '/workspace';

interface Tree {
  readonly generation: number;
  readonly listings: Map<string, client.WorkspaceListing>;
  readonly expanded: Set<string>;
  selected: string | undefined;
}

function emptyTree(generation: number): Tree {
  return { generation, listings: new Map(), expanded: new Set([WORKSPACE]), selected: undefined };
}

function samePath(a: string, b: string): boolean {
  const x = a.replace(/^\/+/, '');
  const y = b.replace(/^\/+/, '');
  return x === y || x.endsWith(`/${y}`);
}

/** Stops an agent or cancels a workflow, once the reader says so. */
export async function confirmCancel(context: ViewContext, id: ActorId): Promise<void> {
  const workflow = context.graph().conversations.some((entry) => entry.id === id && entry.conversation === 'Workflow');
  const chosen = await openDialog(
    workflow
      ? { title: `Cancel ${id}?`, body: [el('p', {}, 'Running nodes stop; the workflow fails.')], actions: [{ label: 'Keep running', value: 'keep' }, { label: 'Cancel workflow', value: 'cancel', variant: 'danger' }], until: context.lifetime }
      : { title: `Stop ${id}?`, body: [el('p', {}, "Can't be restarted.")], actions: [{ label: 'Keep running', value: 'keep' }, { label: 'Stop', value: 'cancel', variant: 'danger' }], until: context.lifetime },
  );
  if (chosen !== 'cancel') return;
  try {
    await context.api.cancel(id);
    context.announcer.say(`Stopping ${id}…`, 'polite');
  } catch (cause) {
    context.say(`Can't stop: ${message(cause)}`, true);
  }
}

export class Side {
  private readonly context: ViewContext;
  private readonly hooks: SideHooks;
  private readonly agents: TreeView;
  private readonly log: HTMLButtonElement;
  private readonly files: TreeView;
  private readonly treeBox = el('div', { class: 'side-tree' });
  private readonly closed = new Set<string>();
  private tree: Tree = emptyTree(0);
  private directories = new Set<string>();
  private modified: readonly string[] = [];
  /** Alt+2 before the tree was read: the tree takes the focus once it is there. */
  private focusWanted = false;

  constructor(context: ViewContext, hooks: SideHooks) {
    this.context = context;
    this.hooks = hooks;
    this.agents = new TreeView({
      label: 'Agents',
      classes: { row: 'conversation', label: 'conversation-id' },
      onActivate: (id) => {
        if (ActorIdBrand.is(id)) context.open(id);
      },
      onToggle: (id, expand) => {
        if (expand) this.closed.delete(id);
        else this.closed.add(id);
        this.renderAgents();
      },
      decorate: (item, row, node) => {
        if (ActorIdBrand.is(node.id) && node.id !== context.info.directory) {
          const id = node.id;
          context.card.attach(row, () => hooks.facts(id), item);
        }
      },
    });
    this.files = new TreeView({
      label: 'Files',
      classes: { row: 'entry', label: 'entry-name' },
      onActivate: (id) => {
        if (this.directories.has(id)) this.toggleDirectory(id, !this.tree.expanded.has(id));
        else {
          this.tree.selected = id;
          this.renderTree();
          hooks.openFile(id);
        }
      },
      onToggle: (id, expand) => this.toggleDirectory(id, expand),
    });
    const refresh = iconButton('refresh', 'Refresh', { attributes: { id: 'files-refresh' }, onClick: () => this.readTree() });
    // The session's own log is not an agent: it is under the tree, not in it.
    this.log = button('Session log', { variant: 'quiet', attributes: { id: 'open-session-log' }, onClick: () => context.open(context.info.directory) });
    this.log.classList.add('session-log');
    need('#left', HTMLElement).replaceChildren(
      sideBar({ title: 'Agents', body: [this.agents.element, this.log], attributes: { id: 'view-agents' } }),
      sideBar({ title: 'Files', tools: [refresh], body: [this.treeBox], attributes: { id: 'view-files' } }),
    );
  }

  focusAgents(): void {
    this.agents.focus(this.context.view().conversation);
  }

  focusFiles(): void {
    const first = this.files.data()[0]?.id;
    this.focusWanted = false;
    if (this.treeBox.contains(this.files.element) && first !== undefined) {
      this.files.focus(this.tree.selected ?? first);
      return;
    }
    this.focusWanted = true;
    need('#files-refresh', HTMLElement).focus();
  }

  /** The agent tree: each agent under the one that started it, the open one chosen. The session log is a button under it. */
  renderAgents(): void {
    const open = this.context.view().conversation;
    const graph = this.context.graph();
    const node = (agent: AgentNode): TreeNode => {
      const workflow = agent.entry.conversation === 'Workflow';
      const state = stateKind(agent.entry.state);
      const children = agent.children.map(node);
      return {
        id: agent.id,
        label: agent.id,
        ...(workflow || agent.id === this.context.info.main ? {} : { meta: agent.entry.role }),
        description: agent.entry.state,
        kind: children.length === 0 ? 'leaf' : 'branch',
        expanded: !this.closed.has(agent.id),
        children,
        selected: agent.id === open,
        state,
        ...(workflow ? { glyph: 'workflow' as const } : {}),
        ...(state === 'run' ? { action: { icon: 'stop' as const, label: `${workflow ? 'Cancel' : 'Stop'} ${agent.id}`, onClick: () => void confirmCancel(this.context, agent.id) } } : {}),
      };
    };
    this.agents.update(agentTree(graph).map(node));
    if (open === this.context.info.directory) this.log.setAttribute('aria-current', 'page');
    else this.log.removeAttribute('aria-current');
  }

  /** The files the tree has read, for the jump-to box. */
  filePaths(): readonly string[] {
    return [...this.tree.listings.values()].flatMap((listing) => listing.entries.filter((entry) => entry.kind !== 'Directory').map((entry) => entry.path));
  }

  /** The paths the open agent changed, marked M in the tree. */
  setModified(paths: readonly string[]): void {
    this.modified = paths;
    this.renderTree();
  }

  /** Another agent is open, or Refresh: the open directories are read afresh. */
  readTree(): void {
    const conversation = this.context.view().conversation;
    const previous = this.tree;
    this.tree = { ...emptyTree(previous.generation + 1), expanded: previous.expanded, selected: previous.selected };
    const workspace = workspaceOf(this.context.graph(), this.context.info.directory, conversation);
    if (workspace !== 'Read') {
      this.note('No workspace');
      return;
    }
    if (!this.treeBox.contains(this.files.element)) this.note('Loading…');
    void this.readDirectory(conversation, '/', this.tree.generation);
  }

  /** Another agent: its tree starts closed but for its workspace. */
  reset(): void {
    this.tree = emptyTree(this.tree.generation + 1);
    this.modified = [];
    this.treeBox.replaceChildren();
  }

  private note(text: string): void {
    keepFocus(this.treeBox, () => this.treeBox.replaceChildren(el('p', { class: 'fwa-side-empty' }, text)));
  }

  private async readDirectory(conversation: ActorId, path: string, generation: number): Promise<void> {
    try {
      const listing = await this.context.api.files(conversation, path);
      if (generation !== this.tree.generation || conversation !== this.context.view().conversation) return;
      this.tree.listings.set(path, listing);
      this.renderTree();
      for (const entry of listing.entries) {
        if (entry.kind === 'Directory' && this.tree.expanded.has(entry.path) && !this.tree.listings.has(entry.path)) void this.readDirectory(conversation, entry.path, generation);
      }
    } catch (cause) {
      if (generation !== this.tree.generation || conversation !== this.context.view().conversation) return;
      if (path === '/') {
        this.note(`Couldn't read files: ${message(cause)}`);
        return;
      }
      this.tree.expanded.delete(path);
      this.renderTree();
      if (!(cause instanceof ApiError && cause.refusal === 'NotFound')) this.context.say(`Couldn't read ${path}: ${message(cause)}`, true);
    }
  }

  private toggleDirectory(path: string, expand: boolean): void {
    if (!expand) {
      this.tree.expanded.delete(path);
    } else {
      this.tree.expanded.add(path);
      if (!this.tree.listings.has(path)) void this.readDirectory(this.context.view().conversation, path, this.tree.generation);
    }
    this.renderTree();
  }

  private renderTree(): void {
    const root = this.tree.listings.get('/');
    if (root === undefined) return;
    this.directories = new Set();
    const nodes = this.treeNodes(root);
    if (!this.treeBox.contains(this.files.element)) {
      const refresh = document.querySelector('#files-refresh');
      const hadFocus = focusedWithin(this.treeBox) !== undefined || (this.focusWanted && (document.activeElement === refresh || document.activeElement === document.body));
      this.focusWanted = false;
      this.treeBox.replaceChildren(this.files.element);
      this.files.update(nodes);
      if (hadFocus) this.files.focus(this.files.data()[0]?.id);
      return;
    }
    this.files.update(nodes);
  }

  private treeNodes(listing: client.WorkspaceListing): TreeNode[] {
    const entries = listing.path === '/' ? [...listing.entries].sort((a, b) => Number(b.path === WORKSPACE) - Number(a.path === WORKSPACE)) : listing.entries;
    const nodes: TreeNode[] = entries.map((entry): TreeNode => {
      if (entry.kind === 'Directory') {
        this.directories.add(entry.path);
        const inner = this.tree.listings.get(entry.path);
        const children = inner === undefined ? [{ id: `${entry.path}\u0000reading`, label: 'Loading…', kind: 'note' as const }] : this.treeNodes(inner);
        return { id: entry.path, label: entryName(entry.path), kind: 'branch', expanded: this.tree.expanded.has(entry.path), children, className: 'entry-Directory' };
      }
      const changed = this.modified.some((path) => samePath(entry.path, path));
      return {
        id: entry.path,
        label: entryName(entry.path),
        kind: 'leaf',
        meta: changed ? `M · ${describeSize(entry.size)}` : describeSize(entry.size),
        ...(changed ? { description: 'Modified' } : {}),
        selected: this.tree.selected === entry.path,
        className: changed ? 'entry-File entry-modified' : 'entry-File',
      };
    });
    if (!listing.complete) nodes.push({ id: `${listing.path}\u0000partial`, label: `First ${listing.entries.length} shown`, kind: 'note' });
    if (listing.entries.length === 0) nodes.push({ id: `${listing.path}\u0000empty`, label: 'Empty', kind: 'note' });
    return nodes;
  }
}
