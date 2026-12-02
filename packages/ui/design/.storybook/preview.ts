// Every story is drawn with the tokens and the component styles, in the theme
// the toolbar chooses: light, dark, or the system's.

import type { Preview } from '@storybook/html-vite';
import '../styles/tokens.css';
import '../styles/components.css';
import './stories.css';
import { setTheme } from '../src/index.ts';
import type { ThemeChoice } from '../src/index.ts';

function isChoice(value: unknown): value is ThemeChoice {
  return value === 'light' || value === 'dark' || value === 'system';
}

const preview: Preview = {
  globalTypes: {
    theme: {
      description: 'The theme the stories are drawn in',
      toolbar: {
        title: 'Theme',
        icon: 'mirror',
        items: [
          { value: 'light', title: 'Light' },
          { value: 'dark', title: 'Dark' },
          { value: 'system', title: 'System' },
        ],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: { theme: 'light' },
  decorators: [
    (story, context) => {
      const theme: unknown = context.globals['theme'];
      // The toolbar's choice is the story's, and is not kept as the reader's choice for the site.
      setTheme(isChoice(theme) ? theme : 'light', false);
      return story();
    },
  ],
  parameters: { layout: 'padded' },
};

export default preview;
