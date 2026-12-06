// The reader's shells in the demo (design 32.5, 32.4): the browser host, as
// static files, runs a shell's commands in its own realm, as a server does.
// Two shells in the bottom panel keep their own directories and variables, and
// Ctrl+C stops a command the shell cannot hear. Stopping it ends the realm;
// the demo's realm holds the workspace in memory and cannot be started again
// in that tab, so the next command says so, with the reason. A reload
// continues the stored session with each shell's history, and a closed shell
// stays closed.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { clearIfStored, demoShown, serveDemo } from './demo-support.ts';
import { engineName } from './engine.ts';

const demo = await serveDemo();
after(() => demo.close());

const WAIT_MS = 60_000;
const SHELL_TABS = '#panel [role="tablist"][aria-label="Shells"] [role="tab"]';

/** A command the shell cannot hear a kill in: a regular expression that backtracks for far longer than any limit. */
const UNSTOPPABLE = "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' | grep -E '^(a+)+b$'";

interface InPage {
  readonly document: {
    querySelectorAll(selector: string): ArrayLike<{ readonly textContent: string | null }>;
  };
}

interface Run {
  /** The command with its prompt: "main /workspace $ pwd". */
  readonly command: string;
  readonly output: string;
  readonly end: string;
}

function said(page: Page): string[] {
  return [...demo.console, `the page is at ${page.url()}`];
}

/** The shell shown, as runs: each command with its prompt, what it printed, and how it ended. */
async function shownRuns(page: Page): Promise<readonly Run[]> {
  return page.$$eval('#shell-panel .fwa-shell-line', (lines) => {
    const runs: { command: string; output: string; end: string }[] = [];
    for (const line of lines) {
      const text = line.textContent ?? '';
      if (line.classList.contains('fwa-shell-line--command')) runs.push({ command: text, output: '', end: '' });
      const last = runs[runs.length - 1];
      if (last === undefined) continue;
      if (line.classList.contains('fwa-shell-line--output')) last.output = text;
      if (line.classList.contains('fwa-shell-line--end')) last.end = text;
    }
    return runs;
  });
}

/** Waits until the shell shown has `count` runs and the last has ended. */
async function ended(page: Page, count: number): Promise<readonly Run[]> {
  await page.waitForFunction(
    (wanted) => {
      const document = (globalThis as unknown as InPage).document;
      const ends = document.querySelectorAll('#shell-panel .fwa-shell-line--end');
      return document.querySelectorAll('#shell-panel .fwa-shell-line--command').length === wanted && ends.length === wanted && ends[ends.length - 1]?.textContent !== 'running';
    },
    count,
    { timeout: WAIT_MS },
  );
  return shownRuns(page);
}

/** Types a command into the shell shown and waits for it to end. */
async function run(page: Page, command: string): Promise<readonly Run[]> {
  const before = (await shownRuns(page)).length;
  const input = page.locator('#shell-panel .fwa-terminal-input');
  await input.fill(command);
  await input.press('Enter');
  return ended(page, before + 1);
}

async function tabNames(page: Page): Promise<readonly string[]> {
  return page.$$eval(SHELL_TABS, (tabs) => tabs.map((tab) => tab.querySelector('.fwa-stab-label')?.textContent ?? ''));
}

/** Ctrl+` from the composer: the panel opens on a shell, a new one if there is none, with the focus at its prompt. */
async function openPanel(page: Page, shells: number): Promise<void> {
  await page.focus('#input');
  await page.keyboard.press('Control+`');
  await page.waitForFunction(([tabs, wanted]) => (globalThis as unknown as InPage).document.querySelectorAll(tabs).length === wanted, [SHELL_TABS, shells] as const, { timeout: WAIT_MS });
  await page.waitForSelector('#shell-panel .fwa-terminal-input:focus', { timeout: WAIT_MS });
}

test("32.5, 32.4: the demo's shells keep their own directories and variables, Ctrl+C stops a long command and says the realm ended, and a reload keeps both histories", { timeout: 420_000 }, async () => {
  await demo.closePages();
  const page = await demo.open();
  await clearIfStored(page);
  await page.click('#gate button[type="submit"]');
  await demoShown(page, said(page));

  await openPanel(page, 1);
  assert.deepEqual(await tabNames(page), ['sh 1']);
  assert.deepEqual((await run(page, 'mkdir -p a && cd a && export WHO=one')).map((one) => one.end), ['exit 0']);
  assert.equal((await run(page, 'pwd; echo "$WHO"'))[1]?.output, '/workspace/a\none');

  await page.keyboard.press('Control+Shift+`');
  await page.waitForFunction((tabs) => (globalThis as unknown as InPage).document.querySelectorAll(tabs).length === 2, SHELL_TABS, { timeout: WAIT_MS });
  await page.waitForSelector('#shell-panel .fwa-terminal-input:focus', { timeout: WAIT_MS });
  assert.equal((await run(page, 'pwd; echo "[$WHO]"'))[0]?.output, '/workspace\n[]');

  const input = page.locator('#shell-panel .fwa-terminal-input');
  await input.fill(UNSTOPPABLE);
  await input.press('Enter');
  await page.locator('#shell-panel .fwa-terminal-state', { hasText: 'Ctrl+C stops' }).waitFor({ timeout: WAIT_MS });
  await input.press('Control+c');
  assert.equal((await ended(page, 2))[1]?.end, 'stopped');
  // The kill ended the realm, which held the workspace in memory: the shell says so instead of starting another.
  // In WebKit the realm heard the stop before the kill was due (seen in CI), so it was not ended and the shell goes on.
  const heard = engineName === 'webkit';
  const gone = await run(page, 'echo after');
  if (heard) assert.equal(gone[2]?.end, 'exit 0', `${JSON.stringify(gone)}\n${said(page).join('\n')}`);
  else assert.match(gone[2]?.end ?? '', /^ended: .*realm ended.*no realm is started again/, `${JSON.stringify(gone)}\n${said(page).join('\n')}`);

  // The stored session is continued on a reload, with the shells, their histories, directories and variables.
  await page.reload();
  await demoShown(page, said(page));
  await openPanel(page, 2);
  assert.deepEqual(await tabNames(page), ['sh 1', 'sh 2']);
  await page.click('#shell-tab-1');
  assert.deepEqual(
    (await shownRuns(page)).map((one) => one.command.replace(/^\S+ /, '')),
    ['/workspace $ mkdir -p a && cd a && export WHO=one', '/workspace/a $ pwd; echo "$WHO"'],
  );
  assert.equal((await run(page, 'pwd; echo "$WHO"'))[2]?.output, '/workspace/a\none', 'the stored workspace still has the directory');
  await page.click('#shell-tab-2');
  assert.equal((await run(page, 'echo after'))[3]?.output, 'after');
  assert.deepEqual((await shownRuns(page)).map((one) => one.end.replace(/:.*/s, '')), ['exit 0', 'stopped', heard ? 'exit 0' : 'ended', 'exit 0']);

  // A closed shell goes, and stays gone after a reload.
  await page.click('#shell-tab-2 .fwa-tab-close');
  await page.waitForFunction((tabs) => (globalThis as unknown as InPage).document.querySelectorAll(tabs).length === 1, SHELL_TABS, { timeout: WAIT_MS });
  await page.reload();
  await demoShown(page, said(page));
  await openPanel(page, 1);
  assert.deepEqual(await tabNames(page), ['sh 1']);
  assert.deepEqual(demo.problems, []);
  await page.close();
});
