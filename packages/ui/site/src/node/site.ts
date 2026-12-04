// Builds the project's static site (DESIGN 32.4) into a directory:
//
//   /                 the presentation page (`content/home.html`)
//   /docs/            the documents of the repository, rendered (`DOCUMENTS`)
//   /storybook/       the design system's Storybook, as `pnpm run storybook:build` wrote it
//   /demo/            the agent in the browser, as `pnpm run demo:build` wrote it: static
//                     files, with no backend
//   /assets/          the design system's tokens and component styles, the site's
//                     own styles and script, and the diagrams' renderer
//
// Every path in it is relative, so it works under any base path, as GitHub
// Pages serves a project's site under `/<repository>/`. Nothing is fetched from
// anywhere else.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { DOCUMENTS, relativeHref } from '../pure/documents.ts';
import type { SiteDocument } from '../pure/documents.ts';
import { escapeHtml, renderDocument } from './markdown.ts';
import type { RenderedDocument } from './markdown.ts';
import { renderPage } from './shell.ts';

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DESIGN = join(PACKAGE, '..', 'design');

/** A file in the output that says the directory is the site's, so a rebuild may replace it and nothing else. */
const MARKER = '.fwa-site';

export interface SiteOptions {
  /** The repository's root, where the documents are read from. */
  readonly repository: string;
  /** The directory to write. It must not exist, or be a site this function wrote before. */
  readonly out: string;
  /** The static Storybook to publish under `/storybook/`. */
  readonly storybook: string;
  /** The demo to publish under `/demo/`: the browser host as static files. */
  readonly demo: string;
}

export interface BuiltPage {
  readonly page: string;
  readonly source: string;
  readonly rendered: RenderedDocument;
}

export interface SiteReport {
  readonly pages: readonly BuiltPage[];
  readonly files: number;
}

function documentAside(current: SiteDocument, rendered: RenderedDocument): string {
  const documents = DOCUMENTS.map((document) => {
    const href = escapeHtml(relativeHref(current.page, document.page));
    const isCurrent = document.page === current.page;
    return `<li><a href="${href}"${isCurrent ? ' aria-current="page"' : ''}>${escapeHtml(document.title)}</a></li>`;
  }).join('\n');
  const sections = rendered.headings.filter((heading) => heading.depth === 2);
  const contents =
    sections.length === 0
      ? ''
      : `<details class="site-contents" open><summary>On this page</summary>
<nav aria-label="On this page"><ul>
${sections.map((heading) => `<li><a href="#${heading.id}">${escapeHtml(heading.text)}</a></li>`).join('\n')}
</ul></nav></details>`;
  // Both lists fold, so that on a phone the text is not below a screen of links (closed there by the site's script).
  return `<aside class="site-aside">
<details class="site-contents site-documents-box" open><summary id="site-documents-title">Documents</summary>
<nav aria-labelledby="site-documents-title"><ul class="site-documents">
${documents}
</ul></nav></details>
${contents}
</aside>`;
}

function prepare(out: string): void {
  if (existsSync(out)) {
    if (!existsSync(join(out, MARKER))) throw new Error(`${out} exists and is not a site this build wrote; remove it or choose another directory`);
    rmSync(out, { recursive: true });
  }
  mkdirSync(join(out, 'assets'), { recursive: true });
  mkdirSync(join(out, 'docs'), { recursive: true });
  writeFileSync(join(out, MARKER), 'Written by packages/ui/site. A rebuild replaces this directory.\n');
  // GitHub Pages serves the files as they are; this keeps it from running Jekyll should the site be published from a branch.
  writeFileSync(join(out, '.nojekyll'), '');
}

function countFiles(directory: string): number {
  return readdirSync(directory).reduce((total, name) => {
    const full = join(directory, name);
    return total + (statSync(full).isDirectory() ? countFiles(full) : 1);
  }, 0);
}

async function writeAssets(out: string): Promise<void> {
  const assets = join(out, 'assets');
  cpSync(join(DESIGN, 'styles', 'tokens.css'), join(assets, 'tokens.css'));
  cpSync(join(DESIGN, 'styles', 'components.css'), join(assets, 'components.css'));
  cpSync(join(PACKAGE, 'styles', 'site.css'), join(assets, 'site.css'));
  // A stand-in for the web client's screenshot, until the build takes one.
  cpSync(join(PACKAGE, 'content', 'screenshot.png'), join(assets, 'screenshot.png'));
  const mermaid = createRequire(import.meta.url).resolve('mermaid/dist/mermaid.min.js');
  cpSync(mermaid, join(assets, 'mermaid.min.js'));
  const bundled = await build({
    entryPoints: [join(PACKAGE, 'src', 'web', 'site.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2023',
    minify: true,
    write: false,
    logLevel: 'silent',
  });
  const script = bundled.outputFiles[0]?.text;
  if (script === undefined) throw new Error("esbuild wrote no bundle of the site's script");
  writeFileSync(join(assets, 'site.js'), script);
}

function writeHome(out: string): void {
  const main = readFileSync(join(PACKAGE, 'content', 'home.html'), 'utf8');
  const html = renderPage({
    page: 'index.html',
    title: 'a coding agent in a WebAssembly sandbox',
    description: 'A coding agent in a WebAssembly sandbox, with no network and no keys: every request leaves through a proxy that holds them.',
    section: 'home',
    main,
    aside: undefined,
    diagrams: main.includes('class="site-diagram"'),
  });
  writeFileSync(join(out, 'index.html'), html);
}

function writeDocuments(repository: string, out: string): BuiltPage[] {
  return DOCUMENTS.map((document) => {
    const rendered = renderDocument(document, readFileSync(join(repository, document.source), 'utf8'));
    const html = renderPage({
      page: document.page,
      title: rendered.title,
      description: document.summary,
      section: 'docs',
      main: `<article class="site-article">\n${rendered.html}</article>`,
      aside: documentAside(document, rendered),
      diagrams: rendered.diagrams > 0,
    });
    mkdirSync(dirname(join(out, document.page)), { recursive: true });
    writeFileSync(join(out, document.page), html);
    return { page: document.page, source: document.source, rendered };
  });
}

function copyStorybook(storybook: string, out: string): void {
  if (!existsSync(join(storybook, 'index.html'))) throw new Error(`${storybook} holds no Storybook build (no index.html); run pnpm run storybook:build first`);
  cpSync(storybook, join(out, 'storybook'), { recursive: true });
}

function copyDemo(demo: string, out: string): void {
  if (!existsSync(join(demo, '.fwa-demo')) || !existsSync(join(demo, 'index.html'))) throw new Error(`${demo} holds no demo build; run pnpm run demo:build first`);
  cpSync(demo, join(out, 'demo'), { recursive: true, filter: (source) => !source.endsWith('.fwa-demo') });
}

export async function buildSite(options: SiteOptions): Promise<SiteReport> {
  prepare(options.out);
  await writeAssets(options.out);
  writeHome(options.out);
  const pages = writeDocuments(options.repository, options.out);
  copyStorybook(options.storybook, options.out);
  copyDemo(options.demo, options.out);
  return { pages, files: countFiles(options.out) };
}
