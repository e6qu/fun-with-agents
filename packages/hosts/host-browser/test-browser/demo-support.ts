// The demo as GitHub Pages serves it (DESIGN 32.4): built by the same code as
// `pnpm run demo:build`, into a directory of the test's own, and served under
// the base path `/fun-with-agents/demo/` by a server that, like Pages, sends
// files and no header of the host's choosing. Its one origin is this
// machine's, which the build names as the app origin.

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { openContext } from './engine.ts';
import type { Browser, BrowserContext, Page } from 'playwright';
import { nodeHost } from '@fwa/host-node';
import { buildStaticDemo } from '../src/node/static-build.ts';
import { freePort } from './support.ts';

export const BASE_PATH = '/fun-with-agents/demo/';

/** The limit of the stored workspace the demo is built with here: the one `pnpm run demo:build` gives the site. */
export const STORED_WORKSPACE_BYTES = 67_108_864;

const TYPES: ReadonlyMap<string, string> = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.zip', 'application/zip'],
]);

export interface ServedDemo {
  /** The one origin, which the build names as the app origin. */
  readonly origin: string;
  /** The demo's page, under the base path. */
  readonly url: string;
  readonly context: BrowserContext;
  /** Every uncaught error of a page, every path the server had nothing for, and every request that left the machine unrouted. */
  readonly problems: string[];
  /** What the pages wrote to their consoles, to say why a test failed. The realm's containment probe writes a refusal there by design. */
  readonly console: string[];
  /** Every path asked of the server. */
  readonly asked: string[];
  readonly open: (options?: { readonly colorScheme: 'light' | 'dark'; readonly width: number }) => Promise<Page>;
  /**
   * Closes every page the demo has open, leaving a blank one: WebKit's
   * browser, whose context keeps a profile on disk, quits with its last page.
   */
  readonly closePages: () => Promise<void>;
  readonly close: () => Promise<void>;
}

/** `storedWorkspaceBytes`: the limit of the stored workspace, the site's unless a test asks for another. */
export async function serveDemo(options: { readonly storedWorkspaceBytes: number } = { storedWorkspaceBytes: STORED_WORKSPACE_BYTES }): Promise<ServedDemo> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const work = mkdtempSync(join(tmpdir(), 'fwa-demo-'));
  const closing: (() => Promise<void>)[] = [() => Promise.resolve(rmSync(work, { recursive: true, force: true }))];
  const close = async (): Promise<void> => {
    for (const end of closing.reverse()) await end().catch(() => undefined);
  };
  try {
    const out = join(work, 'demo');
    await buildStaticDemo({ out, appOrigin: origin, commit: nodeHost().commit, storedWorkspaceBytes: options.storedWorkspaceBytes });
    const problems: string[] = [];
    const console: string[] = [];
    const asked: string[] = [];
    const server = createServer((request, response) => {
      const pathname = decodeURIComponent(new URL(request.url ?? '/', origin).pathname);
      asked.push(pathname);
      const relative = pathname.startsWith(BASE_PATH) ? normalize(pathname.slice(BASE_PATH.length)) : undefined;
      let file = relative === undefined || relative.startsWith('..') ? undefined : join(out, relative === '.' ? '' : relative);
      if (file !== undefined && existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
      if (file === undefined || !existsSync(file) || file.endsWith('.fwa-demo')) {
        // A probe of the realm's containment, or a page `stored` opens to read the origin's files, is not a problem.
        if (!pathname.startsWith('/fwa-test-')) problems.push(`the server has nothing at ${pathname}`);
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found\n');
        return;
      }
      response.writeHead(200, { 'content-type': TYPES.get(extname(file)) ?? 'application/octet-stream' }).end(readFileSync(file));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    closing.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { context, close: closeBrowser } = await openContext();
    closing.push(closeBrowser);
    // Nothing leaves this machine but what a test routes itself. A blob or data address is the page's own: WebKit
    // routes those too.
    await context.route((url) => (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '127.0.0.1', (route) => {
      problems.push(`a request left the machine unrouted: ${route.request().url()}`);
      return route.abort();
    });
    return {
      origin,
      url: `${origin}${BASE_PATH}`,
      context,
      problems,
      console,
      asked,
      open: async (options) => {
        const page = await context.newPage();
        if (options !== undefined) {
          await page.emulateMedia({ colorScheme: options.colorScheme });
          await page.setViewportSize({ width: options.width, height: 800 });
        }
        page.on('console', (message) => console.push(`${message.type()}: ${message.text()}`));
        page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`));
        await page.goto(`${origin}${BASE_PATH}`);
        // The choice, or, when a stored session is continued without asking, the session opening.
        await page.waitForSelector('#demo-mode-scripted, #demo-opening', { state: 'attached' });
        return page;
      },
      closePages: async () => {
        const blank = await context.newPage();
        for (const page of context.pages()) if (page !== blank) await page.close();
      },
      close,
    };
  } catch (cause) {
    await close();
    throw cause;
  }
}

/**
 * Removes what an earlier test stored, as a visitor does, and leaves the page on the chooser. A
 * stored session is continued without asking, and "Clear data" is in its top bar only once it
 * shows, so the page is let settle on the chooser or the session first.
 */
export async function clearIfStored(page: Page): Promise<void> {
  await page.waitForSelector('#demo-mode-scripted, #app:not([hidden])', { timeout: 180_000 });
  if (!(await page.isVisible('#demo-clear'))) return;
  await page.click('#demo-clear');
  await page.click('dialog.fwa-dialog button[data-value="clear"]');
  await page.locator('#demo-notice', { hasText: 'Stored data cleared' }).waitFor({ timeout: 30_000 });
}

/**
 * The agent's runs as the panel shows them, oldest first, each as its text:
 * its number and end, its command, and what it wrote. The panel holds a tab
 * for each command, the newest first, with that command's runs in order.
 */
export async function agentRuns(page: Page): Promise<readonly string[]> {
  if ((await page.getAttribute('#app', 'data-panel')) === 'closed') await page.click('#toggle-panel');
  const tabs = page.locator('#panel [role="tablist"][aria-label="Runs"] [role="tab"]');
  await tabs.first().waitFor({ timeout: 30_000 });
  const runs: string[] = [];
  for (let index = (await tabs.count()) - 1; index >= 0; index -= 1) {
    const tab = tabs.nth(index);
    await tab.click();
    await page.waitForSelector(`#run-panel[aria-labelledby="${await tab.getAttribute('id')}"] .fwa-run`, { timeout: 30_000 });
    runs.push(...(await page.locator('#run-panel .fwa-run').allInnerTexts()));
  }
  return runs;
}

/** Waits until the page shows the session. Says what the page showed instead when it does not. */
export async function demoShown(page: Page, said: readonly string[]): Promise<void> {
  try {
    await page.waitForSelector('#app:not([hidden])', { timeout: 180_000 });
  } catch {
    throw new Error(`the session was not shown. The page says: ${await page.locator('#gate').innerText()}\n${said.join('\n')}`);
  }
}
