// What a view shows and says: tables, fields, code, diffs, the terminal, the
// dialog and toasts.

import type { Meta, StoryObj } from '@storybook/html-vite';
import { Toaster, TerminalSurface, button, codeBlock, dataTable, diffBlock, el, openDialog, statusBadge, tableScroller, textField } from '../src/index.ts';

const meta: Meta = { title: 'Content' };
export default meta;

// In its scrolling box, as a view shows it: in a narrow place the box scrolls and nothing is broken.
export const Table: StoryObj = {
  render: () =>
    tableScroller(
      dataTable(
        'Nodes of the workflow',
        [
          { key: 'node', label: 'Node' },
          { key: 'state', label: 'State' },
          { key: 'cost', label: 'Cost', numeric: true },
        ],
        [
          { key: 'plan', cells: ['plan', statusBadge('Succeeded', 'success'), '$0.04'] },
          { key: 'build', cells: ['build', statusBadge('Running', 'running'), '$0.11'] },
          { key: 'review', cells: ['review', statusBadge('Blocked', 'neutral'), '$0.00'] },
        ],
      ),
      'Nodes of the workflow',
    ),
};

export const Fields: StoryObj = {
  render: () => {
    const token = textField({ label: 'Token', type: 'password', description: 'The token the server was started with.', autocomplete: 'off' });
    const message = textField({ label: 'Message to the agent', multiline: true, description: 'Enter sends. Shift+Enter starts a new line.' });
    return el('form', { class: 'story-form', 'aria-label': 'Example form' }, token.element, message.element, button('Send', { variant: 'primary', type: 'submit' }));
  },
};

export const Code: StoryObj = {
  render: () => codeBlock('export function add(a: number, b: number): number {\n  return a + b;\n}\n', 'Example code', { language: 'TypeScript' }),
};

export const Diff: StoryObj = {
  render: () =>
    diffBlock('src/add.ts', [
      { kind: 'Same', text: 'export function add(a: number, b: number): number {' },
      { kind: 'Removed', text: '  return a - b;' },
      { kind: 'Added', text: '  return a + b;' },
      { kind: 'Same', text: '}' },
    ]),
};

export const Terminal: StoryObj = {
  render: () => {
    const terminal = new TerminalSurface('Program runs');
    terminal.update(
      [
        { key: '1', prompt: '$ ', source: 'mkdir -p src && echo written', output: 'written\n', end: 'exit 0', tone: 'success' },
        { key: '2', prompt: '$ ', source: 'cat src/missing.txt', output: 'cat: src/missing.txt: No such file or directory\nexit code 1\n', end: 'failed', tone: 'danger' },
        { key: '3', prompt: 'python> ', source: 'print(sum(range(10)))', note: 'code', output: '45\n', end: 'outcome unknown', tone: 'warning' },
      ],
      'Nothing has run yet.',
    );
    return terminal.element;
  },
};

export const Dialog: StoryObj = {
  render: () => {
    const said = el('p', { role: 'status' }, '');
    const open = button('Rewind…', {
      onClick: () => {
        void openDialog({
          title: 'Rewind to turn 1?',
          body: [el('p', {}, 'Undoes turns 1–2.')],
          // The story is the page: nothing ends the dialog but an answer.
          until: new AbortController().signal,
          actions: [
            { label: 'Cancel', value: 'cancel' },
            { label: 'Rewind', value: 'rewind', variant: 'danger' },
          ],
        }).then((value) => {
          said.textContent = value === undefined ? 'Closed without a choice.' : `Chose: ${value}.`;
        });
      },
    });
    return el('div', {}, open, said);
  },
};

export const Toasts: StoryObj = {
  render: () => {
    const toaster = new Toaster();
    return el(
      'div',
      {},
      el(
        'div',
        { class: 'story-row' },
        button('Say it was sent', { onClick: () => toaster.show({ text: 'Message sent.', tone: 'success' }) }),
        button('Say it failed', { onClick: () => toaster.show({ text: 'The message was not sent: the connection was lost.', tone: 'danger' }) }),
      ),
      toaster.element,
    );
  },
};
