// The demo's stored workspace (DESIGN 32.4, K1): past the limit the build
// names, or when the browser refuses to store it, the session goes on in
// memory, a toast says so, and the stored record says why, so a reload starts
// a new session instead of continuing from a workspace left behind.
//
// The demo is built here with a limit of a few kilobytes, which the first
// commit is over. The refusal is the browser's: IndexedDB's put throws, as it
// does when the origin is out of quota. The toast comes at the first commit,
// which can be while the session is still opening, and goes after 20 seconds:
// the page records every toast from its start.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { DEMO_DONE } from '../src/web/demo/script.ts';
import { BASE_PATH, STORED_WORKSPACE_BYTES, clearIfStored, demoShown, serveDemo } from './demo-support.ts';
import type { ServedDemo } from './demo-support.ts';
import { send } from './support.ts';

const small = await serveDemo({ storedWorkspaceBytes: 4096 });
const usual = await serveDemo({ storedWorkspaceBytes: STORED_WORKSPACE_BYTES });
after(async () => {
  await small.close();
  await usual.close();
});

interface Recording {
  fwaToasts: string[];
  readonly document: unknown;
  readonly MutationObserver: new (callback: (records: readonly { readonly addedNodes: Iterable<unknown> }[]) => void) => { observe(target: unknown, options: { readonly subtree: boolean; readonly childList: boolean }): void };
}

/** Opens the demo in a page that records each toast it shows, with its tone; with `refuse`, a browser whose IndexedDB will not store a record. */
async function openRecording(demo: ServedDemo, refuse: boolean): Promise<Page> {
  const page = await demo.context.newPage();
  page.on('console', (message) => demo.console.push(`${message.type()}: ${message.text()}`));
  page.on('pageerror', (error) => demo.problems.push(`uncaught: ${error.message}`));
  await page.addInitScript(() => {
    const here = globalThis as unknown as Recording;
    here.fwaToasts = [];
    // The document itself is observed: it has no element yet when this runs.
    new here.MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const added = node as { readonly className?: unknown; readonly textContent: string | null };
          if (typeof added.className === 'string' && added.className.split(' ').includes('fwa-toast')) here.fwaToasts.push(`${added.textContent ?? ''} [${added.className}]`);
        }
      }
    }).observe(here.document, { subtree: true, childList: true });
  });
  if (refuse) {
    // What a browser out of quota does: the put of a record throws. Everything else of IndexedDB works.
    await page.addInitScript(() => {
      const store = (globalThis as unknown as { IDBObjectStore?: { prototype: { put: unknown } } }).IDBObjectStore;
      if (store === undefined) return;
      store.prototype.put = () => {
        throw new DOMException('the origin has no room left', 'QuotaExceededError');
      };
    });
  }
  await page.goto(`${demo.origin}${BASE_PATH}`);
  await page.waitForSelector('#demo-mode-scripted, #demo-opening', { state: 'attached' });
  return page;
}

/** Starts the demo agent's session from the chooser, runs its first turn to the end, and returns the toasts about storing the workspace. */
async function firstTurn(demo: ServedDemo, page: Page): Promise<readonly string[]> {
  await clearIfStored(page);
  await page.click('#gate button[type="submit"]');
  await demoShown(page, demo.console);
  await send(page, 'Show me what you can do.');
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 180_000 });
  const toasts = await page.evaluate(() => (globalThis as unknown as Recording).fwaToasts);
  return toasts.filter((toast) => toast.includes('Workspace') || toast.includes('workspace'));
}

/** After a reload the visitor is asked again: there was nothing to continue. */
async function askedAgain(demo: ServedDemo, page: Page): Promise<void> {
  await page.reload();
  await page.waitForSelector('#demo-mode-scripted, #app:not([hidden])', { timeout: 180_000 });
  assert.equal(await page.isVisible('#demo-mode-scripted'), true, `the chooser, not the session: ${demo.console.slice(-20).join('\n')}`);
}

test('32.4, K1 on the demo: a workspace over the stored limit is not kept; the turn goes on in memory, a toast says why, and a reload starts a new session', { timeout: 300_000 }, async () => {
  const page = await openRecording(small, false);
  const toasts = await firstTurn(small, page);
  assert.equal(toasts.length, 1, JSON.stringify(toasts));
  assert.match(toasts[0] ?? '', /^Workspace not saved: [\d.]+ MB, over the 0\.0 MB limit\. A reload starts a new session\.Dismiss? \[fwa-toast fwa-tone-warning\]$/);
  await askedAgain(small, page);
  assert.deepEqual(small.problems, []);
  await page.close();
});

test('32.4, K1 on the demo: a browser that refuses to store the workspace gets the same: a toast with its reason, the session in memory, and a new session on a reload', { timeout: 300_000 }, async () => {
  const page = await openRecording(usual, true);
  const toasts = await firstTurn(usual, page);
  assert.equal(toasts.length, 1, JSON.stringify(toasts));
  assert.match(toasts[0] ?? '', /^Workspace not saved: the browser refused it \(.*no room left.*\)\. A reload starts a new session\.Dismiss? \[fwa-toast fwa-tone-warning\]$/);
  // The session went on: a second turn in the same tab runs.
  await send(page, 'Once more.');
  await page.waitForFunction((done) => ((globalThis as unknown as { document: { querySelector(selector: string): { textContent: string | null } | null } }).document.querySelector('#items')?.textContent ?? '').split(done).length === 3, DEMO_DONE, { timeout: 180_000 });
  await askedAgain(usual, page);
  assert.deepEqual(usual.problems, []);
  await page.close();
});
