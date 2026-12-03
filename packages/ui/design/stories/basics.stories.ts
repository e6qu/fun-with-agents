// The small parts: tokens, buttons, icons, tooltips, badges, tags, the theme button, the skip link.

import type { Meta, StoryObj } from '@storybook/html-vite';
import { DECORATIVE, PAIRS } from '../src/pure/index.ts';
import { ICON_NAMES, button, el, icon, iconButton, skipLink, statusBadge, tag, themeButton, tooltip } from '../src/index.ts';
import type { Tone } from '../src/index.ts';

const meta: Meta = { title: 'Basics' };
export default meta;

/** The colour tokens by what they are for. A token no group names is shown under the last. */
const COLOUR_GROUPS: readonly (readonly [string, RegExp])[] = [
  ['Surfaces', /^--color-(bg|surface|border|selected|hover|tooltip|diff)/],
  ['Text', /^--color-(text|accent|focus)/],
  ['Tones', /^--color-(success|warning|danger|info|neutral)/],
  ['Terminal', /^--color-term-/],
  ['Graph', /./],
];

/** A token's value as declared: one `light-dark()` pair, so both themes read at once. */
function declared(name: string): HTMLElement {
  return el('span', { class: 'story-value' }, getComputedStyle(document.documentElement).getPropertyValue(name).trim());
}

export const Colours: StoryObj = {
  render: () => {
    let names = [...new Set([...PAIRS.flatMap((pair) => [pair.foreground, pair.background]), ...DECORATIVE.keys()])].sort();
    const section = el('section', { 'aria-label': 'Colour tokens', class: 'story-stack' }, el('p', {}, 'Each colour token by its role, with its value: the light value, then the dark. The swatch is drawn in the theme chosen in the toolbar. The pairs and their contrast are checked by the tokens test.'));
    for (const [title, test] of COLOUR_GROUPS) {
      const group = names.filter((name) => test.test(name));
      names = names.filter((name) => !group.includes(name));
      const list = el('ul', { class: 'story-swatches' });
      for (const name of group) {
        const swatch = el('span', { class: 'story-swatch', 'aria-hidden': 'true' });
        swatch.style.background = `var(${name})`;
        list.append(el('li', {}, swatch, el('span', { class: 'story-token' }, el('code', {}, name), declared(name))));
      }
      section.append(el('h2', { class: 'story-heading' }, title), list);
    }
    return section;
  },
};

/** A control and the name of what it shows. */
function labelled(name: string, control: HTMLElement): HTMLElement {
  return el('figure', { class: 'story-labelled' }, control, el('figcaption', {}, name));
}

export const Buttons: StoryObj = {
  render: () =>
    el(
      'div',
      { class: 'story-stack' },
      el('h2', { class: 'story-heading' }, 'Variants'),
      el(
        'div',
        { class: 'story-row' },
        labelled('primary', button('Send', { variant: 'primary' })),
        labelled('secondary', button('Refresh')),
        labelled('quiet', button('Details', { variant: 'quiet' })),
        labelled('danger', button('Stop', { variant: 'danger' })),
        labelled('link', button('main.1', { variant: 'link' })),
      ),
      el('h2', { class: 'story-heading' }, 'Sizes'),
      el(
        'div',
        { class: 'story-row' },
        labelled('regular', button('Read the documentation')),
        labelled('large, primary', button('Try it in your browser', { variant: 'primary', size: 'large' })),
        labelled('large, secondary', button('Read the documentation', { size: 'large' })),
      ),
      el('h2', { class: 'story-heading' }, 'Icon buttons'),
      el(
        'div',
        { class: 'story-row' },
        labelled('primary', iconButton('send', 'Send', { variant: 'primary' })),
        labelled('danger', iconButton('stop', 'Stop', { variant: 'danger' })),
        labelled('secondary', iconButton('attach', 'Attach images', { variant: 'secondary' })),
        labelled('quiet', iconButton('close', 'Close')),
      ),
      el('h2', { class: 'story-heading' }, 'States'),
      el(
        'div',
        { class: 'story-row' },
        labelled('disabled', button('Not now', { attributes: { disabled: '' } })),
        labelled('unavailable, still focusable', button('Stop', { variant: 'danger', attributes: { 'aria-disabled': 'true' } })),
        labelled('busy', button('Sending…', { variant: 'primary', attributes: { 'aria-disabled': 'true', 'aria-busy': 'true' } })),
        labelled('focus ring', button('Focused', { attributes: { class: 'fwa-button fwa-button--secondary story-focus' } })),
      ),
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
    const described = button('Rewind to this turn…', { variant: 'quiet' });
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

const SCALES: readonly (readonly [string, readonly string[], (sample: HTMLElement, name: string) => void])[] = [
  ['Type', ['--font-size-xs', '--font-size-sm', '--font-size-md', '--font-size-lg', '--font-size-xl', '--font-size-2xl', '--font-size-3xl'], (sample, name) => { sample.style.fontSize = `var(${name})`; }],
  ['Space', ['--space-1', '--space-2', '--space-3', '--space-4', '--space-5', '--space-6', '--space-7'], (sample, name) => { sample.style.inlineSize = `var(${name})`; }],
  ['Radius', ['--radius-sm', '--radius-md', '--radius-lg', '--radius-pill'], (sample, name) => { sample.style.borderRadius = `var(${name})`; }],
  ['Elevation', ['--elevation-1', '--elevation-2', '--elevation-3'], (sample, name) => { sample.style.boxShadow = `var(${name})`; }],
  ['Targets', ['--target-min', '--target-touch'], (sample, name) => { sample.style.inlineSize = `var(${name})`; sample.style.blockSize = `var(${name})`; }],
];

export const Tokens: StoryObj = {
  render: () => {
    const section = el('section', { 'aria-label': 'Size tokens', class: 'story-stack' }, el('p', {}, 'The scales in tokens.css. Read text is set in the sans face; ids, paths, commands and code in the mono face. A target is the least size of a control: 24 px for a pointer, 44 px under a coarse pointer.'));
    for (const [title, names, draw] of SCALES) {
      const list = el('ul', { class: 'story-scale' });
      for (const name of names) {
        const sample = title === 'Type' ? el('span', {}, 'Run the tests again') : el('span', { class: title === 'Space' ? 'story-space-bar' : 'story-box', 'aria-hidden': 'true' });
        draw(sample, name);
        list.append(el('li', {}, el('code', {}, name), declared(name), sample));
      }
      section.append(el('h2', { class: 'story-heading' }, title), list);
    }
    return section;
  },
};
