import type { Meta, StoryObj } from '@storybook/html-vite';
import { TerminalPrompt, TerminalSurface, button, createTabs, el } from '../src/index.ts';

const meta: Meta = { title: 'Terminals' };
export default meta;

/**
 * The Terminal view with a terminal the reader types into (DESIGN 32.5): the
 * agent's runs first, then the terminal, whose output is not read out as it
 * changes and whose prompt runs a line with Enter, steps through the history
 * with Up and Down, and stops a command with Ctrl+C.
 */
export const UserTerminal: StoryObj = {
  render: () => {
    const said = el('p', { role: 'status' }, '');
    const runs = new TerminalSurface('Program runs');
    runs.update([{ key: '1', prompt: '$ ', source: 'ls', output: 'README.md\nsrc\n', end: 'exit 0', tone: 'success' }], 'Nothing has run yet.');
    const output = new TerminalSurface('Output of Terminal 1', {}, undefined, { live: false });
    const history = ['pwd', 'cd src'];
    let at = history.length;
    let running = false;
    output.update([{ key: '1', prompt: '/workspace $ ', source: 'pwd', output: '/workspace\n', end: 'exit 0', tone: 'success' }], 'Nothing has run in this terminal yet.');
    const about = el('p', { id: 'story-terminal-about', class: 'fwa-terminal-about' }, 'Commands run one line at a time, without a terminal device; programs that need one are not supported.');
    const prompt: TerminalPrompt = new TerminalPrompt({
      label: 'Command for Terminal 1',
      describedBy: ['story-terminal-about'],
      onRun: (line) => {
        said.textContent = `Ran: ${line}`;
        running = true;
        prompt.setRunning(true, 'A command runs. Ctrl+C or Stop ends it.');
      },
      onStop: () => {
        said.textContent = 'Stopped.';
        running = false;
        prompt.setRunning(false, '');
      },
      onHistory: (key, line) => {
        at = key === 'Up' ? Math.max(0, at - 1) : Math.min(history.length, at + 1);
        return history[at] ?? (running ? line : '');
      },
    });
    prompt.setPrompt('/workspace $ ');
    const terminal = el('div', { class: 'fwa-terminal-panel' }, el('div', { class: 'fwa-terminal-tools' }, button('Rename'), button('Close terminal')), about, output.element, prompt.element);
    const tabs = createTabs('Terminals', [
      { label: 'Agent runs', panel: el('div', {}, runs.element) },
      { label: 'Terminal 1', panel: terminal },
    ]);
    return el('div', {}, tabs.element, said);
  },
};
