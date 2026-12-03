import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composerAction } from '../src/pure/index.ts';
import type { ComposerKey } from '../src/pure/index.ts';

const press = (key: string, parts: Partial<Omit<ComposerKey, 'key'>> = {}): ComposerKey => ({ key, shift: false, alt: false, composing: false, ...parts });

test('a message box: Enter sends, Shift+Enter and Alt+Enter start a new line, as in other coding agents', () => {
  assert.equal(composerAction(press('Enter')), 'Send');
  assert.equal(composerAction(press('Enter', { shift: true })), 'Type');
  assert.equal(composerAction(press('Enter', { alt: true })), 'Type');
});

test('a message box: an Enter that ends an input method composition commits the word and sends nothing', () => {
  assert.equal(composerAction(press('Enter', { composing: true })), 'Type');
});

test('a message box: other keys type as usual', () => {
  for (const key of ['a', ' ', 'Tab', 'Escape', 'ArrowUp']) assert.equal(composerAction(press(key)), 'Type');
});
