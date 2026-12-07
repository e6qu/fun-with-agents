// The design system's components, as their stories draw them, checked in
// Chromium (DESIGN 32.1, 32.2, UI2, UI3): axe finds no WCAG 2.2 AA violation in
// any story in either theme; every component is reached and left with the
// keyboard, shows where the focus is, and answers the keys of its WAI-ARIA
// pattern.
//
// The stories are bundled with esbuild and drawn into a plain page, the way
// Storybook's preview draws them, so the test needs no Storybook build.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { describe, violations } from './support/axe.ts';

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..');

/** One story per component (DESIGN 32.1), by the name of its export. */
const EXPECTED = ['ActivityStrip', 'Badges', 'Breadcrumbs', 'Buttons', 'CentreTabs', 'ChatItems', 'Code', 'Colours', 'Combobox', 'DeliveryMenu', 'Dialog', 'Diff', 'EmptyState', 'Fields', 'Graph', 'Icons', 'Meters', 'MetricTable', 'Notice', 'SideBars', 'SkipLink', 'SplitPanes', 'StateDots', 'StatusBar', 'Table', 'Tabs', 'Terminal', 'TerminalPanel', 'ThemeButton', 'Toasts', 'Tokens', 'ToolLines', 'Toolbar', 'Tooltip', 'Tree', 'Waterfall'];

interface StoryModule {
  readonly default: { readonly title: string };
  readonly [name: string]: unknown;
}

declare global {
  // The bundle of the stories, as the page holds it.
  var fwaStories: readonly StoryModule[];
}

const STORY_URL = 'http://stories.test/';

let browser: Browser;
let storyHtml: string;

async function storyDocument(): Promise<string> {
  const files = readdirSync(join(PACKAGE, 'stories'))
    .filter((name) => name.endsWith('.stories.ts'))
    .sort();
  const entry = `${files.map((name, index) => `import * as s${index} from './stories/${name}';`).join('\n')}\nglobalThis.fwaStories = [${files.map((_, index) => `s${index}`).join(', ')}];\n`;
  const bundled = await build({ stdin: { contents: entry, resolveDir: PACKAGE, loader: 'ts', sourcefile: 'stories.ts' }, bundle: true, format: 'iife', platform: 'browser', target: 'es2023', write: false, logLevel: 'silent' });
  const script = bundled.outputFiles[0]?.text;
  if (script === undefined) throw new Error('esbuild wrote no bundle of the stories');
  const css = ['styles/tokens.css', 'styles/components.css', '.storybook/stories.css'].map((path) => readFileSync(join(PACKAGE, path), 'utf8')).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Story</title><style>${css}</style></head><body><div id="root"></div><script>${script}</script></body></html>`;
}

before(async () => {
  storyHtml = await storyDocument();
  browser = await chromium.launch();
});

after(async () => {
  await browser.close();
});

async function storyPage(colorScheme: 'light' | 'dark' = 'light'): Promise<Page> {
  const page = await browser.newPage({ colorScheme });
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (entry) => {
    if (entry.type() === 'error') problems.push(entry.text());
  });
  // A real origin, so that the page may keep the theme in its storage.
  await page.route(STORY_URL, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: storyHtml }));
  await page.goto(STORY_URL);
  page.on('close', () => assert.deepEqual(problems, [], 'the stories write no error'));
  return page;
}

async function stories(page: Page): Promise<readonly { readonly title: string; readonly name: string }[]> {
  return page.evaluate(() =>
    globalThis.fwaStories.flatMap((module) =>
      Object.keys(module)
        .filter((name) => name !== 'default')
        .map((name) => ({ title: module.default.title, name })),
    ),
  );
}

async function show(page: Page, name: string): Promise<void> {
  await page.evaluate((wanted) => {
    const module = globalThis.fwaStories.find((candidate) => wanted in candidate);
    const story = module?.[wanted];
    if (typeof story !== 'object' || story === null || !('render' in story) || typeof story.render !== 'function') throw new Error(`no story ${wanted}`);
    const drawn: unknown = story.render();
    if (!(drawn instanceof Node)) throw new Error(`the story ${wanted} drew no element`);
    const root = document.getElementById('root');
    if (root === null) throw new Error('the page has no root');
    root.replaceChildren(drawn);
    document.documentElement.removeAttribute('data-theme');
  }, name);
}

/** What has the focus: its role or tag, its key and its text. */
async function focused(page: Page): Promise<{ readonly role: string; readonly key: string; readonly text: string }> {
  return page.evaluate(() => {
    const active = document.activeElement;
    if (active === null) return { role: 'none', key: '', text: '' };
    return { role: active.getAttribute('role') ?? active.tagName.toLowerCase(), key: active.getAttribute('data-key') ?? '', text: (active.getAttribute('aria-label') ?? active.textContent ?? '').trim() };
  });
}

/** Waits until the story's status line says `text`. */
async function statusIs(page: Page, text: string): Promise<void> {
  await page.waitForFunction((wanted) => document.querySelector('#root [role="status"]')?.textContent === wanted, text, { timeout: 5000 });
}

/** Whether the focused element shows the focus with a ring of its own or of the part that draws it. */
async function focusShown(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) return true;
    const ringed = (element: Element | null): boolean => {
      if (element === null) return false;
      const style = getComputedStyle(element);
      return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
    };
    if (ringed(active)) return true;
    if (ringed(active.querySelector(':scope > .fwa-tree-row'))) return true;
    if (active.matches('input[type="radio"]') && ringed(active.nextElementSibling)) return true;
    const ring = active.querySelector(':scope > .fwa-graph-focus');
    return ring !== null && getComputedStyle(ring).stroke !== 'none';
  });
}

test('32.1, 32.2, UI2: every component has a story, and axe finds no WCAG 2.2 AA violation in any of them, light or dark', async () => {
  const found: string[] = [];
  for (const scheme of ['light', 'dark'] as const) {
    const page = await storyPage(scheme);
    const all = await stories(page);
    assert.deepEqual(all.map((story) => story.name).sort(), EXPECTED, 'one story per component');
    for (const story of all) {
      await show(page, story.name);
      const theme = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
      assert.equal(theme, scheme === 'dark', `the page is drawn in the ${scheme} scheme`);
      const seen = await violations(page);
      if (seen.length > 0) found.push(`${scheme} ${story.title}/${story.name}:\n${describe(seen)}`);
    }
    await page.close();
  }
  assert.deepEqual(found, [], found.join('\n\n'));
});

test('UI3, 32.2: in every story the Tab key reaches each control, shows the focus on it, and leaves the story again, both ways', async () => {
  const page = await storyPage();
  for (const story of await stories(page)) {
    await show(page, story.name);
    for (const key of ['Tab', 'Shift+Tab']) {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      let left = false;
      for (let step = 0; step < 60 && !left; step += 1) {
        await page.keyboard.press(key);
        const now = await focused(page);
        if (now.role === 'body') left = true;
        else assert.ok(await focusShown(page), `${story.name}: the focus on ${now.role} "${now.text}" is shown`);
      }
      assert.ok(left, `${story.name}: ${key} leaves the story, so the keyboard is not trapped`);
    }
  }
  await page.close();
});

test('UI3: the skip link is the first stop and moves the focus to the main content', async () => {
  const page = await storyPage();
  await show(page, 'SkipLink');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Skip to content');
  const box = await page.locator('.fwa-skip-link').boundingBox();
  assert.ok(box !== null && box.y >= 0, 'the link is on the screen while it has the focus');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'story-main');
  await page.close();
});

test('UI3: tabs follow the arrows, Home and End, and show their panel', async () => {
  const page = await storyPage();
  await show(page, 'Tabs');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Conversation');
  const shown = (): Promise<readonly string[]> => page.$$eval('[role="tabpanel"]:not([hidden])', (panels) => panels.map((panel) => panel.textContent ?? ''));
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).text, 'Graph');
  assert.deepEqual(await shown(), ['The graph panel. Left and Right move between the tabs.']);
  await page.keyboard.press('End');
  assert.equal((await focused(page)).text, 'Files');
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).text, 'Conversation', 'the arrows wrap');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).text, 'Conversation');
  assert.equal(await page.locator('[role="tab"][aria-selected="true"]').textContent(), 'Conversation');
  assert.equal(await page.locator('[role="tab"][tabindex="0"]').count(), 1, 'one tab is in the tab order');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).role, 'tabpanel', 'Tab moves from the tabs to the panel');
  await page.close();
});

test('UI3: the tree moves with the arrows, opens and closes folders, and chooses a file with Enter', async () => {
  const page = await storyPage();
  await show(page, 'Tree');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).key, '/workspace/src/main.ts', 'the chosen file is the tree’s stop');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).key, '/workspace');
  await page.keyboard.press('ArrowDown');
  assert.equal((await focused(page)).key, '/workspace/src');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.getAttribute('[data-key="/workspace/src"]', 'aria-expanded'), 'false', 'Left closes an open folder');
  assert.equal((await focused(page)).key, '/workspace/src');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).key, '/workspace', 'Left on a closed folder moves to its parent');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getAttribute('[data-key="/workspace/src"]', 'aria-expanded'), 'true', 'Right opens a closed folder');
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).key, '/workspace/src/main.ts', 'Right on an open folder moves to its first child');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await page.getAttribute('[data-key="/workspace/src/words.txt"]', 'aria-selected'), 'true');
  assert.equal((await focused(page)).key, '/workspace/src/words.txt', 'the focus stays on the item after the tree is drawn again');
  await page.keyboard.press('m');
  assert.equal((await focused(page)).key, '/memory', 'typing a letter moves to the next item it starts');
  assert.equal(await page.locator('[role="treeitem"][tabindex="0"]').count(), 1);
  await page.close();
});

test('UI3, UI1: the graph is reached with Tab, moved through with the arrows, Home and End, and opens a node with Enter', async () => {
  const page = await storyPage();
  await show(page, 'Graph');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'main lead · Running');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).text, 'flow/1 workflow · Running', 'End moves to the last node in reading order');
  await page.keyboard.press('ArrowUp');
  const moved = (await focused(page)).text;
  assert.notEqual(moved, 'flow/1 workflow · Running');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).text, 'main lead · Running');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  const opened = (await focused(page)).key;
  await statusIs(page, `Opened ${opened}.`);
  assert.equal(await page.locator('.fwa-graph-node[tabindex="0"]').count(), 1, 'one node is in the tab order');
  // The links, which a drawing alone cannot give to the keyboard, are a list of buttons.
  await page.click('.fwa-graph-links summary');
  await page.click('.fwa-graph-links button >> text=main/2 reviewed main/1');
  await statusIs(page, 'Opened the link e3.');
  await page.close();
});

test('UI3: Escape closes the dialog and the focus returns to the button that opened it; a choice is returned', async () => {
  const page = await storyPage();
  await show(page, 'Dialog');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('dialog[open]').count(), 1);
  assert.ok(await page.evaluate(() => document.querySelector('dialog[open]')?.contains(document.activeElement) === true), 'the focus is in the dialog');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal((await focused(page)).text, 'Rewind…', 'the focus is back on the opener');
  await statusIs(page, 'Closed without a choice.');
  await page.keyboard.press('Enter');
  await page.click('dialog[open] button >> text=Rewind');
  await statusIs(page, 'Chose: rewind.');
  assert.equal((await focused(page)).text, 'Rewind…');
  await page.close();
});

test('UI3: a toolbar is one tab stop whose buttons follow the arrows, Home and End', async () => {
  const page = await storyPage();
  await show(page, 'Toolbar');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Refresh');
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).text, 'Copy link');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).text, 'Stop');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).text, 'Refresh');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).text, 'Stop');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).role, 'body', 'Tab leaves the toolbar after one stop');
  await page.close();
});

test('UI3: the split pane separator moves with the arrows, Home and End and says where it is', async () => {
  const page = await storyPage();
  await show(page, 'SplitPanes');
  await page.focus('[role="separator"]');
  const now = (): Promise<string | null> => page.getAttribute('[role="separator"]', 'aria-valuenow');
  assert.equal(await now(), '35');
  await page.keyboard.press('ArrowRight');
  assert.equal(await now(), '40');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await now(), '30');
  await page.keyboard.press('End');
  assert.equal(await now(), '90');
  await page.keyboard.press('Home');
  assert.equal(await now(), '10');
  await page.close();
});

test('UI2: a toast is read out, a failure stays until it is closed, and its close button works from the keyboard', async () => {
  const page = await storyPage();
  await show(page, 'Toasts');
  await page.click('text=Say it failed');
  await page.waitForFunction(() => document.querySelector('.fwa-toaster [role="alert"]')?.textContent === 'The message was not sent: the connection was lost.');
  assert.equal(await page.locator('.fwa-toast').count(), 1);
  await page.focus('.fwa-toast button');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('.fwa-toast').count(), 0);
  await page.close();
});

test('UI2, 2.2.1: a toast stays while the pointer is on it, though the focus has left it, and goes its time after the pointer leaves', async () => {
  const page = await storyPage();
  await page.clock.install();
  await show(page, 'Toasts');
  await page.click('text=Say it was sent');
  await page.hover('.fwa-toast');
  await page.focus('.fwa-toast button');
  await page.focus('text=Say it was sent');
  await page.clock.runFor(7000);
  assert.equal(await page.locator('.fwa-toast').count(), 1, 'the pointer on it holds it');
  await page.mouse.move(600, 500);
  await page.clock.runFor(7000);
  assert.equal(await page.locator('.fwa-toast').count(), 0, 'it goes once neither the pointer nor the focus is on it');
  await page.close();
});

test('32.1, UI3: a notice says its tone in words, opens its details and runs its action from the keyboard', async () => {
  const page = await storyPage();
  await show(page, 'Notice');
  assert.deepEqual(await page.$$eval('.fwa-notice', (notices) => notices.map((made) => [...made.classList].find((name) => name.startsWith('fwa-notice--')))), ['fwa-notice--info', 'fwa-notice--warning', 'fwa-notice--error']);
  assert.equal(await page.locator('.fwa-notice svg[aria-hidden="true"]').count(), 3, 'the icons are hidden; the words carry the tone');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Details');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('.fwa-notice-more[open]').count(), 1, 'Enter opens the details');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Retry');
  await page.keyboard.press('Enter');
  await statusIs(page, 'Retried');
  await page.close();
});

test('32.1, UI3: an empty state says what would be there and offers one action, reached with Tab', async () => {
  const page = await storyPage();
  await show(page, 'EmptyState');
  assert.equal(await page.locator('.fwa-empty').first().locator('.fwa-empty-title').textContent(), 'No messages yet.');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Show me what you can do');
  await page.keyboard.press('Space');
  await statusIs(page, 'Sent: Show me what you can do.');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).role, 'body', 'the empty state without an action has no stop');
  await page.close();
});

test('UI1, 32.1: the theme button cycles system, light, dark and system with Enter and Space, and its name, tooltip and icon follow', async () => {
  const page = await storyPage('light');
  await show(page, 'ThemeButton');
  const themed = page.locator('.fwa-theme-button');
  const background = (): Promise<string> => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const said = (text: string): Promise<unknown> => page.waitForFunction((wanted) => [...document.querySelectorAll('[aria-live="polite"]')].some((region) => region.textContent === wanted), text, { timeout: 5000 });
  const state = (): Promise<{ readonly name: string; readonly tip: string; readonly icon: string | null; readonly theme: string | null }> =>
    page.evaluate(() => {
      const made = document.querySelector('.fwa-theme-button');
      if (made === null) throw new Error('no theme button');
      const tip = document.getElementById(made.getAttribute('aria-labelledby') ?? '');
      return {
        name: tip?.textContent ?? '',
        tip: tip?.getAttribute('role') ?? '',
        icon: made.querySelector('svg')?.getAttribute('data-icon') ?? null,
        theme: document.documentElement.getAttribute('data-theme'),
      };
    });
  const light = await background();
  assert.deepEqual(await state(), { name: 'Theme: System', tip: 'tooltip', icon: 'apple', theme: null });
  assert.equal(await themed.getAttribute('aria-label'), null, 'the tooltip names the button, so the name and the tooltip cannot differ');
  await themed.focus();
  await page.keyboard.press('Enter');
  await said('Theme: Light');
  assert.deepEqual(await state(), { name: 'Theme: Light', tip: 'tooltip', icon: 'sun', theme: 'light' });
  await page.keyboard.press('Space');
  await said('Theme: Dark');
  assert.deepEqual(await state(), { name: 'Theme: Dark', tip: 'tooltip', icon: 'moon', theme: 'dark' });
  assert.notEqual(await background(), light);
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark');
  assert.equal(await page.evaluate(() => localStorage.getItem('fwa.theme')), 'dark', 'the choice is kept under the same key as before');
  await page.keyboard.press('Enter');
  await said('Theme: System');
  assert.equal((await state()).icon, 'apple');
  assert.equal(await background(), light, 'System follows the system again');
  assert.equal(await page.evaluate(() => localStorage.getItem('fwa.theme')), null);
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('fwa-theme-button')), true, 'the focus stays on the button');
  await page.keyboard.press('Enter');
  await page.reload();
  assert.equal(await page.evaluate(() => localStorage.getItem('fwa.theme')), 'light', 'a reload keeps the choice');
  await page.close();
});

test('UI3, 32.1: a tooltip shows on keyboard focus and on hover, stays while the pointer is over it, and Escape hides it without moving the focus', async () => {
  const page = await storyPage();
  await show(page, 'Tooltip');
  const tip = page.locator('.fwa-tooltip', { hasText: 'Read the files again' });
  const open = (): Promise<boolean> => tip.evaluate((element) => element.matches(':popover-open'));
  assert.equal(await open(), false);
  await page.keyboard.press('Tab');
  assert.equal(await open(), true, 'the focus shows the tooltip');
  const [control, shown] = await Promise.all([page.locator('.fwa-button--icon').first().boundingBox(), tip.boundingBox()]);
  assert.ok(control !== null && shown !== null);
  assert.ok(shown.y >= control.y + control.height || shown.y + shown.height <= control.y, 'the tooltip is beside the button, never over it');
  await page.keyboard.press('Escape');
  assert.equal(await open(), false, 'Escape hides it');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-labelledby') === document.querySelector('.fwa-tooltip')?.id), true, 'and the focus stays on the button');
  await page.keyboard.press('Tab');
  assert.equal(await open(), false, 'the next stop does not bring it back');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.hover('.fwa-button--icon >> nth=0');
  assert.equal(await open(), false, 'a pointer passing over shows nothing yet');
  await page.waitForFunction(() => document.querySelector('.fwa-tooltip:popover-open') !== null, undefined, { timeout: 2000 });
  assert.equal(await open(), true, 'a hover that rests shows it');
  await page.hover('.fwa-tooltip:popover-open');
  await page.waitForTimeout(600);
  assert.equal(await open(), true, 'it stays while the pointer is over it');
  await page.mouse.move(600, 500);
  await page.waitForFunction(() => document.querySelector('.fwa-tooltip:popover-open') === null, undefined, { timeout: 5000 });
  await page.close();
});

test('32.1: a tooltip shown when its control is taken out of the page leaves no listener on the document or the window', async () => {
  const page = await storyPage();
  const cdp = await page.context().newCDPSession(page);
  const listeners = async (target: 'document' | 'window'): Promise<readonly string[]> => {
    const found = await cdp.send('Runtime.evaluate', { expression: target });
    const objectId = found.result.objectId;
    assert.ok(objectId !== undefined);
    const { listeners: all } = await cdp.send('DOMDebugger.getEventListeners', { objectId });
    return all.map((listener) => listener.type).filter((type) => type === 'keydown' || type === 'scroll' || type === 'resize');
  };
  await show(page, 'Tooltip');
  const before = { document: await listeners('document'), window: await listeners('window') };
  await page.hover('.fwa-button--icon >> nth=0');
  await page.waitForFunction(() => document.querySelector('.fwa-tooltip:popover-open') !== null, undefined, { timeout: 2000 });
  assert.ok((await listeners('document')).length > before.document.length, 'a tooltip shown listens for Escape');
  // A view drawn again replaces the control while the pointer rests on it and its tooltip shows.
  await page.evaluate(() => document.getElementById('root')?.replaceChildren());
  await page.keyboard.press('Shift');
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  assert.deepEqual({ document: await listeners('document'), window: await listeners('window') }, before);
  await cdp.detach();
  await page.close();
});

test('UI3, 2.5.7: the split pane folds and unfolds with Enter or a click on its separator, not only by dragging', async () => {
  const page = await storyPage();
  await show(page, 'SplitPanes');
  const now = (): Promise<string | null> => page.getAttribute('[role="separator"]', 'aria-valuenow');
  await page.focus('[role="separator"]');
  await page.keyboard.press('Enter');
  assert.equal(await now(), '10');
  await page.keyboard.press('Enter');
  assert.equal(await now(), '35');
  await page.click('[role="separator"]');
  assert.equal(await now(), '10');
  await page.click('[role="separator"]');
  assert.equal(await now(), '35');
  await page.close();
});

test('32.2: the checker is live: it finds an unnamed button and grey text on grey in a story page', async () => {
  const page = await storyPage();
  await page.evaluate(() => {
    const root = document.getElementById('root');
    if (root === null) throw new Error('the page has no root');
    const faint = document.createElement('p');
    faint.textContent = 'Hard to read.';
    faint.style.color = '#999999';
    faint.style.background = '#aaaaaa';
    root.replaceChildren(document.createElement('button'), faint);
  });
  const rules = (await violations(page)).map((violation) => violation.rule).sort();
  assert.deepEqual(rules, ['button-name', 'color-contrast']);
  await page.close();
});

test('32.3 UI6: the breadcrumb is a landmark of links, the last marked as the page, each opened by Enter without a reload', async () => {
  const page = await storyPage();
  await show(page, 'Breadcrumbs');
  assert.equal(await page.locator('nav[aria-label="Breadcrumb"] ol > li').count(), 3);
  assert.equal(await page.getAttribute('nav[aria-label="Breadcrumb"] li:last-child a', 'aria-current'), 'page');
  assert.equal(await page.locator('nav[aria-label="Breadcrumb"] [aria-current]').count(), 1, 'only the page shown is current');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'main');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'main.w1');
  assert.ok(await focusShown(page));
  await page.keyboard.press('Enter');
  await statusIs(page, 'Opened main.w1.');
  assert.equal(await page.evaluate(() => location.hash), '', 'the page handled the link itself');
  await page.close();
});

test('32.3 UI6, 2.4.3: a crumb keeps the focus when the trail is drawn again, so Enter still opens it', async () => {
  const page = await storyPage();
  await show(page, 'Breadcrumbs');
  await page.focus('nav[aria-label="Breadcrumb"] [data-key="crumb:main.w1"]');
  // Clicked from the script, so the focus does not move to the button.
  await page.evaluate(() => (document.getElementById('crumbs-deeper') as HTMLButtonElement).click());
  assert.equal(await page.locator('nav[aria-label="Breadcrumb"] ol > li').count(), 4, 'the trail was drawn again');
  assert.equal((await focused(page)).key, 'crumb:main.w1');
  await page.evaluate(() => (document.getElementById('crumbs-deeper') as HTMLButtonElement).click());
  assert.equal((await focused(page)).key, 'crumb:main.w1', 'a trail that has not changed is left as it is');
  await page.keyboard.press('Enter');
  await statusIs(page, 'Opened main.w1.');
  await page.close();
});

test('32.3 UI6: the combobox keeps the focus in its field, moves through matches with the arrows, chooses with Enter and closes with Escape', async () => {
  const page = await storyPage();
  await show(page, 'Combobox');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).role, 'combobox');
  const expanded = (): Promise<string | null> => page.getAttribute('[role="combobox"]', 'aria-expanded');
  const active = (): Promise<string> => page.evaluate(() => {
    const id = document.querySelector('[role="combobox"]')?.getAttribute('aria-activedescendant') ?? '';
    return id === '' ? '' : (document.getElementById(id)?.querySelector('.fwa-combobox-label')?.textContent ?? '');
  });
  assert.equal(await expanded(), 'false');
  await page.keyboard.type('node');
  assert.equal(await expanded(), 'true', 'typing opens the matches');
  assert.equal(await active(), '', 'no match is chosen for the reader');
  assert.equal(await page.locator('[role="option"]').count(), 2);
  await page.keyboard.press('ArrowDown');
  assert.equal(await active(), 'plan in main.w1');
  assert.equal((await focused(page)).role, 'combobox', 'the focus stays in the field');
  await page.keyboard.press('ArrowDown');
  assert.equal(await active(), 'build in main.w1');
  await page.keyboard.press('ArrowDown');
  assert.equal(await active(), 'plan in main.w1', 'the arrows wrap');
  await page.keyboard.press('ArrowUp');
  assert.equal(await active(), 'build in main.w1');
  await page.keyboard.press('Escape');
  assert.equal(await expanded(), 'false', 'Escape closes the list');
  assert.equal(await page.inputValue('[role="combobox"]'), 'node');
  await page.keyboard.press('Escape');
  assert.equal(await page.inputValue('[role="combobox"]'), '', 'a second Escape empties the field');
  await page.keyboard.press('Alt+ArrowDown');
  assert.equal(await expanded(), 'true', 'Alt+Down opens the list');
  assert.equal(await active(), '');
  await page.keyboard.press('Alt+ArrowUp');
  assert.equal(await expanded(), 'false', 'Alt+Up closes it');
  await page.keyboard.type('notes');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await statusIs(page, 'Opened file:/workspace/notes.txt.');
  assert.equal(await expanded(), 'false');
  await page.keyboard.type('main');
  await page.click('[role="option"] .fwa-combobox-label:text-is("main.w1")');
  await statusIs(page, 'Opened workflow:main.w1.');
  assert.equal((await focused(page)).role, 'combobox', 'a click keeps the focus in the field');
  await page.close();
});

test('32.5, UI3: the terminal panel holds Runs and Shells as two tablists; a shell runs a line with Enter, steps through the history with Up and Down, queues a line typed while one runs, and Ctrl+C stops a command; its output is not live', async () => {
  const page = await storyPage();
  await show(page, 'TerminalPanel');
  assert.equal(await page.locator('section[aria-label="Terminal"] [role="tablist"]').count(), 2, 'Runs and Shells are two tablists in one bar');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).role, 'tab', 'the Runs group is one tab stop');
  assert.match((await focused(page)).text, /npm test/);
  await page.keyboard.press('Tab');
  assert.match((await focused(page)).text, /sh 1/, 'Tab goes from the Runs group to the Shells group');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#story-run-panel').isVisible(), true, 'choosing a run shows it');
  assert.equal(await page.getAttribute('#story-shell-tab', 'aria-selected'), 'false', 'and deselects the shell in the other group');
  assert.match((await page.textContent('.fwa-run-which')) ?? '', /^Run 1 of 2 · exit 1$/, 'the header says which run is marked');
  assert.equal(await page.locator('.fwa-run--marked').count(), 1);
  assert.equal(await page.locator('[role="log"][aria-label="Output: npm test"]').getAttribute('aria-live'), null, 'the runs stay a polite log');
  await page.click('#story-shell-tab');
  assert.equal(await page.locator('[role="log"][aria-label="Output: sh 1"]').getAttribute('aria-live'), 'off', 'the shell\'s output is summed up by the page, not read out line by line');
  await page.focus('.fwa-terminal-input');
  const line = (): Promise<string> => page.inputValue('.fwa-terminal-input');
  await page.keyboard.press('ArrowUp');
  assert.equal(await line(), 'cd src');
  await page.keyboard.press('ArrowUp');
  assert.equal(await line(), 'pwd');
  await page.keyboard.press('ArrowDown');
  assert.equal(await line(), 'cd src');
  await page.keyboard.press('Enter');
  await statusIs(page, 'Ran: cd src');
  assert.ok(await page.locator('.fwa-terminal-stop').isVisible(), 'a running command shows Stop');
  assert.equal((await focused(page)).text, 'Command: sh 1', 'the focus stays in the prompt');
  await page.keyboard.type('ls');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('.fwa-shell-line--queued', { hasText: 'queued: ls' }).count(), 1, 'a line typed while one runs is queued, not refused');
  await page.keyboard.press('Control+c');
  await statusIs(page, 'Stopped.');
  assert.ok(!(await page.locator('.fwa-terminal-stop').isVisible()));
  await page.keyboard.type('echo kept');
  await page.keyboard.press('Control+c');
  assert.equal(await line(), '', 'Ctrl+C with nothing running drops the line, as a shell does');
  await page.close();
});

test('32.2: the centre tabs close with Delete, keep the chat pinned, and move with the arrows', async () => {
  const page = await storyPage();
  await show(page, 'CentreTabs');
  await page.keyboard.press('Tab');
  assert.match((await focused(page)).text, /^main/);
  await page.keyboard.press('Delete');
  assert.equal(await page.locator('[role="tab"]').count(), 3, 'the pinned chat does not close');
  await page.keyboard.press('ArrowRight');
  assert.match((await focused(page)).text, /retry\.ts/);
  assert.equal(await page.getAttribute('[role="tab"][aria-selected="true"]', 'data-key'), 'diff', 'the arrows choose (automatic activation)');
  assert.equal(await page.locator('[role="tab"] .fwa-tab-close[aria-hidden="true"]').count(), 2, 'the × is not read; Delete closes');
  await page.keyboard.press('Delete');
  await statusIs(page, 'Closed diff');
  assert.equal(await page.locator('[role="tab"]').count(), 2);
  assert.match((await focused(page)).text, /^main/, 'the focus goes back to the chat tab');
  await page.close();
});

test('32.2: the delivery menu opens with Enter or Down, moves with the arrows, checks one item, and Escape gives the focus back', async () => {
  const page = await storyPage();
  await show(page, 'DeliveryMenu');
  await page.keyboard.press('Tab');
  assert.equal(await page.getAttribute('.fwa-menu-button', 'aria-haspopup'), 'menu');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.getAttribute('.fwa-menu-button', 'aria-expanded'), 'true');
  assert.equal((await focused(page)).role, 'menuitemradio');
  assert.equal((await focused(page)).text, 'After this step', 'it opens on the item checked');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await statusIs(page, 'Delivery: now');
  assert.equal(await page.getAttribute('[role="menuitemradio"][data-id="now"]', 'aria-checked'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('fwa-menu-button')), true, 'the focus is back on the button');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  assert.equal(await page.getAttribute('.fwa-menu-button', 'aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('fwa-menu-button')), true);
  await page.close();
});

test('32.2: the usage popover opens from its status-bar item, takes the focus, and Escape closes it and gives the focus back', async () => {
  const page = await storyPage();
  await show(page, 'StatusBar');
  const usage = page.locator('.fwa-statusbar-button', { hasText: '182k tokens' });
  await usage.focus();
  await page.keyboard.press('Enter');
  assert.equal(await usage.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.fwa-popover').isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('fwa-popover')), true, 'the focus moves into it');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.fwa-popover').isVisible(), false);
  assert.equal(await usage.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.includes('182k tokens')), true, 'the focus is back on the item');
  await page.close();
});

test('32.2: a row\'s hover card shows at once on focus, describes the row, holds no control, and Escape hides it', async () => {
  const page = await storyPage();
  await show(page, 'SideBars');
  await page.keyboard.press('Tab');
  const card = page.locator('.fwa-hovercard');
  assert.equal(await card.isVisible(), true, 'focus shows the card at once');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-describedby') === document.querySelector('.fwa-hovercard')?.id), true, 'it describes the focused item');
  assert.equal(await card.locator('button, a, input, [tabindex]').count(), 0, 'it holds no control');
  assert.match((await card.textContent()) ?? '', /main.*Role/);
  await page.keyboard.press('ArrowDown');
  assert.match((await card.textContent()) ?? '', /test-fixer/, 'it follows the focus');
  await page.keyboard.press('Escape');
  assert.equal(await card.isVisible(), false);
  assert.equal((await focused(page)).role, 'treeitem', 'the focus stays');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Stop test-fixer', 'the stop on the active row is its next tab stop');
  await page.close();
});

test('32.2: a hover card whose row is taken out of the page while it shows is hidden, and leaves no listener on the document or the window', async () => {
  const page = await storyPage();
  const cdp = await page.context().newCDPSession(page);
  const listeners = async (target: 'document' | 'window'): Promise<readonly string[]> => {
    const found = await cdp.send('Runtime.evaluate', { expression: target });
    const objectId = found.result.objectId;
    assert.ok(objectId !== undefined);
    const { listeners: all } = await cdp.send('DOMDebugger.getEventListeners', { objectId });
    return all.map((listener) => listener.type).filter((type) => type === 'keydown' || type === 'scroll' || type === 'resize');
  };
  await show(page, 'SideBars');
  const before = { document: await listeners('document'), window: await listeners('window') };
  const card = page.locator('.fwa-hovercard');
  await page.hover('.fwa-tree-row >> nth=0');
  await page.waitForFunction(() => document.querySelector<HTMLElement>('.fwa-hovercard')?.hidden === false, undefined, { timeout: 2000 });
  assert.ok((await listeners('document')).length > before.document.length, 'a card shown listens for Escape');
  // The tree is drawn again: the row the pointer rests on goes, and neither pointerleave nor blur comes.
  await page.evaluate(() => document.querySelector('.fwa-tree')?.replaceChildren());
  await page.keyboard.press('Shift');
  assert.equal(await card.isVisible(), false, 'the next key hides it');
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  assert.deepEqual({ document: await listeners('document'), window: await listeners('window') }, before);
  await cdp.detach();
  await page.close();
});
