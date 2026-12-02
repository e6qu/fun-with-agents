// What the design system's sources may hold (DESIGN 32.1, D57): the server
// sends them to the browser as they are, with their types removed, so they
// import nothing but each other; the tools that build and check them
// (Storybook, Vite, axe, Playwright) stay in the stories and the tests; and no
// component writes a `style` attribute, which the pages' policy refuses. The
// theme's boot script is the one the web client's page carries.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { THEME_BOOT_SCRIPT, THEME_KEY } from '../src/pure/index.ts';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const REPOSITORY = join(PACKAGE, '../../..');

function sources(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory).sort()) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) out.push(...sources(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

const IMPORT = /\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g;

test('32.1, D57: the components import only one another: no package, and none of the tools that build or check them', () => {
  const found: string[] = [];
  const files = sources(join(PACKAGE, 'src'));
  assert.ok(files.length >= 10, `only ${files.length} sources were read`);
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const specifier = match[1] ?? match[2] ?? '';
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) found.push(`${relative(PACKAGE, file)} imports ${specifier}`);
      else if (!specifier.endsWith('.ts')) found.push(`${relative(PACKAGE, file)} imports ${specifier} without its extension`);
    }
  }
  assert.deepEqual(found, []);
});

test('32.1, UI1: no component writes a style attribute, which the pages\' policy refuses; styles are classes, or set through the style object', () => {
  const found: string[] = [];
  for (const file of sources(join(PACKAGE, 'src'))) {
    const text = readFileSync(file, 'utf8');
    if (/setAttribute\(\s*['"]style['"]/.test(text) || /\bstyle:\s*['"`]/.test(text) || /'style'\s*:/.test(text)) found.push(relative(PACKAGE, file));
  }
  assert.deepEqual(found, []);
});

test('32.1, UI1: the web client\'s page sets the theme kept before its first paint, with the boot script the design system defines, first in its head', () => {
  const html = readFileSync(join(REPOSITORY, 'packages/ui/ui-web/static/index.html'), 'utf8');
  const inline = `<script>${THEME_BOOT_SCRIPT}</script>`;
  assert.equal(html.split(inline).length - 1, 1, 'the page carries the boot script once');
  const head = html.slice(0, html.indexOf('</head>'));
  assert.ok(head.indexOf(inline) < head.indexOf('<link rel="stylesheet"'), 'before any stylesheet');
  assert.ok(head.indexOf(inline) < head.indexOf('<script type="module"'), 'before any module');
  assert.ok(THEME_BOOT_SCRIPT.includes(JSON.stringify(THEME_KEY)), 'the boot script reads the key the toggle writes');
  // It fails quietly where storage is refused: the system's theme is then shown.
  assert.match(THEME_BOOT_SCRIPT, /^try\{.*\}catch\(e\)\{\}$/);
});
