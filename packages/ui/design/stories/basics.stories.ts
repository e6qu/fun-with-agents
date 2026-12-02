// The small parts: tokens, buttons, badges, tags, the theme toggle, the skip link.

import type { Meta, StoryObj } from '@storybook/html-vite';
import { PAIRS } from '../src/pure/index.ts';
import { button, el, iconButton, skipLink, statusBadge, tag, themeToggle } from '../src/index.ts';
import type { Tone } from '../src/index.ts';

const meta: Meta = { title: 'Basics' };
export default meta;

export const Colours: StoryObj = {
  render: () => {
    const names = [...new Set(PAIRS.flatMap((pair) => [pair.foreground, pair.background]))].sort();
    const list = el('ul', { class: 'story-swatches' });
    for (const name of names) {
      const swatch = el('span', { class: 'story-swatch', 'aria-hidden': 'true' });
      swatch.style.background = `var(${name})`;
      list.append(el('li', {}, swatch, el('code', {}, name)));
    }
    return el('section', { 'aria-label': 'Colour tokens' }, el('p', {}, 'Each colour token, in the theme chosen in the toolbar. The pairs and their contrast are checked by the tokens test.'), list);
  },
};

export const Buttons: StoryObj = {
  render: () =>
    el(
      'div',
      { class: 'story-row' },
      button('Send', { variant: 'primary' }),
      button('Refresh'),
      button('Stop', { variant: 'danger' }),
      button('Details', { variant: 'quiet' }),
      button('main/1', { variant: 'link' }),
      button('Not now', { attributes: { disabled: '' } }),
      iconButton('×', 'Close'),
    ),
};

export const Badges: StoryObj = {
  render: () => {
    const tones: readonly [string, Tone][] = [
      ['Idle', 'neutral'],
      ['Running', 'running'],
      ['Succeeded', 'success'],
      ['Outcome unknown', 'warning'],
      ['Failed', 'danger'],
      ['Ready', 'info'],
    ];
    return el('div', { class: 'story-row' }, ...tones.map(([text, tone]) => statusBadge(text, tone)), tag('from code'), tag('workflow'));
  },
};

export const ThemeToggle: StoryObj = {
  render: () => el('div', {}, themeToggle(), el('p', {}, 'Choosing here changes the theme of this story until the toolbar is used again.')),
};

export const SkipLink: StoryObj = {
  render: () => {
    const target = el('main', { id: 'story-main' }, el('h1', {}, 'The main content'), el('p', {}, 'Press Tab to show the link, then Enter to move here.'));
    return el('div', {}, skipLink('story-main'), el('nav', { 'aria-label': 'Example' }, button('A navigation button')), target);
  },
};
