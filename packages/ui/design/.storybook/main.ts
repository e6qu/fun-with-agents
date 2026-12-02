// Storybook for the design system (DESIGN 32.1, 32.4): the HTML renderer on
// Vite, a development tool only. Nothing under `src/` imports it, and
// `test/isolation.test.ts` checks that it stays so.

import type { StorybookConfig } from '@storybook/html-vite';

const config: StorybookConfig = {
  stories: ['../stories/*.stories.ts'],
  framework: { name: '@storybook/html-vite', options: {} },
  core: { disableTelemetry: true },
};

export default config;
