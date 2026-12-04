// The site (DESIGN 32.4): it builds from the repository, every link between its
// pages and every anchor resolves, and every relative link in the repository's
// Markdown leads to a file that exists and a heading that is there, so the
// documents read the same on GitHub and on the site.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../src/node/site.ts';
import type { SiteReport } from '../src/node/site.ts';
import { outline } from '../src/node/markdown.ts';
import { DOCUMENTS, REPOSITORY_URL, classify, relativeHref, resolvePath } from '../src/pure/documents.ts';
import { Slugger, slug } from '../src/pure/slug.ts';

const REPOSITORY = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SKIPPED = new Set(['node_modules', 'build', '.git', '.claude']);

let work: string;
let out: string;
let report: SiteReport;

before(async () => {
  work = mkdtempSync(join(tmpdir(), 'fwa-site-'));
  const storybook = join(work, 'storybook');
  mkdirSync(storybook);
  writeFileSync(join(storybook, 'index.html'), '<!doctype html><title>Storybook</title>');
  // A stand-in for `pnpm run demo:build`, which the browser host's tests build and load.
  const demo = join(work, 'demo');
  mkdirSync(demo);
  writeFileSync(join(demo, '.fwa-demo'), '');
  writeFileSync(join(demo, 'index.html'), '<!doctype html><title>Demo</title>');
  out = join(work, 'site');
  report = await buildSite({ repository: REPOSITORY, out, storybook, demo });
});

after(() => {
  rmSync(work, { recursive: true, force: true });
});

function files(directory: string, keep: (name: string) => boolean): string[] {
  return readdirSync(directory).flatMap((name) => {
    if (SKIPPED.has(name)) return [];
    const full = join(directory, name);
    return statSync(full).isDirectory() ? files(full, keep) : keep(name) ? [full] : [];
  });
}

function ids(html: string): Set<string> {
  return new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1] ?? ''));
}

test('32.4: headings get the anchors GitHub gives them', () => {
  assert.equal(slug('27. Decision models (DM1 to DM9)'), '27-decision-models-dm1-to-dm9');
  assert.equal(slug('The `fwa` command, *briefly*'), 'the-fwa-command-briefly');
  const slugger = new Slugger();
  assert.deepEqual(['As built', 'As built', 'As built'].map((text) => slugger.next(text)), ['as-built', 'as-built-1', 'as-built-2']);
});

test('32.4: links written for GitHub become links between the pages of the site', () => {
  assert.equal(relativeHref('docs/index.html', 'docs/design.html'), 'design.html');
  assert.equal(relativeHref('index.html', 'docs/design.html'), 'docs/design.html');
  assert.equal(relativeHref('docs/design.html', 'index.html'), '../index.html');
  assert.equal(resolvePath('docs/USAGE.md', '../CONTRIBUTING.md'), 'CONTRIBUTING.md');
  assert.equal(resolvePath('README.md', '../outside'), undefined);
  assert.deepEqual(classify('README.md', 'docs/DESIGN.md#20-workflows').kind, 'Document');
  assert.deepEqual(classify('docs/HARNESS.md', 'https://example.com/').kind, 'External');
  assert.deepEqual(classify('README.md', 'LICENSE'), { kind: 'Repository', path: 'LICENSE', anchor: undefined });
});

test('32.4: the site has the presentation page, every document, its assets, Storybook and the demo', () => {
  for (const page of ['index.html', ...DOCUMENTS.map((document) => document.page), 'storybook/index.html', 'demo/index.html', 'assets/site.js', 'assets/site.css', 'assets/tokens.css', 'assets/components.css', 'assets/mermaid.min.js', '.nojekyll']) {
    assert.ok(existsSync(join(out, page)), `${page} is in the site`);
  }
  assert.equal(report.pages.length, DOCUMENTS.length);
  assert.ok(report.pages.some((page) => page.rendered.diagrams > 0), 'some documents have diagrams');
  assert.equal(existsSync(join(out, 'demo', '.fwa-demo')), false, "the demo build's marker is not published");
});

test('32.4: the demo is linked from the presentation page, as its one main action, and from the navigation of every document', () => {
  const home = readFileSync(join(out, 'index.html'), 'utf8');
  assert.match(home, /<a class="fwa-button fwa-button--primary fwa-button--large" href="demo\/index.html">Try the demo<\/a>/);
  assert.equal(home.match(/fwa-button--primary/g)?.length, 1, 'one main action');
  for (const document of DOCUMENTS) {
    const html = readFileSync(join(out, document.page), 'utf8');
    const nav = /<nav class="site-nav"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
    assert.ok(nav.includes(`href="${relativeHref(document.page, 'demo/index.html')}">Demo</a>`), `${document.page} links the demo`);
  }
});

test('32.4: every page links only to pages, files and anchors that exist, and loads nothing from elsewhere', () => {
  const pages = files(out, (name) => name.endsWith('.html')).filter((file) => !relative(out, file).startsWith('storybook'));
  const broken: string[] = [];
  for (const file of pages) {
    const html = readFileSync(file, 'utf8');
    const page = relative(out, file);
    for (const [, attribute, href] of html.matchAll(/\s(href|src|data-diagrams)="([^"]*)"/g)) {
      if (href === undefined || attribute === undefined) continue;
      if (/^https?:/.test(href)) {
        assert.notEqual(attribute, 'src', `${page} loads ${href} from elsewhere`);
        if (href.startsWith(`${REPOSITORY_URL}/tree/`)) {
          const path = decodeURIComponent(href.slice(`${REPOSITORY_URL}/tree/main/`.length).split('#')[0] ?? '');
          if (!existsSync(join(REPOSITORY, path))) broken.push(`${page}: ${href} names a file the repository does not have`);
        }
        continue;
      }
      const [target = '', anchor] = href.split('#');
      const targetPage = target === '' ? page : resolvePath(page, target);
      if (targetPage === undefined) {
        broken.push(`${page}: ${href} leaves the site`);
        continue;
      }
      const full = join(out, targetPage.endsWith('/') || targetPage === '' ? join(targetPage, 'index.html') : targetPage);
      const resolved = existsSync(full) && statSync(full).isDirectory() ? join(full, 'index.html') : full;
      if (!existsSync(resolved)) {
        broken.push(`${page}: ${href} leads to nothing`);
        continue;
      }
      if (anchor !== undefined && anchor !== '' && !ids(readFileSync(resolved, 'utf8')).has(decodeURIComponent(anchor))) broken.push(`${page}: ${href} names an anchor that is not there`);
    }
  }
  assert.deepEqual(broken, []);
});

test('32.4: every relative link in the Markdown of the repository leads to a file and a heading that exist', () => {
  const markdown = files(REPOSITORY, (name) => name.endsWith('.md')).map((file) => relative(REPOSITORY, file));
  assert.ok(markdown.length >= DOCUMENTS.length);
  const headings = new Map<string, Set<string>>();
  const anchorsOf = (source: string): Set<string> => {
    const known = headings.get(source);
    if (known !== undefined) return known;
    const document = { source, page: `${source}.html`, title: source, summary: '' };
    const found = new Set(outline(document, readFileSync(join(REPOSITORY, source), 'utf8')).headings.map((heading) => heading.id));
    headings.set(source, found);
    return found;
  };
  const broken: string[] = [];
  for (const source of markdown) {
    const document = { source, page: `${source}.html`, title: source, summary: '' };
    for (const href of outline(document, readFileSync(join(REPOSITORY, source), 'utf8')).links) {
      const link = classify(source, href);
      if (link.kind === 'External') {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) broken.push(`${source}: ${href} leaves the repository`);
        continue;
      }
      const path = link.kind === 'Anchor' ? source : link.kind === 'Document' ? link.document.source : link.path;
      const anchor = link.kind === 'Anchor' ? link.anchor : link.anchor;
      if (!existsSync(join(REPOSITORY, path))) {
        broken.push(`${source}: ${href} leads to nothing`);
        continue;
      }
      if (anchor !== undefined && path.endsWith('.md') && !anchorsOf(path).has(anchor)) broken.push(`${source}: ${href} names a heading that is not there`);
    }
  }
  assert.deepEqual(broken, []);
});

test('32.4: a rebuild replaces only a directory the build wrote, and needs Storybook and the demo built first', async () => {
  const other = join(work, 'not-a-site');
  mkdirSync(other);
  await assert.rejects(buildSite({ repository: REPOSITORY, out: other, storybook: join(work, 'storybook'), demo: join(work, 'demo') }), /is not a site this build wrote/);
  await assert.rejects(buildSite({ repository: REPOSITORY, out: join(work, 'no-storybook'), storybook: join(work, 'missing'), demo: join(work, 'demo') }), /holds no Storybook build/);
  await assert.rejects(buildSite({ repository: REPOSITORY, out: join(work, 'no-demo'), storybook: join(work, 'storybook'), demo: join(work, 'missing') }), /holds no demo build/);
});
