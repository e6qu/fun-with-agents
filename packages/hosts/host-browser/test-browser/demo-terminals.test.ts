// The user's terminals in the demo (design 32.5, 32.4): the browser host, as
// static files, runs a terminal's commands in its own realm, as a server does.
// Two terminals keep their own directories and variables, and Ctrl+C stops a
// command the shell cannot hear. Stopping it ends the realm; the demo's realm
// holds the workspace in memory and cannot be started again in that tab, so
// the next command says so, with the reason. A reload continues the stored
// session with each terminal's history, and a closed terminal stays closed.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { demoShown, serveDemo } from './demo-support.ts';

const demo = await serveDemo();
after(() => demo.close());

const WAIT_MS = 60_000;

/** A command the shell cannot hear a kill in: a regular expression that backtracks for far longer than any limit. */
const UNSTOPPABLE = "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' | grep -E '^(a+)+b$'";

interface InPage {
  readonly document: {
    querySelectorAll(selector: string): { readonly length: number };
    querySelector(selector: string): { readonly textContent: string | null } | null;
  };
}

interface Run {
  readonly source: string;
  readonly output: string;
  readonly end: string;
}

function said(page: Page): string[] {
  return [...demo.console, `the page is at ${page.url()}`];
}

async function runsOf(page: Page, terminal: number): Promise<readonly Run[]> {
  return page.$$eval(`#terminal-panel-${terminal} .fwa-terminal-run`, (nodes) =>
    nodes.map((node) => ({
      source: node.querySelector('.fwa-terminal-source')?.textContent ?? '',
      output: node.querySelector('.fwa-terminal-output')?.textContent ?? '',
      end: node.querySelector('.fwa-terminal-end')?.textContent ?? '',
    })),
  );
}

/** Types a command into a terminal and waits for it to end. */
async function run(page: Page, terminal: number, command: string): Promise<readonly Run[]> {
  const before = (await runsOf(page, terminal)).length;
  const input = page.locator(`#terminal-panel-${terminal} .fwa-terminal-input`);
  await input.fill(command);
  await input.press('Enter');
  return ended(page, terminal, before + 1);
}

async function ended(page: Page, terminal: number, count: number): Promise<readonly Run[]> {
  await page.waitForFunction(
    ([panel, wanted]) => {
      const document = (globalThis as unknown as InPage).document;
      const last = document.querySelector(`#terminal-panel-${panel} .fwa-terminal-run:last-child .fwa-terminal-end`);
      return document.querySelectorAll(`#terminal-panel-${panel} .fwa-terminal-run`).length === wanted && last !== null && last.textContent !== 'running…';
    },
    [terminal, count] as const,
    { timeout: WAIT_MS },
  );
  return runsOf(page, terminal);
}

async function tabNames(page: Page): Promise<readonly string[]> {
  return page.$$eval('#terminal [role="tablist"][aria-label="Terminals"] [role="tab"]', (tabs) => tabs.map((tab) => tab.textContent ?? ''));
}

async function terminalView(page: Page, tabs: number): Promise<void> {
  await page.click('#tab-terminal');
  await page.waitForFunction((wanted) => (globalThis as unknown as InPage).document.querySelectorAll('#terminal [role="tablist"][aria-label="Terminals"] [role="tab"]').length === wanted, tabs, { timeout: WAIT_MS });
}

test('32.5, 32.4: the demo\'s terminals keep their own directories and variables, Ctrl+C stops a long command and says the realm ended, and a reload keeps both histories', { timeout: 420_000 }, async () => {
  for (const open of demo.context.pages()) await open.close();
  const page = await demo.open();
  // "Clear stored data" is offered only when something is stored.
  if (await page.isVisible('#demo-clear')) {
    await page.click('#demo-clear');
    await page.click('dialog.fwa-dialog button[data-value="clear"]');
    await page.locator('#demo-notice', { hasText: 'was deleted' }).waitFor({ timeout: 30_000 });
  }
  await page.click('#gate button[type="submit"]');
  await demoShown(page, said(page));

  await terminalView(page, 1);
  assert.deepEqual(await tabNames(page), ['Agent runs']);
  await page.waitForSelector('#terminal-new:not([aria-disabled])', { timeout: WAIT_MS });
  await page.click('#terminal-new');
  await page.waitForSelector('#terminal-panel-1 .fwa-terminal-input:focus', { timeout: WAIT_MS });
  assert.deepEqual((await run(page, 1, 'mkdir -p a && cd a && export WHO=one')).map((one) => one.end), ['exit 0']);
  assert.equal((await run(page, 1, 'pwd; echo "$WHO"'))[1]?.output, '/workspace/a\none\n');

  await page.click('#terminal-new');
  await page.waitForSelector('#terminal-panel-2 .fwa-terminal-input:focus', { timeout: WAIT_MS });
  assert.equal((await run(page, 2, 'pwd; echo "[$WHO]"'))[0]?.output, '/workspace\n[]\n');

  const input = page.locator('#terminal-panel-2 .fwa-terminal-input');
  await input.fill(UNSTOPPABLE);
  await input.press('Enter');
  await page.waitForSelector('#terminal-panel-2 .fwa-terminal-stop:visible', { timeout: WAIT_MS });
  await input.press('Control+c');
  assert.equal((await ended(page, 2, 2))[1]?.end, 'stopped (Ctrl+C)');
  // The kill ended the realm, which held the workspace in memory: the tab says so instead of starting another.
  const gone = await run(page, 2, 'echo after');
  assert.match(gone[2]?.end ?? '', /^ended: .*realm ended.*no realm is started again/, `${JSON.stringify(gone)}\n${said(page).join('\n')}`);

  // The stored session is continued on a reload, with the terminals, their histories, directories and variables.
  await page.reload();
  await demoShown(page, said(page));
  await terminalView(page, 3);
  assert.deepEqual(await tabNames(page), ['Agent runs', 'Terminal 1', 'Terminal 2']);
  await page.click('#terminal-tab-1');
  assert.deepEqual(
    (await runsOf(page, 1)).map((one) => one.source),
    ['/workspace $ mkdir -p a && cd a && export WHO=one', '/workspace/a $ pwd; echo "$WHO"'],
  );
  assert.equal((await run(page, 1, 'pwd; echo "$WHO"'))[2]?.output, '/workspace/a\none\n', 'the stored workspace still has the directory');
  await page.click('#terminal-tab-2');
  assert.equal((await run(page, 2, 'echo after'))[3]?.output, 'after\n');
  assert.deepEqual((await runsOf(page, 2)).map((one) => one.end.replace(/:.*/s, '')), ['exit 0', 'stopped (Ctrl+C)', 'ended', 'exit 0']);

  // A closed terminal goes, and stays gone after a reload.
  await page.click('#terminal-panel-2 .fwa-terminal-tools button:has-text("Close terminal")');
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#terminal [role="tab"]').length === 2, undefined, { timeout: WAIT_MS });
  await page.reload();
  await demoShown(page, said(page));
  await terminalView(page, 2);
  assert.deepEqual(await tabNames(page), ['Agent runs', 'Terminal 1']);
  assert.deepEqual(demo.problems, []);
  await page.close();
});
