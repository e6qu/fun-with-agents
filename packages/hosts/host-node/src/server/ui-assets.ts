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

const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/g;

/**
 * The CSP hash of each inline script of a page that has no attributes: the
 * theme's boot script, which must run before the first paint and so cannot
 * wait for a file (DESIGN 32.1). A page's policy names each by its hash, so
 * that no other inline script runs.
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
  assets.set('/ui/style.css', { contentType: 'text/css; charset=utf-8', body: readFileSync(join(repoRoot, STATIC, 'style.css')), headers: [] });
  for (const file of DESIGN_STYLES.files) {
    assets.set(`${DESIGN_STYLES.mount}/${file}`, { contentType: 'text/css; charset=utf-8', body: readFileSync(join(repoRoot, DESIGN_STYLES.directory, file)), headers: [] });
  }

  const importMap = JSON.stringify({ imports: Object.fromEntries(PACKAGES.map((entry) => [entry.name, `${entry.mount}/${entry.entry}`])) });
  const placeholder = '<!--IMPORT_MAP-->';
  const read = readFileSync(join(repoRoot, STATIC, 'index.html'), 'utf8');
  if (!read.includes(placeholder)) throw new Error(`${STATIC}/index.html has no ${placeholder}`);
  if (!read.includes(HTML_TAG)) throw new Error(`${STATIC}/index.html has no ${HTML_TAG}`);
  const template = options.home === true ? read.replace(HTML_TAG, '<html lang="en" data-home="true">') : read;
  const page: Asset = {
    contentType: 'text/html; charset=utf-8',
    body: new TextEncoder().encode(template.replace(placeholder, `<script type="importmap">${importMap}</script>`)),
    headers: [
      [
        'content-security-policy',
        // Scripts and styles from this server only; the inline scripts (the theme's boot script and the import map) are named by their hashes.
        // Images also from `blob:`: the thumbnails of images attached in the composer, made from their bytes in the page.
        `default-src 'none'; script-src 'self' ${inlineScriptHashes(template).join(' ')} 'sha256-${createHash('sha256').update(importMap).digest('base64')}'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      ],
    ],
  };
  assets.set('/', page);
  assets.set('/index.html', page);
  return assets;
}
