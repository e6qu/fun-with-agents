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

/**
 * Why a test that keeps more than a few megabytes in the origin private file
 * system is not run in this engine, or false where it is. WebKit, as
 * Playwright builds it, refuses such writes from the sandbox origin with
 * QuotaExceededError, and nothing a test can do raises its quota. See STATUS.
 */
export const largeStorageSkip: string | false = engineName === 'webkit' ? "WebKit's quota for the sandbox origin's private files is too small for this test (QuotaExceededError)" : false;

/**
 * Why a test that ends the realm's Worker while it runs a loop in WebAssembly
 * is not run in this engine, or false where it is. In CI, WebKit had not given
 * up the workspace's files 6 seconds after such a Worker was terminated, and
 * the next realm could not open them ("The object is in an invalid state").
 * See STATUS.
 */
export const loopKillSkip: string | false = engineName === 'webkit' ? 'WebKit does not give up the files of a Worker ended in a WebAssembly loop in time for the next realm (see STATUS)' : false;
