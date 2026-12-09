// The web client's files as the server sends them (design 21.4). The client is
// the repository's own TypeScript: its modules, and the pure packages they
// import, are sent with their types removed and nothing else changed, so the
// browser parses events with the codecs the server encoded them with.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Asset } from './server.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

/** Where each package the client imports by name is served from. */
const PACKAGES: readonly { readonly name: string; readonly directory: string; readonly mount: string; readonly entry: string }[] = [
  { name: '@fwa/core', directory: 'packages/agent/core/src', mount: '/ui/core', entry: 'index.ts' },
  { name: '@fwa/codec', directory: 'packages/agent/codec/src', mount: '/ui/codec', entry: 'index.ts' },
  { name: '@fwa/design', directory: 'packages/ui/design/src', mount: '/ui/design', entry: 'index.ts' },
];
const APP = { directory: 'packages/ui/ui-web/src', mount: '/ui/app' };
const STATIC = 'packages/ui/ui-web/static';
/** The design system's stylesheets (DESIGN 32.1): its tokens, and the styles of its components. */
const DESIGN_STYLES = { directory: 'packages/ui/design/styles', mount: '/ui/design', files: ['tokens.css', 'components.css'] };

/** An inline script: one with no attributes, or an import map. A script with a `src` is a file, under `'self'`. */
const INLINE_SCRIPT = /<script(?: type="importmap")?>([\s\S]*?)<\/script>/g;

/**
 * The CSP hash of each inline script of a page: the theme's boot script,
 * which must run before the first paint and so cannot wait for a file
 * (DESIGN 32.1), and the import map where there is one. A page's policy names
 * each by its hash, so that no other inline script runs.
 */
export function inlineScriptHashes(html: string): string[] {
  return [...html.matchAll(INLINE_SCRIPT)].map((match) => `'sha256-${createHash('sha256').update(match[1] ?? '').digest('base64')}'`);
}

const IMPORT = /\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]/g;

function walk(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory).sort()) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

function script(file: string, known: ReadonlySet<string>): Asset {
  const code = stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'strip' });
  for (const match of code.matchAll(IMPORT)) {
    const specifier = match[1] ?? match[2] ?? '';
    if (!specifier.startsWith('.') && !known.has(specifier)) {
      throw new Error(`${relative(repoRoot, file)} imports "${specifier}", which the web client is not served`);
    }
  }
  return { contentType: 'text/javascript; charset=utf-8', body: new TextEncoder().encode(code), headers: [] };
}

/** What the page is told of the server that sends it. */
export interface WebClientOptions {
  /**
   * The server keeps many sessions (design 32.6): the page is marked so, and at / it shows the home, the list of
   * them, rather than asking for a session that is not there.
   */
  readonly home?: boolean;
}

const HTML_TAG = '<html lang="en">';
const IMPORT_MAP_PLACEHOLDER = '<!--IMPORT_MAP-->';
/** The web client's entry module, as the page names it. */
export const WEB_CLIENT_ENTRY = '/ui/app/dom/main.ts';
/** The stylesheets the page links, by URL path, with where each is read from. */
export const WEB_CLIENT_STYLES: readonly { readonly path: string; readonly file: string }[] = [
  ...DESIGN_STYLES.files.map((file) => ({ path: `${DESIGN_STYLES.mount}/${file}`, file: join(repoRoot, DESIGN_STYLES.directory, file) })),
  { path: '/ui/style.css', file: join(repoRoot, STATIC, 'style.css') },
];

/**
 * The page's text as written, checked to have what a host fills in: where
 * the import map goes, the `<html>` tag a host marks, the entry module and
 * each stylesheet.
 */
export function webClientTemplate(): string {
  const read = readFileSync(join(repoRoot, STATIC, 'index.html'), 'utf8');
  for (const needed of [IMPORT_MAP_PLACEHOLDER, HTML_TAG, `src="${WEB_CLIENT_ENTRY}"`, ...WEB_CLIENT_STYLES.map((style) => `href="${style.path}"`)]) {
    if (!read.includes(needed)) throw new Error(`${STATIC}/index.html has no ${needed}`);
  }
  return read;
}

/** The page with its `<html>` tag marked with `attributes` (each `data-` name and value), and `head` where the import map goes. */
export function webClientPage(template: string, attributes: { readonly [name: string]: string }, head: string): string {
  const marks = Object.entries(attributes).map(([name, value]) => ` data-${name}="${value}"`);
  return template.replace(HTML_TAG, `<html lang="en"${marks.join('')}>`).replace(IMPORT_MAP_PLACEHOLDER, head);
}

/**
 * The page's content security policy: scripts and styles from its own origin
 * only, and the inline scripts it holds named by their hashes (the theme's
 * boot script, and the import map where there is one), so that no other
 * inline script runs. Images also from `blob:`: the thumbnails of images
 * attached in the composer, made from their bytes in the page.
 */
export function webClientPolicy(page: string): string {
  return `default-src 'none'; script-src 'self' ${inlineScriptHashes(page).join(' ')}; style-src 'self'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/** Every file of the web client, by URL path. Reading them is the whole build. */
export function webClientAssets(options: WebClientOptions = {}): ReadonlyMap<string, Asset> {
  const assets = new Map<string, Asset>();
  const known = new Set(PACKAGES.map((entry) => entry.name));
  for (const mounted of [...PACKAGES, APP]) {
    const directory = join(repoRoot, mounted.directory);
    for (const file of walk(directory)) {
      assets.set(`${mounted.mount}/${relative(directory, file).split('\\').join('/')}`, script(file, known));
    }
  }
  for (const style of WEB_CLIENT_STYLES) assets.set(style.path, { contentType: 'text/css; charset=utf-8', body: readFileSync(style.file), headers: [] });

  const importMap = JSON.stringify({ imports: Object.fromEntries(PACKAGES.map((entry) => [entry.name, `${entry.mount}/${entry.entry}`])) });
  const html = webClientPage(webClientTemplate(), options.home === true ? { home: 'true' } : {}, `<script type="importmap">${importMap}</script>`);
  const page: Asset = {
    contentType: 'text/html; charset=utf-8',
    body: new TextEncoder().encode(html),
    headers: [['content-security-policy', webClientPolicy(html)]],
  };
  assets.set('/', page);
  assets.set('/index.html', page);
  return assets;
}
