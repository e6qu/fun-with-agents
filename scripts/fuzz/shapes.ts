// Values made from a codec's shape: structure-aware inputs for every codec,
// with no hand-written generator for each. A shape says "text" where the codec
// wants a brand such as a path or a host name, so text is drawn mostly from a
// dictionary of values that are valid for some brand.

import type { TypeShape } from '../../packages/agent/core/src/index.ts';
import { interestingNumber, interestingText, randomJson, randomText } from './mutate.ts';
import type { Random } from './random.ts';

/** Text that satisfies one brand or another, and text that is nearly one. */
export const DICTIONARY: readonly string[] = [
  'main', 'main.worker', 'main.worker.child', 'a', 'A_b-1', 's1', 'session-1',
  'main:7:code', 'e1', 'effect:1#2', 'call_1', 'c-1', 'layer-1', 'run_shell', 'read_file', 'write_file', 'read_*', 'mcp',
  'coder', 'reviewer', 'pre-hook', 'svc', 'API_KEY', 'claude-x', 'model/v1:2',
  '0'.repeat(64), 'ab'.repeat(32), 'f'.repeat(63), 'g'.repeat(64), '0123456789abcdef'.repeat(2) + 'a'.repeat(32),
  'a'.repeat(40), '0'.repeat(40), '0123456789abcdef', '0123456789abcdef'.repeat(2), '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
  'main-1', 't1', 'task-a', 'x',
  'api.example.com', 'localhost', 'example.com', 'xn--bcher-kva.example', '127.0.0.1', '[::1]', 'a..b',
  'text/plain', 'application/json', 'image/png', 'text/plain; charset=utf-8', 'text', '*/*',
  '/workspace', '/workspace/a', '/workspace/a/b.txt', '/workspace/../etc', '/', '/a//b', 'relative', '/workspace/.git/HEAD',
  'https://api.example.com/a?b=c', 'http://x', 'https://u:p@h/', 'https://h:99999/',
  'aGVsbG8=', 'AA==', '', '====', 'not base64!',
  'Required', 'Optional', 'None', 'Some', 'Text', 'Base64', 'Allow', 'Deny', 'Ask', 'Once', 'Always',
  '2026-12-11T00:00:00Z', '1.0', '-1', 'NaN',
];

export function dictionaryText(random: Random): string {
  return random.weighted<() => string>([
    [6, () => random.pick(DICTIONARY)],
    [2, () => interestingText(random)],
    [2, () => randomText(random, random.size(8, 60))],
  ])();
}

/** Every literal and field name in a shape: the words a mutator should try. */
export function shapeWords(shape: TypeShape, into: Set<string> = new Set(), seen: Set<TypeShape> = new Set()): Set<string> {
  if (seen.has(shape)) return into;
  seen.add(shape);
  switch (shape.kind) {
    case 'Literal':
      into.add(shape.value);
      break;
    case 'List':
      shapeWords(shape.item, into, seen);
      break;
    case 'Fields':
      for (const field of shape.fields) {
        into.add(field.name);
        shapeWords(field.shape, into, seen);
      }
      break;
    case 'Union':
      for (const option of shape.options) shapeWords(option, into, seen);
      break;
    default:
      break;
  }
  return into;
}

/**
 * A value of `shape`, mostly valid for it: an optional field is sometimes
 * left out, text comes from the dictionary, and an `Unknown` is any JSON.
 */
export function fromShape(random: Random, shape: TypeShape, depth: number): unknown {
  switch (shape.kind) {
    case 'String':
      return dictionaryText(random);
    case 'Number':
      return random.weighted<() => number>([
        [3, () => random.between(0, 1000)],
        [1, () => random.between(0, 1_000_000) / 1000],
        [1, () => interestingNumber(random)],
      ])();
    case 'Integer':
      return random.weighted<() => number>([
        [4, () => random.between(0, 100)],
        [2, () => random.between(0, 2 ** 31)],
        [1, () => interestingNumber(random)],
      ])();
    case 'Boolean':
      return random.chance(0.5);
    case 'Literal':
      return shape.value;
    case 'List': {
      if (depth <= 0) return [];
      const length = random.weighted([[2, 0], [5, random.between(1, 3)], [1, random.size(8, 64)]]);
      return Array.from({ length }, () => fromShape(random, shape.item, depth - 1));
    }
    case 'Fields': {
      const out: { [key: string]: unknown } = {};
      for (const field of shape.fields) {
        if (field.presence === 'Optional' && (depth <= 0 || random.chance(0.4))) {
          if (random.chance(0.2)) out[field.name] = null;
          continue;
        }
        out[field.name] = fromShape(random, field.shape, depth - 1);
      }
      return out;
    }
    case 'Union':
      return fromShape(random, random.pick(shape.options), depth);
    case 'Unknown':
      return randomJson(random, Math.min(depth, 3));
  }
}
