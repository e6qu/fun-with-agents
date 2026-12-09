// The user's shells on `fwa-browser serve` (design 32.5, 7.1): Ctrl+C of a
// command the shell cannot hear ends the realm's Worker once the grace is
// over, as in the demo. Here the workspace is stored, not held in memory, so
// the page starts the realm again: the next command runs, on the same files,
// in a new Worker. A shell's directory and variables live in the realm and go
// with it; the run said "stopped".

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { engineName } from './engine.ts';
import { offline, startHost } from './support.ts';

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
  readonly command: string;
  readonly output: string;
  readonly end: string;
}

const host = await startHost({
  access: 'local-key',
  decisions: { kind: 'Off' },
  agent: 'scripted',
  provider: 'anthropic',
  configure: (config) => {
    config['userShell'] = 'on';
    // Short, so the kill comes while the test waits.
    config['processKillGraceMs'] = 1_000;
  },
  upstream: offline,
});
after(() => host.close());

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

async function run(page: Page, command: string): Promise<readonly Run[]> {
  const before = (await shownRuns(page)).length;
  const input = page.locator('#shell-panel .fwa-terminal-input');
  await input.fill(command);
  await input.press('Enter');
  return ended(page, before + 1);
}

test('32.5, 7.1 on fwa-browser serve: Ctrl+C of a command the shell cannot hear ends the realm, and the next command runs in a new realm on the same files', { timeout: 300_000 }, async () => {
  const page = await host.open();
  let realms = 0;
  page.on('worker', (worker) => {
    if (new URL(worker.url(), host.sandbox).pathname === '/realm.js') realms += 1;
  });
  await page.focus('#input');
  await page.keyboard.press('Control+`');
  await page.waitForFunction((tabs) => (globalThis as unknown as InPage).document.querySelectorAll(tabs).length === 1, SHELL_TABS, { timeout: WAIT_MS });
  await page.waitForSelector('#shell-panel .fwa-terminal-input:focus', { timeout: WAIT_MS });

  assert.deepEqual((await run(page, 'mkdir -p kept && echo before > kept/file.txt && cd kept')).map((one) => one.end), ['exit 0'], host.console.join('\n'));
  assert.equal((await run(page, 'pwd; cat file.txt'))[1]?.output, '/workspace/kept\nbefore');

  const input = page.locator('#shell-panel .fwa-terminal-input');
  await input.fill(UNSTOPPABLE);
  await input.press('Enter');
  await page.locator('#shell-panel .fwa-terminal-state', { hasText: 'Ctrl+C stops' }).waitFor({ timeout: WAIT_MS });
  const before = realms;
  await input.press('Control+c');
  assert.equal((await ended(page, 3))[2]?.end, 'stopped');

  // The workspace is stored: the realm is started again, and the file written before the kill is there.
  const next = await run(page, 'cat /workspace/kept/file.txt');
  assert.equal(next[3]?.end, 'exit 0', `${JSON.stringify(next)}\n${host.console.join('\n')}`);
  assert.equal(next[3]?.output, 'before');
  // In WebKit the realm can hear the stop before the kill is due (as in the demo); then it is not ended.
  if (engineName !== 'webkit') assert.equal(realms, before + 1, 'the realm was ended by terminating its Worker, and one new Worker took its place');
  await page.close();
});
