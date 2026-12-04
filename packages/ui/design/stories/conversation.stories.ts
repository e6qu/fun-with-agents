// A conversation and what a view says about itself: messages, tool lines, the
// turn divider, notices and the empty state.

import type { Meta, StoryObj } from '@storybook/html-vite';
import { chatMessage, codeBlock, el, emptyState, iconButton, notice, toolGroup, toolLine, turnDivider } from '../src/index.ts';

const meta: Meta = { title: 'Conversation' };
export default meta;

/** A line that says what the story's last button did, for the keyboard test to read. */
function said(): HTMLParagraphElement {
  return el('p', { role: 'status', class: 'story-said' });
}

export const Notice: StoryObj = {
  render: () => {
    const status = said();
    return el(
      'div',
      { class: 'story-stack' },
      notice('Reconnecting…', { tone: 'info' }),
      notice('Token limit reached. Raise it in settings.', { tone: 'warning' }),
      notice('Key rejected', {
        tone: 'error',
        more: { summary: 'Details', text: 'HTTP 401 from the provider: invalid x-api-key.' },
        action: { label: 'Retry', onClick: () => { status.textContent = 'Retried'; } },
      }),
      status,
    );
  },
};

export const EmptyState: StoryObj = {
  render: () => {
    const status = said();
    return el(
      'div',
      { class: 'story-stack' },
      emptyState({
        title: 'No messages yet.',
        body: 'Ask the agent to write, run or change code in its sandbox.',
        action: { label: 'Show me what you can do', onClick: () => { status.textContent = 'Sent: Show me what you can do.'; } },
      }),
      emptyState({ title: 'No files yet.', body: 'The files the agent writes are listed here.' }),
      status,
    );
  },
};

/** Tool calls, one line each on a rail: a click opens what the call gave; ↗ and +N −M open its run and diff. */
export const ToolLines: StoryObj = {
  render: () => {
    const status = el('p', { role: 'status', class: 'story-said' });
    const noop = (): void => {};
    return el(
      'div',
      { class: 'story-conversation' },
      toolGroup([
        toolLine({ verb: 'Read', object: 'src/add.ts', result: { tone: 'ok', text: '' }, expanded: false, onToggle: noop, body: () => [codeBlock('export function add(a: number, b: number): number {\n  return a + b;\n}\n', 'src/add.ts')] }),
        toolLine({ verb: 'Edit', object: 'src/add.ts', diff: { added: 12, removed: 3, label: 'diff of src/add.ts', onOpen: () => { status.textContent = 'Opened diff'; } }, expanded: false, onToggle: noop, body: () => [] }),
        toolLine({ verb: '$', object: 'npm test', result: { tone: 'fail', text: '1 failed' }, meta: ['4.2s'], run: { label: 'Open run: npm test', onOpen: () => { status.textContent = 'Opened run'; } }, expanded: true, onToggle: noop, body: () => [codeBlock('✗ retries on 503\n21 passed, 1 failed\n', 'Output: npm test')] }),
        toolLine({ verb: '$', object: 'python main.py', origin: 'code', result: { tone: 'run', text: '7/20' }, run: { label: 'Open run: python main.py', onOpen: noop }, expanded: false, onToggle: noop, body: () => [] }),
        toolLine({ verb: 'Delegate →', agent: { name: 'docs', onOpen: () => { status.textContent = 'Opened docs'; } }, result: { tone: 'ok', text: '' }, expanded: false, onToggle: noop, body: () => [el('p', {}, 'Update the README.')] }),
      ]),
      status,
    );
  },
};

export const ChatItems: StoryObj = {
  render: () => {
    // The agent's answer as the web client's markdown renderer draws it: headings under the message's own, lists, code.
    const answer = el(
      'div',
      { class: 'fwa-prose' },
      el('p', {}, 'I wrote ', el('code', {}, 'add.ts'), ' and ran the tests. ', el('strong', {}, 'All three pass.')),
      el('h4', {}, 'What changed'),
      el('ul', {}, el('li', {}, 'The function now adds, where it subtracted.'), el('li', {}, 'A test for negative numbers.')),
      codeBlock('node --test add.test.ts\n# pass 3\n', 'Code in shell', { language: 'shell' }),
      el('p', {}, 'See ', el('a', { href: 'https://nodejs.org/api/test.html', rel: 'noopener noreferrer', target: '_blank', title: 'https://nodejs.org/api/test.html' }, 'the test runner'), ' for the options.'),
    );
    return el(
      'div',
      { class: 'story-conversation' },
      turnDivider('Turn 1', {}, [iconButton('diff', 'Diff of turn 1'), iconButton('rewind', 'Rewind to turn 1…')]),
      chatMessage('user', [el('div', { class: 'fwa-prose' }, el('p', {}, 'Fix add.ts so that it adds, and run the tests.'))]),
      chatMessage('agent', [answer]),
      el('p', { class: 'fwa-divider' }, el('span', { class: 'fwa-divider-text' }, 'Done')),
    );
  },
};
