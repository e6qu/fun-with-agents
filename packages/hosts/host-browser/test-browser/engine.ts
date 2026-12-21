// The browser engine the browser tests run in: Chromium, unless FWA_BROWSER
// names Firefox or WebKit (the engine of Safari). CI runs the tests in all
// three; each is the build the Playwright version in the lockfile is made for.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import type { BrowserContext, BrowserType } from 'playwright';

const ENGINES: { readonly [name: string]: BrowserType } = { chromium, firefox, webkit };

export const engineName = process.env['FWA_BROWSER'] ?? 'chromium';

const chosen = ENGINES[engineName];
if (chosen === undefined) throw new Error(`FWA_BROWSER names no engine: "${engineName}"; it is one of ${Object.keys(ENGINES).join(', ')}`);

export const engine: BrowserType = chosen;

/** A context of the engine, and how to close it with its browser. */
export interface OpenedContext {
  readonly context: BrowserContext;
  readonly close: () => Promise<void>;
}

/**
 * A new browser context. WebKit's are opened with a profile on disk: in an
 * ephemeral one, as a private window is, WebKit refuses the origin private
 * file system and IndexedDB that the host keeps its session in.
 */
export async function openContext(): Promise<OpenedContext> {
  if (engineName === 'webkit') {
    const profile = mkdtempSync(join(tmpdir(), 'fwa-webkit-'));
    const context = await engine.launchPersistentContext(profile);
    // WebKit ends a persistent context when its last page closes, and a test that closes one page before it opens
    // the next would race that end. The page the context starts with is left open, blank, until it is closed.
    if (context.pages().length === 0) await context.newPage();
    return {
      context,
      close: async () => {
        await context.close();
        rmSync(profile, { recursive: true, force: true });
      },
    };
  }
  const browser = await engine.launch();
  const context = await browser.newContext();
  return { context, close: () => browser.close() };
}

// The embedded origin in Playwright's Linux WebKit hits QuotaExceededError
// during these fixtures. CI runs them in the macOS WebKit job as well.
export const largeStorageSkip = engineName === 'webkit' && process.platform === 'linux'
  ? 'the Linux WebKit embedded storage quota cannot hold this fixture (covered on macOS WebKit)'
  : false;
