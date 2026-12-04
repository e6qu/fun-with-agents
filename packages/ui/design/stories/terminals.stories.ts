import type { Meta, StoryObj } from '@storybook/html-vite';
import { RunView, ShellView, TabStrip, el, iconButton, panelBar } from '../src/index.ts';
import type { ShellLine } from '../src/index.ts';

const meta: Meta = { title: 'Terminals' };
export default meta;

/**
 * The terminal panel (DESIGN 32.5): the agent's Runs and the reader's Shells,
 * two tablists in one bar. A run shows every run of its command; a shell
 * runs a line with Enter, steps through its history with Up and Down, stops
 * with Ctrl+C, and queues a line typed while one runs.
 */
export const TerminalPanel: StoryObj = {
  render: () => {
    const said = el('p', { role: 'status' }, '');
    const runPanel = el('div', { id: 'story-run-panel', role: 'tabpanel', 'aria-labelledby': 'story-run-tab', class: 'fwa-term-panel' });
    const shellPanel = el('div', { id: 'story-shell-panel', role: 'tabpanel', 'aria-labelledby': 'story-shell-tab', class: 'fwa-term-panel' });
    let selected = 'shell';
    let pinned = false;
    const history = ['pwd', 'cd src'];
    let at = history.length;
    let running: string | undefined;
    const queue: string[] = [];
    const lines: ShellLine[] = [{ kind: 'command', prompt: 'main /workspace $', command: 'pwd' }, { kind: 'output', text: '/workspace' }, { kind: 'end', text: 'exit 0', tone: 'ok' }];
    const run = new RunView({ onGoToCall: (key) => { said.textContent = `Go to call ${key}`; }, onPin: () => { pinned = !pinned; draw(); }, onCopy: () => { said.textContent = 'Copied'; } });
    const shell: ShellView = new ShellView({
      name: 'sh 1',
      label: 'Command: sh 1',
      onRun: (line) => {
        shell.prompt.input.value = '';
        if (running !== undefined) {
          queue.push(line);
          lines.push({ kind: 'queued', command: line });
        } else {
          running = line;
          lines.push({ kind: 'command', prompt: 'main /workspace $', command: line });
          shell.prompt.setRunning(true, 'Running');
          said.textContent = `Ran: ${line}`;
        }
        shell.update(lines);
      },
      onStop: () => {
        running = undefined;
        lines.push({ kind: 'end', text: 'stopped', tone: 'warn' });
        shell.prompt.setRunning(false, '');
        shell.update(lines);
        said.textContent = 'Stopped.';
      },
      onHistory: (key, line) => {
        at = key === 'Up' ? Math.max(0, at - 1) : Math.min(history.length, at + 1);
        return history[at] ?? (running !== undefined ? line : '');
      },
    });
    shell.prompt.setPrompt('main /workspace $ ');
    runPanel.append(run.element);
    shellPanel.append(shell.element);
    const runs = new TabStrip({ label: 'Runs', onSelect: () => { selected = 'run'; draw(); } });
    const shells = new TabStrip({ label: 'Shells', onSelect: () => { selected = 'shell'; draw(); }, onClose: () => { said.textContent = 'Closed sh 1'; } });
    const draw = (): void => {
      runs.update([{ id: 'run', label: 'npm test', tabId: 'story-run-tab', panelId: 'story-run-panel', mono: true, mark: 'fail', description: 'Failed', tip: 'npm test · main', pinned }], selected === 'run' ? 'run' : undefined);
      shells.update([{ id: 'shell', label: 'sh 1', tabId: 'story-shell-tab', panelId: 'story-shell-panel', mono: true, closable: true }], selected === 'shell' ? 'shell' : undefined);
      runPanel.hidden = selected !== 'run';
      shellPanel.hidden = selected !== 'shell';
      run.update({
        command: 'npm test',
        agent: 'main',
        pinned,
        runs: [
          { key: 'c1', head: '#1 12:04:31 4.2s', end: { text: 'exit 1', tone: 'fail' }, prompt: '$ npm test', output: '✗ retries on 503\n21 passed, 1 failed' },
          { key: 'c2', head: '#2 12:06:02 4.0s', end: { text: 'exit 0', tone: 'ok' }, prompt: '$ npm test', output: '22 passed' },
        ],
        highlight: 'c1',
      });
    };
    shell.update(lines);
    draw();
    const bar = panelBar(
      [
        { name: 'Runs', tabs: runs.element },
        { name: 'Shells', tip: 'Your shells. Not sent to the agent.', tabs: shells.element, tools: [iconButton('plus', 'New shell', { keys: 'Ctrl Shift `' })] },
      ],
      [iconButton('maximize', 'Maximize'), iconButton('close', 'Close')],
    );
    return el('div', {}, el('section', { class: 'fwa-panel story-panel', 'aria-label': 'Terminal' }, bar, el('div', { class: 'fwa-term-panels' }, runPanel, shellPanel)), said);
  },
};
