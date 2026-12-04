// The site (DESIGN 32.4, UI2, UI3) in Chromium: the presentation page and a
// document with diagrams have no WCAG 2.2 AA violation in either theme, wide or
// at 320 pixels; they can be crossed with the keyboard with the focus always
// shown; the theme button is at the top right and works; and every diagram is drawn with its text
// alternative, and drawn again in the colours of a theme the reader picks.
//
// The site is built into a temporary directory and served under a path of its
// own, as GitHub Pages serves it, through Playwright's routing; each page runs
// under its own content security policy.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { describe, violations } from '@fwa/design/a11y-testing';
import { buildSite } from '../src/node/site.ts';

const REPOSITORY = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const BASE = 'http://site.test/fun-with-agents/';
const TYPES: ReadonlyMap<string, string> = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css'],
  ['.js', 'text/javascript'],
  ['.png', 'image/png'],
]);

/** The pages checked: the presentation page, and the document with the most diagrams. */
const PAGES = ['index.html', 'docs/harness.html'] as const;

let work: string;
let site: string;
let browser: Browser;

before(async () => {
  work = mkdtempSync(join(tmpdir(), 'fwa-site-a11y-'));
  const storybook = join(work, 'storybook');
  mkdirSync(storybook);
  writeFileSync(join(storybook, 'index.html'), '<!doctype html><html lang="en"><title>Storybook</title><main><h1>Storybook</h1></main></html>');
  // The demo itself is checked by the browser host's accessibility test, which builds it.
  const demo = join(work, 'demo');
  mkdirSync(demo);
  writeFileSync(join(demo, '.fwa-demo'), '');
  writeFileSync(join(demo, 'index.html'), '<!doctype html><html lang="en"><title>Demo</title><main><h1>Demo</h1></main></html>');
  site = join(work, 'site');
  await buildSite({ repository: REPOSITORY, out: site, storybook, demo });
  browser = await chromium.launch();
});

after(async () => {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
});

interface Opened {
  readonly page: Page;
  readonly problems: string[];
}

async function open(path: string, colorScheme: 'light' | 'dark', width = 1280): Promise<Opened> {
  const page = await browser.newPage({ colorScheme, viewport: { width, height: 800 } });
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (entry) => {
    if (entry.type() === 'error' || entry.type() === 'warning') problems.push(entry.text());
  });
  await page.route('http://site.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (!pathname.startsWith('/fun-with-agents/')) return route.fulfill({ status: 404, body: 'outside the site' });
    let file = join(site, decodeURIComponent(pathname.slice('/fun-with-agents/'.length)));
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) {
      problems.push(`no file for ${pathname}`);
      return route.fulfill({ status: 404, body: 'not found' });
    }
    return route.fulfill({ status: 200, contentType: TYPES.get(extname(file)) ?? 'application/octet-stream', body: readFileSync(file) });
  });
  // Nothing is fetched from anywhere but the site.
  await page.route((url) => url.hostname !== 'site.test', (route) => {
    problems.push(`a request left the site: ${route.request().url()}`);
    return route.abort();
  });
  await page.goto(`${BASE}${path}`);
  await page.waitForSelector('#site-theme .fwa-theme-button');
  if ((await page.$('figure.site-diagram')) !== null) await page.waitForFunction(() => [...document.querySelectorAll('.site-diagram-drawing')].every((drawing) => drawing.getAttribute('data-diagram-status') === 'drawn'));
  return { page, problems };
}

async function focused(page: Page): Promise<{ readonly tag: string; readonly id: string; readonly text: string }> {
  return page.evaluate(() => {
    const active = document.activeElement;
    return { tag: active?.tagName.toLowerCase() ?? '', id: active?.id ?? '', text: (active?.textContent ?? '').trim().slice(0, 40) };
  });
}

/** Whether the element with the focus draws a visible ring, or, for a radio button, its label does. */
async function focusShown(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) return true;
    const ringed = (element: Element | null): boolean => {
      if (element === null) return false;
      const style = getComputedStyle(element);
      return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
    };
    return ringed(active) || (active.matches('input[type="radio"]') && ringed(active.nextElementSibling));
  });
}

for (const path of PAGES) {
  for (const scheme of ['light', 'dark'] as const) {
    for (const width of [1280, 320]) {
      test(`32.4, UI2: ${path} has no WCAG 2.2 AA violation in the ${scheme} theme at ${width} pixels, and nothing scrolls sideways`, async () => {
        const { page, problems } = await open(path, scheme, width);
        const found = await violations(page);
        assert.deepEqual(found, [], describe(found));
        // WCAG 1.4.10: at 320 pixels the page reflows; only code, tables and drawings scroll inside themselves.
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.equal(overflow, 0, 'the page does not scroll sideways');
        // The theme button is at the top right, at every width (32.1).
        const theme = await page.locator('#site-theme .fwa-theme-button').boundingBox();
        assert.ok(theme !== null && theme.y < 80 && width - (theme.x + theme.width) < 40, `the theme button is at the top right: ${JSON.stringify(theme)}`);
        assert.ok(theme !== null && theme.width >= 24 && theme.height >= 24, 'and is a target of 24 by 24 at the least');
        assert.deepEqual(problems, []);
        await page.close();
      });
    }
  }
}

test('32.4, UI2: the presentation page is crossed with the keyboard: the skip link, every stop shown, and round to the start', async () => {
  const { page, problems } = await open('index.html', 'light');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Skip to content');
  assert.equal(await focusShown(page), true, 'the skip link shows when it has the focus');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'main');

  const stops: string[] = [];
  for (let step = 0; step < 60; step += 1) {
    await page.keyboard.press('Tab');
    const now = await focused(page);
    assert.equal(await focusShown(page), true, `the focus is shown on ${JSON.stringify(now)}`);
    stops.push(now.id !== '' ? `#${now.id}` : `${now.tag}:${now.text}`);
  }
  for (const stop of ['a:Try the demo', 'a:Docs', 'a:Decision models', 'a:Agent workflows', 'a:Mix and match', 'a:Skip to content', 'a:Home']) {
    assert.ok(stops.includes(stop), `${stop} is reached, in ${stops.join(' | ')}`);
  }
  assert.ok(stops.some((stop) => stop.startsWith('pre:git clone')), 'the quick start, which may scroll sideways, is in the tab order');
  assert.ok(stops.some((stop) => stop.startsWith('button:Theme: ')), `the theme button is reached, named by its tooltip, in ${stops.join(' | ')}`);
  // And back the other way, out of the main content.
  await page.focus('a.fwa-button--primary');
  await page.keyboard.press('Shift+Tab');
  assert.notEqual((await focused(page)).text, 'Try the demo');
  // The page shows the product: one screenshot, loaded, with its text alternative.
  const shot = await page.$eval('.home-shot img', (image) => ({ loaded: (image as HTMLImageElement).naturalWidth > 0, alt: image.getAttribute('alt') ?? '' }));
  assert.deepEqual({ loaded: shot.loaded, named: shot.alt.length > 0 }, { loaded: true, named: true });
  assert.equal(await page.locator('main img').count(), 1);
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.4, UI2: a document is crossed with the keyboard, its contents lead to its sections, and wide parts scroll with the keys', async () => {
  const { page, problems } = await open('docs/harness.html', 'light');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'main', 'the skip link passes the navigation');
  for (let step = 0; step < 50; step += 1) {
    await page.keyboard.press('Tab');
    assert.equal(await focusShown(page), true, `the focus is shown on ${JSON.stringify(await focused(page))}`);
  }
  await page.click('nav[aria-label="On this page"] a[href="#mix-and-match"]');
  assert.ok(page.url().endsWith('#mix-and-match'));
  const tops = await page.evaluate(() => document.getElementById('mix-and-match')?.getBoundingClientRect().top ?? -1);
  assert.ok(tops >= 0 && tops < 200, 'the section is scrolled into view');
  // A wide table and a drawing are regions of their own in the tab order, so they can be scrolled without a mouse.
  assert.equal(await page.getAttribute('.fwa-table-scroll', 'tabindex'), '0');
  assert.ok((await page.getAttribute('.fwa-table-scroll', 'aria-label'))?.startsWith('Table'));
  assert.equal(await page.getAttribute('.site-diagram-drawing', 'tabindex'), '0');
  assert.equal(await page.getAttribute('nav[aria-labelledby="site-documents-title"] a[aria-current="page"]', 'href'), 'harness.html');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.4, UI3: every diagram is drawn with its title and description, and drawn again in the theme the reader picks', async () => {
  const { page, problems } = await open('docs/harness.html', 'light');
  const drawn = await page.$$eval('figure.site-diagram', (figures) =>
    figures.map((figure) => ({
      title: figure.querySelector('.site-diagram-drawing svg title')?.textContent ?? '',
      description: figure.querySelector('.site-diagram-drawing svg desc')?.textContent ?? '',
      labelled: figure.querySelector('.site-diagram-drawing svg')?.getAttribute('aria-labelledby') ?? '',
      source: figure.querySelector('.site-diagram-source code')?.textContent ?? '',
    })),
  );
  assert.equal(drawn.length, 3);
  for (const diagram of drawn) {
    assert.ok(diagram.title.length > 0 && diagram.source.includes(`accTitle: ${diagram.title}`), `the drawing is titled by its accTitle: ${diagram.title}`);
    assert.ok(diagram.description.length > 40, `the drawing has its accDescr: ${diagram.title}`);
    assert.notEqual(diagram.labelled, '', 'the drawing is labelled by its title');
  }
  const fill = (): Promise<string> => page.$eval('.site-diagram-drawing svg .node rect, .site-diagram-drawing svg rect.actor', (rect) => getComputedStyle(rect).fill);
  const light = await fill();
  const before = await page.$eval('.site-diagram-drawing svg', (svg) => svg.id);

  // The theme button moves from the system's choice to light, then to dark.
  await page.focus('#site-theme .fwa-theme-button');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
  assert.match(await page.locator('#site-theme .fwa-theme-button').getAttribute('data-theme-choice') ?? '', /^dark$/);
  await page.waitForFunction((id) => document.querySelector('.site-diagram-drawing svg')?.id !== id, before);
  await page.waitForFunction(() => [...document.querySelectorAll('.site-diagram-drawing')].every((drawing) => drawing.getAttribute('data-diagram-status') === 'drawn'));
  assert.notEqual(await fill(), light, 'the diagrams are drawn in the colours of the dark theme');
  const found = await violations(page);
  assert.deepEqual(found, [], describe(found));
  assert.deepEqual(problems, []);
  await page.close();
});
