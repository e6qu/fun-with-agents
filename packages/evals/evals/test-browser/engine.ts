// The browser engine the browser tests run in: Chromium, unless FWA_BROWSER
// names Firefox or WebKit (the engine of Safari). CI runs the tests in all
// three; each is the build the Playwright version in the lockfile is made for.

import { chromium, firefox, webkit } from 'playwright';
import type { BrowserType } from 'playwright';

const ENGINES: { readonly [name: string]: BrowserType } = { chromium, firefox, webkit };

export const engineName = process.env['FWA_BROWSER'] ?? 'chromium';

const chosen = ENGINES[engineName];
if (chosen === undefined) throw new Error(`FWA_BROWSER names no engine: "${engineName}"; it is one of ${Object.keys(ENGINES).join(', ')}`);

export const engine: BrowserType = chosen;
