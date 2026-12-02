// Moving through things: tabs, the tree, the graph, the toolbar, the split pane.

import type { Meta, StoryObj } from '@storybook/html-vite';
import { GraphView, SplitPane, TreeView, button, createTabs, el, toolbar } from '../src/index.ts';
import type { GraphEdge, GraphNode, TreeNode } from '../src/index.ts';

const meta: Meta = { title: 'Navigation' };
export default meta;

export const Tabs: StoryObj = {
  render: () => {
    const panels = ['Conversation', 'Graph', 'Files'].map((name) => ({ label: name, panel: el('div', {}, el('p', {}, `The ${name.toLowerCase()} panel. Left and Right move between the tabs.`)) }));
    return createTabs('Views', panels).element;
  },
};

interface Folder {
  readonly name: string;
  readonly children?: readonly Folder[];
  readonly size?: string;
}

const FILES: readonly Folder[] = [
  { name: 'workspace', children: [{ name: 'src', children: [{ name: 'main.ts', size: '2.1 KB' }, { name: 'words.txt', size: '11 B' }] }, { name: 'README.md', size: '9 B' }, { name: 'empty', children: [] }] },
  { name: 'memory', children: [] },
];

export const Tree: StoryObj = {
  render: () => {
    const open = new Set(['/workspace', '/workspace/src']);
    const branches = new Set<string>();
    let selected = '/workspace/src/main.ts';
    const toNodes = (folders: readonly Folder[], parent: string): TreeNode[] =>
      folders.map((folder) => {
        const id = `${parent}/${folder.name}`;
        if (folder.children === undefined) return { id, label: folder.name, kind: 'leaf', meta: folder.size ?? '', selected: id === selected };
        branches.add(id);
        const children = folder.children.length === 0 ? [{ id: `${id}/(empty)`, label: 'Empty.', kind: 'note' as const }] : toNodes(folder.children, id);
        return { id, label: folder.name, kind: 'branch', expanded: open.has(id), children };
      });
    const tree: TreeView = new TreeView({
      label: 'Files of the workspace',
      onToggle: (id, expand) => {
        if (expand) open.add(id);
        else open.delete(id);
        tree.update(toNodes(FILES, ''));
      },
      onActivate: (id) => {
        // A folder opens or closes; a file becomes the one shown.
        if (!branches.has(id)) selected = id;
        else if (open.has(id)) open.delete(id);
        else open.add(id);
        tree.update(toNodes(FILES, ''));
      },
    });
    tree.update(toNodes(FILES, ''));
    return el('div', { class: 'story-narrow' }, tree.element);
  },
};

export const Graph: StoryObj = {
  render: () => {
    const box = (id: string, column: number, row: number, subtitle: string, tone: GraphNode['tone']): GraphNode => ({
      id,
      x: 16 + column * 155,
      y: 16 + row * 76,
      width: 190,
      height: 54,
      title: id,
      subtitle,
      tone,
      description: `The agent ${id}, a ${subtitle.replace(' · ', ', ')}.`,
    });
    const nodes = [box('main', 0, 0, 'lead · Running', 'running'), box('main/1', 1, 1, 'worker · Completed', 'success'), box('main/2', 1, 2, 'reviewer · Failed', 'danger'), box('flow/1', 0, 3, 'workflow · Running', 'info')];
    const edges: GraphEdge[] = [
      { id: 'e1', path: 'M 30 70 V 119 H 171', kind: 'structural', arrow: false, description: 'main spawned main/1' },
      { id: 'e2', path: 'M 30 70 V 195 H 171', kind: 'structural', arrow: false, description: 'main spawned main/2' },
      { id: 'e3', path: 'M 361 119 C 400 119, 400 195, 367 195', kind: 'review', arrow: true, description: 'main/2 reviewed main/1' },
      { id: 'e4', path: 'M 206 271 C 260 271, 260 43, 212 43', kind: 'mail', arrow: true, description: 'flow/1 mailed main' },
    ];
    const said = el('p', { role: 'status' }, 'Nothing opened yet.');
    const view = new GraphView({ label: 'An example graph', onOpenNode: (id) => (said.textContent = `Opened ${id}.`), onOpenEdge: (id) => (said.textContent = `Opened the link ${id}.`) });
    view.update(600, 330, nodes, edges);
    return el('div', {}, view.element, said);
  },
};

export const Toolbar: StoryObj = {
  render: () => toolbar('Conversation actions', [button('Refresh'), button('Copy link'), button('Stop', { variant: 'danger' })]),
};

export const SplitPanes: StoryObj = {
  render: () => {
    const split = new SplitPane({
      first: el('div', { class: 'story-pane' }, el('p', {}, 'The file list. Move the separator with Left and Right.')),
      second: el('div', { class: 'story-pane' }, el('p', {}, 'The file.')),
      label: 'Resize the file list',
      direction: 'horizontal',
      initial: 35,
    });
    split.element.classList.add('story-split');
    return split.element;
  },
};
