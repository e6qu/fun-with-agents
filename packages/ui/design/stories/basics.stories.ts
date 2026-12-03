// The small parts: tokens, buttons, icons, tooltips, badges, tags, the theme button, the skip link.

import type { Meta, StoryObj } from '@storybook/html-vite';
import { PAIRS } from '../src/pure/index.ts';
import { ICON_NAMES, button, el, icon, iconButton, skipLink, statusBadge, tag, themeButton, tooltip } from '../src/index.ts';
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
      iconButton('send', 'Send', { variant: 'primary' }),
      iconButton('stop', 'Stop', { variant: 'danger' }),
      iconButton('attach', 'Attach images', { variant: 'secondary' }),
      iconButton('close', 'Close'),
    ),
};

export const Icons: StoryObj = {
  render: () =>
    el(
      'section',
      { 'aria-label': 'Icons' },
      el('p', {}, 'The icons, drawn in the colour of the text. Each is hidden from assistive technology; the control it is in is named in words.'),
      el('ul', { class: 'story-swatches' }, ...ICON_NAMES.map((name) => el('li', {}, icon(name), el('code', {}, name)))),
    ),
};

export const Tooltip: StoryObj = {
  render: () => {
    const described = button('Rewind to here…', { variant: 'danger' });
    tooltip(described, 'Ends the turns after this one; asks first.', { role: 'description' });
    return el(
      'div',
      { class: 'story-row' },
      iconButton('refresh', 'Read the files again'),
      iconButton('trash', 'Clear stored data', { variant: 'secondary' }),
      described,
      el('p', {}, 'Hover over a button or move the focus to it: the tooltip shows beside it. Escape hides it and leaves the focus where it is; it stays while the pointer is over it.'),
    );
  },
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

export const ThemeButton: StoryObj = {
  render: () => el('div', { class: 'story-row' }, themeButton(), el('p', {}, 'Each press moves to the next theme: system, light, dark. Choosing here changes the theme of this story until the toolbar is used again.')),
};

export const SkipLink: StoryObj = {
  render: () => {
    const target = el('main', { id: 'story-main' }, el('h1', {}, 'The main content'), el('p', {}, 'Press Tab to show the link, then Enter to move here.'));
    return el('div', {}, skipLink('story-main'), el('nav', { 'aria-label': 'Example' }, button('A navigation button')), target);
  },
};
