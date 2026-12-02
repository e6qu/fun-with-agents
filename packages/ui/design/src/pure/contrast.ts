// Contrast of colour pairs (WCAG 2.2, 1.4.3 and 1.4.11), and the colour
// tokens of the design system read from its stylesheet, in each theme. Pure:
// the stylesheet's text comes in, numbers and maps go out.

/** What a reading gives: the value, or why there is none. */
export type Read<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

const ok = <T>(value: T): Read<T> => ({ ok: true, value });
const err = <T>(error: string): Read<T> => ({ ok: false, error });

export type Theme = 'light' | 'dark';
export const THEMES: readonly Theme[] = ['light', 'dark'];

/** A colour as three channels of 0 to 255. */
export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const HEX = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/;

/** Reads `#rrggbb` (lower case). Anything else is an error: tokens are written in one form so that they can be checked. */
export function parseHex(text: string): Read<Rgb> {
  const match = HEX.exec(text);
  if (match === null) return err(`"${text}" is not a colour written #rrggbb in lower case`);
  return ok({ r: Number.parseInt(match[1] ?? '', 16), g: Number.parseInt(match[2] ?? '', 16), b: Number.parseInt(match[3] ?? '', 16) });
}

function linear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Relative luminance, as WCAG defines it. */
export function luminance(colour: Rgb): number {
  return 0.2126 * linear(colour.r) + 0.7152 * linear(colour.g) + 0.0722 * linear(colour.b);
}

/** The contrast ratio of two colours, from 1 to 21. */
export function contrast(a: Rgb, b: Rgb): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// --- the tokens, read from the stylesheet ----------------------------------------------------------------

/** Each colour token's value in one theme. */
export type Palette = ReadonlyMap<string, Rgb>;

const DECLARATION = /(--color-[a-z0-9-]+)\s*:\s*([^;]+);/g;
const LIGHT_DARK = /^light-dark\(\s*([^,\s]+)\s*,\s*([^)\s]+)\s*\)$/;
const REFERENCE = /^var\(\s*(--color-[a-z0-9-]+)\s*\)$/;

/**
 * Reads every `--color-*` declaration of the stylesheet into one palette per
 * theme. A value is `light-dark(#light, #dark)`, a plain `#hex` that is the
 * same in both, or `var(--color-other)`. Anything else, a token declared
 * twice, or a reference to a token that is not declared, is an error.
 */
export function readPalettes(css: string): Read<ReadonlyMap<Theme, Palette>> {
  const raw = new Map<string, string>();
  for (const match of css.matchAll(DECLARATION)) {
    const name = match[1] ?? '';
    if (raw.has(name)) return err(`${name} is declared twice`);
    raw.set(name, (match[2] ?? '').trim());
  }
  const light = new Map<string, Rgb>();
  const dark = new Map<string, Rgb>();
  const resolve = (name: string, seen: readonly string[]): Read<{ readonly light: Rgb; readonly dark: Rgb }> => {
    if (seen.includes(name)) return err(`${[...seen, name].join(' -> ')} refers to itself`);
    const value = raw.get(name);
    if (value === undefined) return err(`${seen.at(-1) ?? name} refers to ${name}, which is not declared`);
    const reference = REFERENCE.exec(value);
    if (reference !== null) return resolve(reference[1] ?? '', [...seen, name]);
    const pair = LIGHT_DARK.exec(value);
    const lightText = pair === null ? value : (pair[1] ?? '');
    const darkText = pair === null ? value : (pair[2] ?? '');
    const l = parseHex(lightText);
    if (!l.ok) return err(`${name}: ${l.error}`);
    const d = parseHex(darkText);
    if (!d.ok) return err(`${name}: ${d.error}`);
    return ok({ light: l.value, dark: d.value });
  };
  for (const name of raw.keys()) {
    const resolved = resolve(name, []);
    if (!resolved.ok) return err(resolved.error);
    light.set(name, resolved.value.light);
    dark.set(name, resolved.value.dark);
  }
  return ok(
    new Map<Theme, Palette>([
      ['light', light],
      ['dark', dark],
    ]),
  );
}
