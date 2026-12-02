// The tokens meet their contrast in both themes (DESIGN 32.1, UI1): every
// declared pair is computed from the stylesheet itself, and a colour token
// that no pair covers fails unless it is listed as decorative.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DECORATIVE, MINIMUM, PAIRS, THEMES, contrast, parseHex, readPalettes } from '../src/pure/index.ts';
import type { Palette, Rgb } from '../src/pure/index.ts';

const css = readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');

test('UI1: every declared colour pair meets its contrast in the light and the dark theme', () => {
  const palettes = readPalettes(css);
  assert.ok(palettes.ok, palettes.ok ? '' : palettes.error);
  const failures: string[] = [];
  let computed = 0;
  for (const theme of THEMES) {
    const palette: Palette | undefined = palettes.value.get(theme);
    assert.ok(palette !== undefined);
    for (const pair of PAIRS) {
      const foreground: Rgb | undefined = palette.get(pair.foreground);
      const background: Rgb | undefined = palette.get(pair.background);
      assert.ok(foreground !== undefined, `${pair.foreground} is not declared`);
      assert.ok(background !== undefined, `${pair.background} is not declared`);
      const ratio = contrast(foreground, background);
      computed += 1;
      if (ratio < MINIMUM[pair.kind]) failures.push(`${theme}: ${pair.foreground} on ${pair.background} is ${ratio.toFixed(2)}:1, under ${MINIMUM[pair.kind]}:1 for ${pair.kind}`);
    }
  }
  assert.deepEqual(failures, []);
  assert.equal(computed, PAIRS.length * 2);
});

test('UI1: every colour token is in a checked pair or is listed as decorative with a reason', () => {
  const palettes = readPalettes(css);
  assert.ok(palettes.ok);
  const used = new Set(PAIRS.flatMap((pair) => [pair.foreground, pair.background]));
  const names = [...(palettes.value.get('light')?.keys() ?? [])];
  assert.ok(names.length > 30, `only ${names.length} colour tokens were read`);
  const unchecked = names.filter((name) => !used.has(name) && !DECORATIVE.has(name));
  assert.deepEqual(unchecked, []);
  for (const name of DECORATIVE.keys()) assert.ok(names.includes(name), `${name} is listed as decorative and is not declared`);
});

test('UI1: tokens are read strictly: another colour form, a missing reference or a token declared twice is an error', () => {
  assert.equal(parseHex('#ABCDEF').ok, false);
  assert.equal(parseHex('rgb(0 0 0)').ok, false);
  assert.deepEqual(parseHex('#ff8000'), { ok: true, value: { r: 255, g: 128, b: 0 } });
  const twice = readPalettes(':root { --color-a: #000000; --color-a: #ffffff; }');
  assert.equal(twice.ok, false);
  const missing = readPalettes(':root { --color-a: var(--color-b); }');
  assert.ok(!missing.ok && /--color-b, which is not declared/.test(missing.error));
  const loop = readPalettes(':root { --color-a: var(--color-b); --color-b: var(--color-a); }');
  assert.ok(!loop.ok && /refers to itself/.test(loop.error));
  const named = readPalettes(':root { --color-a: light-dark(white, black); }');
  assert.equal(named.ok, false);
  const fine = readPalettes(':root { --color-a: light-dark(#ffffff, #000000); --color-b: var(--color-a); --color-c: #808080; }');
  assert.ok(fine.ok);
  assert.deepEqual(fine.value.get('dark')?.get('--color-b'), { r: 0, g: 0, b: 0 });
  assert.equal(contrast({ r: 255, g: 255, b: 255 }, { r: 0, g: 0, b: 0 }), 21);
});

test('UI1: a theme is chosen only by the root\'s color-scheme, and reduced motion takes the motion tokens to zero', () => {
  assert.match(css, /:root\s*\{\s*color-scheme: light dark;/);
  assert.match(css, /:root\[data-theme="light"\] \{ color-scheme: light; \}/);
  assert.match(css, /:root\[data-theme="dark"\] \{ color-scheme: dark; \}/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*:root \{\s*--motion-fast: 0ms;\s*--motion-normal: 0ms;/);
});
