// The reader's shells in the bottom panel of the web client as `fwa serve`
// sends it (design 32.5, D58, D59), driven in Chromium (or the engine FWA_BROWSER names) against a real server:
// Ctrl+` opens the panel on a shell and gives the focus back when it closes;
// two shells keep their own directories and variables; Up steps back through
// a shell's commands; Ctrl+C stops a command the shell cannot hear; a shell is
// renamed and closed; a reload shows each shell's history again; a shell runs
// while the agent works, and nothing typed in it reaches the model; a shell
// opened while the conversation moves is the one shown. With
// "userShell" off, the panel says why.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engine } from './engine.ts';
import type { Page } from 'playwright';
import type { ModelProvider } from '@fwa/ports';
import { DEFAULT_EXAMPLE, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';

const WAIT_MS = 30_000;
const SHELL_TABS = '#panel [role="tablist"][aria-label="Shells"] [role="tab"]';

/** A command the shell cannot hear a kill in: a regular expression that backtracks for far longer than any limit. */
const UNSTOPPABLE = "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' | grep -E '^(a+)+b$'";

interface InPage {
  readonly document: {
    readonly activeElement: { readonly id: string; readonly className: string; getAttribute(name: string): string | null } | null;
    querySelectorAll(selector: string): ArrayLike<{ readonly textContent: string | null; readonly className: string }>;
    querySelector(selector: string): { readonly textContent: string | null; getAttribute(name: string): string | null } | null;
  };
}

interface Run {
  readonly command: string;
  readonly output: string;
  readonly end: string;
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
      const commands = document.querySelectorAll('#shell-panel .fwa-shell-line--command').length;
      const ends = [...(document.querySelectorAll('#shell-panel .fwa-shell-line--end') as unknown as ArrayLike<{ readonly textContent: string | null }> & Iterable<{ readonly textContent: string | null }>)];
      return commands === wanted && ends.length === wanted && ends[ends.length - 1]?.textContent !== 'running';
    },
    count,
    { timeout: WAIT_MS },
  );
  return shownRuns(page);
}

async function type(page: Page, command: string): Promise<void> {
  const input = page.locator('#shell-panel .fwa-terminal-input');
  await input.fill(command);
  await input.press('Enter');
}

async function tabNames(page: Page): Promise<readonly string[]> {
  return page.$$eval(SHELL_TABS, (tabs) => tabs.map((tab) => tab.querySelector('.fwa-stab-label')?.textContent ?? tab.textContent ?? ''));
}

async function activeId(page: Page): Promise<string> {
  return page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.id ?? '');
}

async function promptFocused(page: Page): Promise<void> {
  await page.waitForSelector('#shell-panel .fwa-terminal-input:focus', { timeout: WAIT_MS });
}

async function openApp(page: Page, base: string): Promise<void> {
  await page.goto(`${base}/#token=${TOKEN}`);
  await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
}

test('32.5, D58, D59: Ctrl+` opens the panel on a shell and gives the focus back; two shells keep their own directories and variables, Ctrl+C stops a long command, a shell is renamed and closed, and a reload keeps both histories', async () => {
  const served = await serve('web-terminals', scriptedProvider('anthropic', []).provider);
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const problems: string[] = [];
    const httpCalls: string[] = [];
    page.on('console', (entry) => {
      if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/v3/')) httpCalls.push(request.url());
    });
    await openApp(page, served.base);

    // Ctrl+` from the composer: the panel opens on a new shell, with the focus at its prompt.
    await page.focus('#input');
    await page.keyboard.press('Control+`');
    await promptFocused(page);
    assert.equal(await page.getAttribute('#app', 'data-panel'), 'open');
    assert.equal(await page.getAttribute('#toggle-panel', 'aria-pressed'), 'true');
    assert.deepEqual(await tabNames(page), ['sh 1']);
    assert.equal(await page.getAttribute('#shell-tab-1', 'aria-selected'), 'true');
    assert.equal(await page.textContent('#shell-panel .fwa-terminal-prompt'), 'main /workspace $');

    // Ctrl+` from inside the panel closes it, and the focus goes back to the composer.
    await page.keyboard.press('Control+`');
    await page.waitForSelector('#panel', { state: 'hidden', timeout: WAIT_MS });
    assert.equal(await activeId(page), 'input');
    assert.equal(await page.getAttribute('#toggle-panel', 'aria-pressed'), 'false');
    // Again: the same shell, not a new one.
    await page.keyboard.press('Control+`');
    await promptFocused(page);
    assert.deepEqual(await tabNames(page), ['sh 1']);
    // With the panel open and the focus elsewhere, Ctrl+` brings the focus to the panel and keeps it open.
    await page.focus('#input');
    await page.keyboard.press('Control+`');
    await promptFocused(page);
    assert.equal(await page.getAttribute('#app', 'data-panel'), 'open');

    // The first shell: a directory and a variable of its own.
    await type(page, 'mkdir -p a/b && cd a/b && export WHO=first');
    assert.deepEqual((await ended(page, 1)).map((run) => run.end), ['exit 0']);
    await type(page, 'pwd; echo "$WHO"');
    assert.equal((await ended(page, 2))[1]?.output, '/workspace/a/b\nfirst');
    assert.equal(await page.textContent('#shell-panel .fwa-terminal-prompt'), 'main /workspace/a/b $');

    // The second, by Ctrl+Shift+`: from the working tree's root, without the first one's variable.
    await page.keyboard.press('Control+Shift+`');
    await page.waitForFunction((tabs) => (globalThis as unknown as InPage).document.querySelectorAll(tabs).length === 2, SHELL_TABS, { timeout: WAIT_MS });
    await promptFocused(page);
    assert.equal(await page.getAttribute('#shell-tab-2', 'aria-selected'), 'true');
    await type(page, 'pwd; echo "[$WHO]"');
    assert.equal((await ended(page, 1))[0]?.output, '/workspace\n[]');

    // Ctrl+C stops a command the shell cannot hear; the shell takes the next one.
    await type(page, UNSTOPPABLE);
    await page.locator('#shell-panel .fwa-terminal-state', { hasText: 'Running · Ctrl+C stops' }).waitFor({ timeout: WAIT_MS });
    await page.press('#shell-panel .fwa-terminal-input', 'Control+c');
    assert.equal((await ended(page, 2))[1]?.end, 'stopped');
    await type(page, 'echo after');
    assert.equal((await ended(page, 3))[2]?.output, 'after');
    // How it ended is said once, politely, without its output.
    await page.waitForFunction(() => [...((globalThis as unknown as InPage).document.querySelectorAll('[aria-live="polite"]') as unknown as Iterable<{ readonly textContent: string | null }>)].some((region) => region.textContent === 'sh 2: echo after, exit 0'), undefined, { timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#shell-panel .fwa-shell-log', 'aria-live'), 'off');

    // Up steps back through this shell's commands only.
    const input = page.locator('#shell-panel .fwa-terminal-input');
    await input.press('ArrowUp');
    assert.equal(await input.inputValue(), 'echo after');
    await input.press('ArrowUp');
    assert.equal(await input.inputValue(), UNSTOPPABLE);
    await input.press('ArrowDown');
    await input.press('ArrowDown');
    assert.equal(await input.inputValue(), '', 'Down past the newest command is the empty line again');

    // Renamed by a double-click on its tab, and the tab says so.
    await page.dblclick('#shell-tab-2');
    const rename = page.locator('dialog[open]', { hasText: 'Rename shell' });
    await rename.waitFor({ timeout: WAIT_MS });
    await rename.getByLabel('Name').fill('docs');
    await rename.getByLabel('Name').press('Enter');
    await page.waitForFunction(() => /^docs/.test((globalThis as unknown as InPage).document.querySelector('#shell-tab-2')?.textContent ?? ''), undefined, { timeout: WAIT_MS });

    // A reload shows both shells with their histories; Ctrl+` opens on the newest.
    await openApp(page, served.base);
    await page.focus('#input');
    await page.keyboard.press('Control+`');
    await page.waitForFunction((tabs) => (globalThis as unknown as InPage).document.querySelectorAll(tabs).length === 2, SHELL_TABS, { timeout: WAIT_MS });
    assert.deepEqual(await tabNames(page), ['sh 1', 'docs']);
    await promptFocused(page);
    assert.equal(await page.getAttribute('#shell-tab-2', 'aria-selected'), 'true');
    assert.deepEqual((await shownRuns(page)).map((run) => run.end), ['exit 0', 'stopped', 'exit 0']);
    await page.click('#shell-tab-1');
    assert.deepEqual(
      (await shownRuns(page)).map((run) => [run.command, run.end]),
      [
        ['main /workspace $ mkdir -p a/b && cd a/b && export WHO=first', 'exit 0'],
        ['main /workspace/a/b $ pwd; echo "$WHO"', 'exit 0'],
      ],
    );

    // Closing a shell: it goes, the other is chosen with the focus on its tab, and a reload does not bring it back.
    await page.click('#shell-tab-2');
    await page.click('#shell-tab-2 .fwa-tab-close');
    await page.waitForFunction((tabs) => (globalThis as unknown as InPage).document.querySelectorAll(tabs).length === 1, SHELL_TABS, { timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#shell-tab-1', 'aria-selected'), 'true');
    assert.equal(await activeId(page), 'shell-tab-1');

    // The panel's own close button closes it, and the focus goes back to the composer it came from.
    await page.click('#panel-close');
    await page.waitForSelector('#panel', { state: 'hidden', timeout: WAIT_MS });
    assert.equal(await activeId(page), 'input');

    await openApp(page, served.base);
    await page.keyboard.press('Control+`');
    await page.waitForSelector(SHELL_TABS, { timeout: WAIT_MS });
    assert.deepEqual(await tabNames(page), ['sh 1']);

    assert.deepEqual(httpCalls, [], 'the shells go over the WebSocket, as every other call');
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await served.close();
  }
});

test('D59: a shell runs while the agent works; Escape in the panel does not stop the agent; and nothing typed in the shell reaches the model', async () => {
  const scripted = scriptedProvider('anthropic', [reply(say('Done thinking.'))]);
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider: ModelProvider = {
    name: scripted.provider.name,
    call: async (request, context) => {
      await gate;
      return scripted.provider.call(request, context);
    },
  };
  const served = await serve('web-terminals-busy', provider);
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    await openApp(page, served.base);

    await page.fill('#input', 'Think about it.');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#app[data-running="true"]', { timeout: WAIT_MS });

    await page.keyboard.press('Control+`');
    await promptFocused(page);
    await type(page, 'echo SHELL-ONLY-7731 > note.txt && cat note.txt');
    assert.equal((await ended(page, 1))[0]?.output, 'SHELL-ONLY-7731');
    assert.equal(await page.getAttribute('#app', 'data-running'), 'true', 'the agent still works');

    // Escape in the panel goes back where the reader was; it never stops the agent.
    await page.focus('#shell-panel .fwa-terminal-input');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    assert.equal(await page.getAttribute('#app', 'data-running'), 'true', 'Escape in the panel did not stop the agent');

    release();
    await page.locator('#items .msg-agent', { hasText: 'Done thinking.' }).waitFor({ timeout: WAIT_MS });
    await page.waitForSelector('#app[data-running="false"]', { timeout: WAIT_MS });
    assert.equal(scripted.requests.length, 1);
    assert.doesNotMatch(JSON.stringify(scripted.requests), /SHELL-ONLY-7731/, 'the shell is the reader\'s, not the agent\'s');
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await served.close();
  }
});

test('32.5: a shell opened while the conversation moves is the one shown, with the focus at its prompt', { timeout: 120_000 }, async () => {
  const served = await serve('web-terminals-moving', scriptedProvider('anthropic', [reply(say('Moved on.'))]).provider);
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));

    // The shells are read again only once the conversation has moved: the shell is open, and the page has not yet read it.
    let opened = false;
    let readHeld = (): void => {};
    const held = new Promise<void>((resolve) => {
      readHeld = resolve;
    });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.routeWebSocket(/\/v3\/channel$/, (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((text) => {
        const call = JSON.parse(String(text)) as { readonly kind: string; readonly request?: { readonly kind: string } };
        if (call.kind === 'Terminal' && call.request?.kind === 'Open') opened = true;
        else if (opened && call.kind === 'Terminal' && call.request?.kind === 'Log') {
          readHeld();
          void gate.then(() => server.send(text));
          return;
        }
        server.send(text);
      });
      server.onMessage((text) => socket.send(text));
    });
    await openApp(page, served.base);

    await page.fill('#input', 'Move on.');
    await page.keyboard.press('Control+`');
    await held;
    // The focus is still in the composer: Enter sends, and the agent's answer is drawn while the read is held.
    await page.keyboard.press('Enter');
    await page.locator('#items .msg-agent', { hasText: 'Moved on.' }).waitFor({ timeout: WAIT_MS });
    release();

    await promptFocused(page);
    assert.deepEqual(await tabNames(page), ['sh 1']);
    assert.equal(await page.getAttribute('#shell-tab-1', 'aria-selected'), 'true');
    assert.equal(await page.isVisible('#shell-panel'), true);
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await served.close();
  }
});

test('32.5, D58: with "userShell" off, the panel says why and opens no shell', async () => {
  const config: { [key: string]: unknown } = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config['userShell'] = 'off';
  const served = await serve('web-terminals-off', scriptedProvider('anthropic', []).provider, undefined, JSON.stringify(config));
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await openApp(page, served.base);
    await page.focus('#input');
    await page.keyboard.press('Control+`');
    await page.locator('#panel .panel-problem', { hasText: /^Shells off: .*userShell/ }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#panel .panel-problem', 'role'), 'status');
    assert.deepEqual(await tabNames(page), []);
    assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { closest(selector: string): unknown } | null } }).document.activeElement?.closest('#panel') !== null), true, 'the focus is in the panel, where the reason is');
  } finally {
    await browser.close();
    await served.close();
  }
});
