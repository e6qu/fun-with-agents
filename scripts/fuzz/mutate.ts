// Mutators: small changes to a valid input, which reach the corners of a parser
// that random bytes do not. Text, bytes and parsed JSON each have their own.

import type { Random } from './random.ts';

const INTERESTING_BYTES = [0x00, 0x01, 0x7f, 0x80, 0xff, 0xfe, 0x0a, 0x0d, 0x20, 0x22, 0x5c, 0x30, 0x41];
const INTERESTING_NUMBERS = [
  0, -0, 1, -1, 0.5, 2 ** 31 - 1, 2 ** 31, 2 ** 32, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, -(2 ** 53), 1e21, 1e308, -1e308,
  5e-324, 65516, 65520, 1 << 22, 255, 256, 4096,
];
const INTERESTING_TEXT = [
  '', ' ', '\n', '\r\n', '\t', '\u0000', ' ', '﻿', '\ud800', '\udfff', '😀', 'é', '"', '\\', '/', '..', '.', '//',
  '/workspace', '/workspace/../x', '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'null', 'true',
  'a'.repeat(300), 'x'.repeat(5000), '%00', '%2e%2e', '${HOME}', '$(', '`', "'", '*', '?', '[', '{', '}',
];

export function interestingNumber(random: Random): number {
  return random.pick(INTERESTING_NUMBERS);
}

export function interestingText(random: Random): string {
  return random.pick(INTERESTING_TEXT);
}

/** A random character: mostly ASCII, sometimes control, wide or unpaired. */
export function randomChar(random: Random): string {
  return random.weighted<() => string>([
    [10, () => String.fromCharCode(random.between(0x20, 0x7e))],
    [2, () => String.fromCharCode(random.below(0x20))],
    [1, () => String.fromCharCode(random.between(0x80, 0x7ff))],
    [1, () => String.fromCharCode(random.between(0xd800, 0xdfff))],
    [1, () => String.fromCodePoint(random.between(0x10000, 0x10ffff))],
  ])();
}

export function randomText(random: Random, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += randomChar(random);
  return out;
}

/** One to a few changes to `text`; `tokens` are pieces worth inserting whole. */
export function mutateText(random: Random, text: string, tokens: readonly string[] = []): string {
  let out = text;
  const rounds = random.weighted([[6, 1], [3, 2], [1, random.between(3, 12)]]);
  for (let round = 0; round < rounds; round++) {
    const at = random.below(out.length + 1);
    const span = Math.min(out.length - at, random.size(4, 200));
    out = random.weighted<() => string>([
      [3, () => out.slice(0, at) + out.slice(at + span)],
      [3, () => out.slice(0, at) + randomText(random, random.size(2, 30)) + out.slice(at)],
      [3, () => out.slice(0, at) + randomChar(random) + out.slice(at + 1)],
      [3, () => out.slice(0, at) + (tokens.length > 0 && random.chance(0.7) ? random.pick(tokens) : interestingText(random)) + out.slice(at)],
      [2, () => out.slice(0, at) + out.slice(at, at + span).repeat(random.size(2, 64)) + out.slice(at)],
      [1, () => {
        const from = random.below(out.length + 1);
        return out.slice(0, at) + out.slice(from, from + random.size(8, 100)) + out.slice(at);
      }],
      [1, () => out.slice(0, at)],
    ])();
  }
  return out;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** One to a few changes to `bytes`. */
export function mutateBytes(random: Random, bytes: Uint8Array): Uint8Array {
  let out = bytes;
  const rounds = random.weighted([[6, 1], [3, 2], [1, random.between(3, 16)]]);
  for (let round = 0; round < rounds; round++) {
    const at = random.below(out.length + 1);
    const span = Math.min(out.length - at, random.size(4, 256));
    const before = out.subarray(0, at);
    out = random.weighted<() => Uint8Array>([
      [4, () => {
        const copy = out.slice();
        if (at < copy.length) copy[at] = (copy[at] ?? 0) ^ (1 << random.below(8));
        return copy;
      }],
      [3, () => {
        const copy = out.slice();
        if (at < copy.length) copy[at] = random.pick(INTERESTING_BYTES);
        return copy;
      }],
      [2, () => {
        const copy = out.slice();
        if (at < copy.length) copy[at] = random.below(256);
        return copy;
      }],
      [2, () => concatBytes([before, out.subarray(at + span)])],
      [2, () => concatBytes([before, random.bytes(random.size(2, 64)), out.subarray(at)])],
      [1, () => concatBytes([before, out.subarray(at, at + span), out.subarray(at)])],
      [1, () => {
        const from = random.below(out.length + 1);
        return concatBytes([before, out.subarray(from, from + random.size(8, 200)), out.subarray(at)]);
      }],
      [1, () => out.subarray(0, at).slice()],
    ])();
  }
  return out;
}

// --- JSON trees ---------------------------------------------------------------

export function randomJson(random: Random, depth: number): unknown {
  const leaf = depth <= 0 || random.chance(0.4);
  if (leaf) {
    return random.weighted<() => unknown>([
      [1, () => null],
      [1, () => random.chance(0.5)],
      [2, () => (random.chance(0.5) ? interestingNumber(random) : random.between(-1000, 1000))],
      [3, () => (random.chance(0.5) ? interestingText(random) : randomText(random, random.size(6, 40)))],
    ])();
  }
  if (random.chance(0.5)) return Array.from({ length: random.size(3, 20) }, () => randomJson(random, depth - 1));
  const out: { [key: string]: unknown } = {};
  for (let i = random.size(3, 12); i > 0; i--) {
    Object.defineProperty(out, random.chance(0.8) ? randomText(random, random.size(5, 12)) : interestingText(random), {
      value: randomJson(random, depth - 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Wraps `value` in `levels` lists or structures, to find unbounded recursion. */
export function nest(random: Random, value: unknown, levels: number, key: string): unknown {
  let out = value;
  const asList = random.chance(0.5);
  for (let i = 0; i < levels; i++) out = asList ? [out] : { [key]: out };
  return out;
}

function children(value: unknown): { readonly keys: readonly string[]; readonly get: (key: string) => unknown } | undefined {
  if (Array.isArray(value)) return { keys: value.map((_, i) => String(i)), get: (key) => value[Number(key)] };
  if (typeof value === 'object' && value !== null) {
    const record = value as { readonly [key: string]: unknown };
    return { keys: Object.keys(record), get: (key) => record[key] };
  }
  return undefined;
}

/** A copy of `root` with the node at `path` replaced by `make(node)`. */
function replaceAt(root: unknown, path: readonly string[], make: (node: unknown) => unknown): unknown {
  if (path.length === 0) return make(root);
  const [head, ...rest] = path;
  if (head === undefined) return make(root);
  if (Array.isArray(root)) {
    const copy: unknown[] = root.slice();
    copy[Number(head)] = replaceAt(root[Number(head)], rest, make);
    return copy;
  }
  const record = root as { readonly [key: string]: unknown };
  const copy: { [key: string]: unknown } = {};
  for (const key of Object.keys(record)) {
    Object.defineProperty(copy, key, {
      value: key === head ? replaceAt(record[key], rest, make) : record[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

function randomPath(random: Random, root: unknown): string[] {
  const path: string[] = [];
  let node = root;
  for (;;) {
    const inner = children(node);
    if (inner === undefined || inner.keys.length === 0 || random.chance(0.3)) return path;
    const key = random.pick(inner.keys);
    path.push(key);
    node = inner.get(key);
  }
}

function setKey(record: { [key: string]: unknown }, key: string, value: unknown): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * A change to a parsed JSON value that keeps it JSON: a node replaced, a field
 * dropped or added, a list grown or emptied, a value of another type.
 * `strings` are values worth trying, such as valid brands and tag names.
 */
export function mutateJson(random: Random, root: unknown, strings: readonly string[]): unknown {
  let out = root;
  // One deep nesting at most: a value nested thousands deep runs a worker's
  // stack out in JSON.stringify. Deeper inputs are made as text (`nestText`).
  let nested = false;
  const rounds = random.weighted([[6, 1], [3, 2], [1, random.between(3, 8)]]);
  for (let round = 0; round < rounds; round++) {
    const path = randomPath(random, out);
    out = replaceAt(out, path, (node) =>
      random.weighted<() => unknown>([
        [3, () => randomJson(random, random.below(3))],
        [3, () => (strings.length > 0 ? random.pick(strings) : interestingText(random))],
        [2, () => interestingNumber(random)],
        [1, () => null],
        [2, () => {
          if (Array.isArray(node)) return node.length === 0 ? [] : random.chance(0.5) ? node.slice(1) : [...node, ...node];
          if (typeof node !== 'object' || node === null) return node;
          const record = node as { readonly [key: string]: unknown };
          const copy: { [key: string]: unknown } = {};
          const keys = Object.keys(record);
          const drop = keys.length > 0 && random.chance(0.5) ? random.pick(keys) : undefined;
          for (const key of keys) if (key !== drop) setKey(copy, key, record[key]);
          if (drop === undefined) setKey(copy, strings.length > 0 && random.chance(0.5) ? random.pick(strings) : interestingText(random), randomJson(random, 1));
          return copy;
        }],
        [1, () => (typeof node === 'string' ? mutateText(random, node, strings) : node)],
        [1, () => (typeof node === 'number' ? node + random.between(-2, 2) : node)],
        [1, () => {
          const levels = nested ? random.between(2, 40) : random.weighted([[3, random.between(2, 40)], [1, random.between(500, 1500)]]);
          nested ||= levels >= 500;
          return nest(random, node, levels, strings.length > 0 ? random.pick(strings) : 'a');
        }],
      ])(),
    );
  }
  return out;
}

/**
 * `text` inside `levels` lists, or structures with the field `key`, written
 * out as text: deeper than a JSON value that `JSON.stringify` could write.
 */
export function nestText(random: Random, text: string, levels: number, key: string): string {
  if (random.chance(0.5)) return '['.repeat(levels) + text + ']'.repeat(levels);
  return `{${JSON.stringify(key)}:`.repeat(levels) + text + '}'.repeat(levels);
}

const HOLE = '\u0000hole\u0000';

function around(root: unknown, path: readonly string[]): readonly [string, string] | undefined {
  const text = JSON.stringify(replaceAt(root, path, () => HOLE));
  const hole = JSON.stringify(HOLE);
  const at = text.indexOf(hole);
  if (at < 0) return undefined;
  return [text.slice(0, at), text.slice(at + hole.length)];
}

/**
 * `root` with one of its parts repeated inside itself `levels` times, written
 * out as text: a node at some path is put in place of one of its own
 * descendants, again and again. For a recursive format this is a deep input
 * that is still valid at every level, which is what finds unbounded recursion
 * past the first check.
 */
export function selfNestText(random: Random, root: unknown, levels: number): string | undefined {
  const outer = randomPath(random, root);
  let node: unknown = root;
  for (const step of outer) node = children(node)?.get(step);
  const inner = randomPath(random, node);
  if (inner.length === 0) return undefined;
  let leaf: unknown = node;
  for (const step of inner) leaf = children(leaf)?.get(step);
  const outside = around(root, outer);
  const inside = around(node, inner);
  if (outside === undefined || inside === undefined) return undefined;
  const times = Math.min(levels, Math.floor(4_000_000 / (inside[0].length + inside[1].length + 1)));
  return outside[0] + inside[0].repeat(times) + JSON.stringify(leaf) + inside[1].repeat(times) + outside[1];
}
