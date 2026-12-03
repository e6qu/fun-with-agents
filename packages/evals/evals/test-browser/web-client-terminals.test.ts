// The user's terminals in the web client as `fwa serve` sends it (design
// 32.5, D58), driven in Chromium against a real server: "Agent runs" is the
// first tab; two terminals keep their own directories and variables; Up
// steps back through a terminal's commands; Ctrl+C stops a command the shell
// cannot hear; a terminal is renamed and closed; and a reload shows each
// terminal's history again. With "userShell" off, "New terminal" says why.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { DEFAULT_EXAMPLE, exampleConfig, scriptedProvider } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';

const WAIT_MS = 30_000;

/** A command the shell cannot hear a kill in: a regular expression that backtracks for far longer than any limit. */
const UNSTOPPABLE = "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' | grep -E '^(a+)+b$'";

interface InPage {
  readonly document: {
    querySelectorAll(selector: string): ArrayLike<{ readonly textContent: string | null }>;
    querySelector(selector: string): { readonly textContent: string | null } | null;
  };
}

interface Run {
  readonly source: string;
  readonly output: string;
  readonly end: string;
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

/** Waits until the terminal shows `count` runs and the last has ended. */
async function ended(page: Page, terminal: number, count: number): Promise<readonly Run[]> {
  await page.waitForFunction(
    ([panel, wanted]) => {
      const runs = (globalThis as unknown as InPage).document.querySelectorAll(`#terminal-panel-${panel} .fwa-terminal-run`);
      const last = (globalThis as unknown as InPage).document.querySelector(`#terminal-panel-${panel} .fwa-terminal-run:last-child .fwa-terminal-end`);
      return runs.length === wanted && last !== null && last.textContent !== 'running…';
    },
    [terminal, count] as const,
    { timeout: WAIT_MS },
  );
  return runsOf(page, terminal);
}

async function type(page: Page, terminal: number, command: string): Promise<void> {
  const input = page.locator(`#terminal-panel-${terminal} .fwa-terminal-input`);
  await input.fill(command);
  await input.press('Enter');
}

async function tabNames(page: Page): Promise<readonly string[]> {
  return page.$$eval('#terminal [role="tablist"][aria-label="Terminals"] [role="tab"]', (tabs) => tabs.map((tab) => tab.textContent ?? ''));
}

async function openTerminalView(page: Page, base: string): Promise<void> {
  await page.goto(`${base}/#token=${TOKEN}`);
  await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
  await page.click('#tab-terminal');
  await page.waitForSelector('#terminal [role="tablist"][aria-label="Terminals"]', { timeout: WAIT_MS });
}

test('32.5, D58: two terminals in the web client keep their own directories and variables, Ctrl+C stops a long command, a closed tab goes, and a reload keeps both histories', async () => {
  const served = await serve('web-terminals', scriptedProvider('anthropic', []).provider);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const problems: string[] = [];
    const httpCalls: string[] = [];
    page.on('console', (entry) => {
      if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/v3/')) httpCalls.push(request.url());
    });
    await openTerminalView(page, served.base);
    assert.deepEqual(await tabNames(page), ['Agent runs'], '"Agent runs" is the first tab, and the only one before a terminal is opened');
    await page.waitForSelector('#terminal-new:not([aria-disabled])', { timeout: WAIT_MS });

    // The first terminal: a directory and a variable of its own.
    await page.click('#terminal-new');
    await page.waitForSelector('#terminal-panel-1 .fwa-terminal-input:focus', { timeout: WAIT_MS });
    assert.deepEqual(await tabNames(page), ['Agent runs', 'Terminal 1']);
    assert.equal(await page.getAttribute('#terminal-tab-1', 'aria-selected'), 'true');
    assert.match((await page.textContent('#terminal-panel-1 .fwa-terminal-about')) ?? '', /not supported/, 'the tab says that programs needing a terminal device are not supported');
    await type(page, 1, 'mkdir -p a/b && cd a/b && export WHO=first');
    assert.deepEqual((await ended(page, 1, 1)).map((run) => run.end), ['exit 0']);
    await type(page, 1, 'pwd; echo "$WHO"');
    assert.equal((await ended(page, 1, 2))[1]?.output, '/workspace/a/b\nfirst\n');
    assert.equal(await page.textContent('#terminal-panel-1 .fwa-terminal-line .fwa-terminal-prompt'), '/workspace/a/b $ ');

    // The second: from the working tree's root, without the first one's variable.
    await page.click('#terminal-new');
    await page.waitForSelector('#terminal-panel-2 .fwa-terminal-input:focus', { timeout: WAIT_MS });
    await type(page, 2, 'pwd; echo "[$WHO]"');
    assert.equal((await ended(page, 2, 1))[0]?.output, '/workspace\n[]\n');

    // Ctrl+C stops a command the shell cannot hear; the terminal takes the next one.
    await type(page, 2, UNSTOPPABLE);
    await page.waitForSelector('#terminal-panel-2 .fwa-terminal-stop:visible', { timeout: WAIT_MS });
    await page.press('#terminal-panel-2 .fwa-terminal-input', 'Control+c');
    assert.equal((await ended(page, 2, 2))[1]?.end, 'stopped (Ctrl+C)');
    await type(page, 2, 'echo after');
    assert.equal((await ended(page, 2, 3))[2]?.output, 'after\n');

    // Up steps back through this terminal's commands only.
    const input = page.locator('#terminal-panel-2 .fwa-terminal-input');
    await input.press('ArrowUp');
    assert.equal(await input.inputValue(), 'echo after');
    await input.press('ArrowUp');
    assert.equal(await input.inputValue(), UNSTOPPABLE);
    await input.press('ArrowDown');
    await input.press('ArrowDown');
    assert.equal(await input.inputValue(), '', 'Down past the newest command is the empty line again');

    // Renamed, and the tab says so.
    await page.click('#terminal-panel-2 .fwa-terminal-tools button:has-text("Rename")');
    await page.fill('#terminal-name-2', 'docs');
    await page.press('#terminal-name-2', 'Enter');
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('#terminal-tab-2')?.textContent === 'docs', undefined, { timeout: WAIT_MS });

    // A reload shows both terminals with their histories.
    await openTerminalView(page, served.base);
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#terminal [role="tab"]').length === 3, undefined, { timeout: WAIT_MS });
    assert.deepEqual(await tabNames(page), ['Agent runs', 'Terminal 1', 'docs']);
    await page.click('#terminal-tab-1');
    assert.deepEqual(
      (await runsOf(page, 1)).map((run) => [run.source, run.end]),
      [
        ['/workspace $ mkdir -p a/b && cd a/b && export WHO=first', 'exit 0'],
        ['/workspace/a/b $ pwd; echo "$WHO"', 'exit 0'],
      ],
    );
    await page.click('#terminal-tab-2');
    assert.deepEqual(
      (await runsOf(page, 2)).map((run) => run.end),
      ['exit 0', 'stopped (Ctrl+C)', 'exit 0'],
    );

    // Closing a tab: it goes, the tab before it is chosen, and a reload does not bring it back.
    await page.click('#terminal-panel-2 .fwa-terminal-tools button:has-text("Close terminal")');
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#terminal [role="tab"]').length === 2, undefined, { timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#terminal-tab-1', 'aria-selected'), 'true');
    assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id), 'terminal-tab-1');
    await openTerminalView(page, served.base);
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#terminal [role="tab"]').length === 2, undefined, { timeout: WAIT_MS });
    assert.deepEqual(await tabNames(page), ['Agent runs', 'Terminal 1']);

    assert.deepEqual(httpCalls, [], 'the terminals go over the WebSocket, as every other call');
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await served.close();
  }
});

test('32.5, D58: with "userShell" off, "New terminal" says why and opens nothing', async () => {
  const config: { [key: string]: unknown } = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config['userShell'] = 'off';
  const served = await serve('web-terminals-off', scriptedProvider('anthropic', []).provider, undefined, JSON.stringify(config));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await openTerminalView(page, served.base);
    await page.waitForSelector('#terminal-new[aria-disabled="true"]', { timeout: WAIT_MS });
    await page.waitForFunction(() => /userShell/.test((globalThis as unknown as InPage).document.querySelector('#terminal-new-why')?.textContent ?? ''), undefined, { timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#terminal-new', 'aria-describedby'), 'terminal-new-why', 'the reason is the button\'s description');
    // The button stays in the tab order, so that its reason is read; pressing it says the reason again.
    await page.focus('#terminal-new');
    await page.keyboard.press('Enter');
    assert.match((await page.textContent('#terminal .fwa-terminal-problem')) ?? '', /Terminals are off: .*"userShell" to "off"/);
    assert.deepEqual(await tabNames(page), ['Agent runs']);
  } finally {
    await browser.close();
    await served.close();
  }
});
