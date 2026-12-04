// The workbench's parts (DESIGN 32.2): the activity strip, the side bar and
// its collapsible sections, the status bar with the usage popover, the
// centre's tabs, the menu button, the hover card, the state dots and the
// context ring.

import type { Meta, StoryObj } from '@storybook/html-vite';
import { HoverCard, MenuButton, Popover, TabStrip, TreeView, activityStrip, collapsibleSection, contextRing, el, setCount, sideBar, stateDot, statusBar, statusItem, usageMeter, visuallyHidden } from '../src/index.ts';
import type { StripTab, TreeNode } from '../src/index.ts';

const meta: Meta = { title: 'Workbench' };
export default meta;

function said(): HTMLParagraphElement {
  return el('p', { role: 'status', class: 'story-said' });
}

/** The strip's toggles: a second press closes the side bar. The Terminal button counts the runs not seen. */
export const ActivityStrip: StoryObj = {
  render: () => {
    const status = said();
    let open: string | undefined = 'agents';
    const strip = activityStrip({
      label: 'Views',
      views: [
        { id: 'agents', icon: 'agents', label: 'Agents', keys: 'Alt 1' },
        { id: 'files', icon: 'files', label: 'Files', keys: 'Alt 2' },
      ],
      bottom: [{ id: 'terminal', icon: 'terminal', label: 'Terminal', keys: 'Ctrl `' }],
      onPress: (id) => {
        if (id !== 'terminal') open = open === id ? undefined : id;
        draw();
        status.textContent = open === undefined ? 'Side bar closed' : `${open} open`;
      },
    });
    const draw = (): void => {
      for (const [id, made] of strip.buttons) if (id !== 'terminal') made.button.setAttribute('aria-pressed', String(id === open));
    };
    const terminal = strip.buttons.get('terminal');
    if (terminal !== undefined) {
      setCount(terminal.badge, 2);
      terminal.tip.setText('Terminal, 2 new runs');
    }
    draw();
    return el('div', { class: 'story-row' }, el('div', { class: 'story-strip' }, strip.element), status);
  },
};

const AGENTS: readonly TreeNode[] = [
  {
    id: 'main',
    label: 'main',
    kind: 'branch',
    expanded: true,
    selected: true,
    state: 'run',
    description: 'Running',
    meta: '6m',
    children: [
      { id: 'test-fixer', label: 'test-fixer', kind: 'leaf', selected: false, state: 'run', description: 'Running', meta: '1m', action: { icon: 'stop', label: 'Stop test-fixer', onClick: () => {} } },
      { id: 'docs', label: 'docs', kind: 'leaf', selected: false, state: 'ok', description: 'Done', meta: '+8 −2' },
      { id: 'release', label: 'release-check', kind: 'leaf', selected: false, glyph: 'workflow', state: 'wait', description: 'Waiting', meta: '1/3' },
    ],
  },
];

/** A side bar with the agent tree, and the Review bar's collapsible sections. Each row's card shows on hover and focus. */
export const SideBars: StoryObj = {
  render: () => {
    const status = said();
    const card = new HoverCard();
    const tree = new TreeView({
      label: 'Agents',
      onActivate: (id) => { status.textContent = `Opened ${id}`; },
      onToggle: () => {},
      decorate: (item, row, node) => card.attach(row, () => ({ title: node.label, badge: { text: node.description ?? '', tone: node.state === 'run' ? 'running' : 'neutral' }, facts: [['Role', 'coder'], ['Model', 'sonnet'], ['Tokens', '12,400']] }), item),
    });
    tree.update(AGENTS);
    const changes = collapsibleSection({ title: 'Changes' });
    changes.setMeta('2 · +14 −3');
    changes.body.append(el('ul', { class: 'fwa-rows' }, el('li', { class: 'fwa-row' }, el('span', { class: 'fwa-row-name' }, 'retry.ts'), el('span', { class: 'fwa-row-dir' }, 'src'), el('span', { class: 'fwa-row-stat' }, el('span', { class: 'fwa-add' }, '+12'), ' ', el('span', { class: 'fwa-del' }, '−3')))));
    const plan = collapsibleSection({ title: 'Plan' });
    plan.setMeta('1/2');
    plan.body.append(el('ul', { class: 'fwa-plan' }, el('li', {}, stateDot('ok'), 'Reproduce'), el('li', {}, stateDot('run'), 'Fix the retry')));
    return el(
      'div',
      { class: 'story-row story-sides' },
      el('aside', { class: 'fwa-side', 'aria-label': 'Agents' }, sideBar({ title: 'Agents', body: [tree.element] })),
      el('aside', { class: 'fwa-side', 'aria-label': 'Review' }, changes.element, plan.element),
      card.element,
      status,
    );
  },
};

/** The status bar: the connection, what runs, the errors, and usage, which opens a popover; Escape closes it and gives the focus back. */
export const StatusBar: StoryObj = {
  render: () => {
    const usage = statusItem([visuallyHidden('Usage: '), '$0.42', el('span', { class: 'fwa-statusbar-sep', 'aria-hidden': 'true' }), ' 182k tokens'], { onClick: () => {} });
    const popover = new Popover(usage, { title: 'Usage', body: [usageMeter('Budget', 182_000, 1_000_000, '182k / 1M')] });
    return el(
      'div',
      {},
      statusBar(
        [statusItem([stateDot('ok', ''), 'Connected']), statusItem([stateDot('run', ''), '2 running'], { onClick: () => {} })],
        [statusItem(['⚠ 1'], { attributes: { 'aria-label': '1 log error' }, onClick: () => {} }), usage],
      ),
      popover.element,
    );
  },
};

/** The centre's tabs: the chat pinned first, then tabs that close with × or Delete. */
export const CentreTabs: StoryObj = {
  render: () => {
    const status = said();
    let tabs: StripTab[] = [
      { id: 'chat', label: 'main', tabId: 'story-ctab-chat', panelId: 'story-cpanel', icon: 'chat' },
      { id: 'diff', label: 'retry.ts', tabId: 'story-ctab-diff', panelId: 'story-cpanel', icon: 'diff', mono: true, closable: true },
      { id: 'logs', label: 'Logs', tabId: 'story-ctab-logs', panelId: 'story-cpanel', icon: 'logs', closable: true },
    ];
    let selected = 'chat';
    const panel = el('div', { id: 'story-cpanel', role: 'tabpanel', class: 'story-pane', tabindex: '0' });
    const strip = new TabStrip({
      label: 'Open views',
      onSelect: (id) => {
        selected = id;
        draw();
      },
      onClose: (id) => {
        tabs = tabs.filter((tab) => tab.id !== id);
        if (selected === id) selected = 'chat';
        status.textContent = `Closed ${id}`;
        draw();
        strip.focus(selected);
      },
    });
    const draw = (): void => {
      strip.update(tabs, selected);
      panel.setAttribute('aria-labelledby', tabs.find((tab) => tab.id === selected)?.tabId ?? '');
      panel.textContent = `Shown: ${selected}`;
    };
    draw();
    return el('div', {}, el('div', { class: 'fwa-centre-bar' }, strip.element), panel, status);
  },
};

/** A menu button with a choice of one, as the composer's delivery menu. */
export const DeliveryMenu: StoryObj = {
  render: () => {
    const status = said();
    const menu: MenuButton = new MenuButton({
      content: ['After step'],
      name: 'Delivery: After step',
      items: [
        { id: 'next', label: 'After this step' },
        { id: 'now', label: 'Now' },
        { id: 'later', label: 'When idle' },
      ],
      checked: 'next',
      onChoose: (id) => {
        status.textContent = `Delivery: ${id}`;
      },
    });
    return el('div', { class: 'story-row' }, menu.element, status);
  },
};

/** The state dots, each a shape as well as a colour, and the context ring. */
export const StateDots: StoryObj = {
  render: () => {
    const ring = contextRing();
    ring.update(82_000, 200_000, 'Context 82k / 200k');
    return el('div', { class: 'story-row' }, ...(['run', 'ok', 'fail', 'wait', 'idle'] as const).map((kind) => el('span', { class: 'story-row' }, stateDot(kind, ''), kind)), ring.element);
  },
};
