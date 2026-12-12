// The phone (DESIGN 32.3): one surface at a time, chosen in a bar at the
// bottom: Chat, Changes, Terminal, More. The agent's name at the top opens
// the agents in a sheet; More opens the rest.

import { ActorId as ActorIdBrand } from '@fwa/core';
import { TreeView, countBadge, el, icon, iconButton, setCount, visuallyHidden } from '@fwa/design';
import type { IconName, TreeNode } from '@fwa/design';
import { CENTRE_VIEWS } from '../pure/route.ts';
import type { CentreViewName } from '../pure/route.ts';
import { need } from './views/context.ts';
import type { ViewContext } from './views/context.ts';

export type Surface = 'chat' | 'changes' | 'terminal' | 'files' | 'view';

export interface PhoneHooks {
  readonly surface: (surface: Surface) => void;
  readonly openView: (view: CentreViewName) => void;
  readonly usage: () => void;
  readonly agentNodes: () => readonly TreeNode[];
}

const BAR: readonly { readonly id: 'chat' | 'changes' | 'terminal'; readonly label: string; readonly icon: IconName }[] = [
  { id: 'chat', label: 'Chat', icon: 'chat' },
  { id: 'changes', label: 'Changes', icon: 'diff' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal' },
];

const VIEW_ICONS: { readonly [view in CentreViewName]: IconName } = { Graph: 'graph', Logs: 'logs', Traces: 'pulse', Metrics: 'bars', Decisions: 'gauge' };

function sheet(title: string, id: string, body: HTMLElement): HTMLDialogElement {
  const titleId = `${id}-title`;
  const made = el('dialog', { class: 'sheet', id, 'aria-labelledby': titleId });
  const close = iconButton('close', 'Close', { onClick: () => made.close() });
  made.append(el('div', { class: 'sheet-head' }, el('h2', { id: titleId }, title), close), body);
  made.addEventListener('click', (event) => {
    if (event.target === made) made.close();
  });
  document.body.append(made);
  return made;
}

export class Phone {
  private readonly hooks: PhoneHooks;
  private readonly buttons = new Map<string, { readonly button: HTMLButtonElement; readonly badge: HTMLSpanElement; readonly said: HTMLSpanElement }>();
  private readonly agentsButton = need('#phone-agents', HTMLButtonElement);
  private readonly agentsSheet: HTMLDialogElement;
  private readonly moreSheet: HTMLDialogElement;
  private readonly tree: TreeView;
  private readonly more: HTMLButtonElement;
  /** The branches the reader closed: the tree is drawn again from the graph, and they stay closed. */
  private readonly closed = new Set<string>();

  constructor(context: ViewContext, hooks: PhoneHooks) {
    this.hooks = hooks;
    const bar = need('.phonebar', HTMLElement);
    for (const item of BAR) {
      const badge = countBadge(0);
      // The count is said after the label, so the name starts with the words shown.
      const said = visuallyHidden('');
      const made = el('button', { type: 'button', 'data-surface': item.id }, icon(item.icon), el('span', {}, item.label), badge, said);
      made.addEventListener('click', () => hooks.surface(item.id));
      this.buttons.set(item.id, { button: made, badge, said });
      bar.append(made);
    }
    this.more = el('button', { type: 'button', 'aria-haspopup': 'dialog', 'data-surface': 'more' }, icon('more'), el('span', {}, 'More'));
    bar.append(this.more);

    this.tree = new TreeView({
      label: 'Agents',
      onActivate: (id) => {
        if (!ActorIdBrand.is(id)) return;
        this.agentsSheet.close();
        context.open(id);
        hooks.surface('chat');
        this.agentsButton.focus();
      },
      onToggle: (id, expand) => {
        if (expand) this.closed.delete(id);
        else this.closed.add(id);
        this.drawTree();
      },
    });
    this.agentsSheet = sheet('Agents', 'sheet-agents', this.tree.element);
    this.agentsButton.addEventListener('click', () => {
      this.drawTree();
      this.agentsSheet.showModal();
      this.tree.focus(context.view().conversation);
    });

    const choose = (run: () => void): void => {
      this.moreSheet.close();
      run();
    };
    const entry = (label: string, glyph: IconName, run: () => void): HTMLElement => {
      const made = el('button', { type: 'button' }, icon(glyph), label);
      made.addEventListener('click', () => choose(run));
      return el('li', {}, made);
    };
    const list = el(
      'ul',
      { class: 'sheet-menu' },
      entry('Files', 'files', () => hooks.surface('files')),
      ...CENTRE_VIEWS.map((view) => entry(view, VIEW_ICONS[view], () => hooks.openView(view))),
      entry('Usage', 'gauge', () => hooks.usage()),
      entry('Session log', 'agents', () => {
        context.open(context.info.directory);
        hooks.surface('chat');
      }),
    );
    this.moreSheet = sheet('More', 'sheet-more', list);
    this.more.addEventListener('click', () => {
      this.moreSheet.showModal();
      list.querySelector('button')?.focus();
    });
  }

  private drawTree(): void {
    const keep = (node: TreeNode): TreeNode => ({ ...node, expanded: !this.closed.has(node.id), ...(node.children === undefined ? {} : { children: node.children.map(keep) }) });
    this.tree.update(this.hooks.agentNodes().map(keep));
  }

  /** Removes its sheets from the body (`Page.dispose`). */
  dispose(): void {
    this.agentsSheet.remove();
    this.moreSheet.remove();
  }

  /** The agent open: its name at the top opens the sheet. */
  setAgent(name: string): void {
    this.agentsButton.replaceChildren(el('span', { class: 'phone-agent-name' }, name), icon('chevron'));
    this.agentsButton.setAttribute('aria-label', `Agent: ${name}`);
  }

  setSurface(surface: Surface): void {
    for (const [id, { button }] of this.buttons) {
      if (id === surface) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    if (surface === 'files' || surface === 'view') this.more.setAttribute('aria-current', 'page');
    else this.more.removeAttribute('aria-current');
  }

  setBadges(changes: number, runs: number): void {
    const changed = this.buttons.get('changes');
    const terminal = this.buttons.get('terminal');
    if (changed !== undefined) {
      setCount(changed.badge, changes);
      changed.said.textContent = changes === 0 ? '' : `, ${changes} ${changes === 1 ? 'file' : 'files'}`;
    }
    if (terminal !== undefined) {
      setCount(terminal.badge, runs);
      terminal.said.textContent = runs === 0 ? '' : `, ${runs} new ${runs === 1 ? 'run' : 'runs'}`;
    }
  }
}
