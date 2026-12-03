// A conversation and what a view says about itself: messages, tool cards, the
// turn divider, notices and the empty state.

import type { Meta, StoryObj } from '@storybook/html-vite';
import { chatMessage, codeBlock, el, emptyState, notice, toolCard, turnDivider } from '../src/index.ts';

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
      notice('Connection lost. Reconnecting…', { tone: 'info' }),
      notice('Stopped: the token limit was reached. Raise the limit in the session settings to go on.', { tone: 'warning' }),
      notice('The model provider refused the request: the key was not accepted.', {
        tone: 'error',
        more: { summary: 'Details', text: 'HTTP 401 from the provider: invalid x-api-key.' },
        action: { label: 'Send again', onClick: () => { status.textContent = 'The message is back in the composer.'; } },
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

export const ToolCard: StoryObj = {
  render: () =>
    el(
      'div',
      { class: 'story-conversation' },
      toolCard({ title: 'Read src/add.ts', subject: 'src/add.ts', status: { text: 'Succeeded', tone: 'neutral' }, origin: 'model', open: false, body: [codeBlock('export function add(a: number, b: number): number {\n  return a + b;\n}\n', 'Contents of src/add.ts')] }),
      toolCard({ title: 'Run python main.py', subject: 'python main.py', status: { text: 'Running', tone: 'running' }, origin: 'code', open: false, body: [el('p', { class: 'fwa-card-note' }, 'Started by a program the model ran.')] }),
      toolCard({ title: 'Keep a snapshot of the workspace', subject: '', status: { text: 'Succeeded', tone: 'neutral' }, origin: 'system', open: false, body: [el('p', { class: 'fwa-card-note' }, 'Kept before turn 2, so that a rewind can go back to it.')] }),
      toolCard({ title: 'Run cat src/missing.txt', subject: 'cat src/missing.txt', status: { text: 'Failed', tone: 'danger' }, origin: 'model', open: true, body: [codeBlock('cat: src/missing.txt: No such file or directory\nexit code 1\n', 'Output of cat src/missing.txt')] }),
    ),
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
      turnDivider('Turn 1 · snapshot kept'),
      chatMessage('user', [el('div', { class: 'fwa-prose' }, el('p', {}, 'Fix add.ts so that it adds, and run the tests.'))]),
      chatMessage('agent', [answer]),
      el('p', { class: 'fwa-divider' }, el('span', { class: 'fwa-divider-text' }, 'Completed.')),
    );
  },
};
