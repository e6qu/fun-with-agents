// The codec's readers of text that are not one codec: the upgrades of stored
// wire text from older versions, JSON Schema, front matter, and OTLP lines.

import { conformsTo, otlp, parseFrontMatter, parseJson, parseJsonSchema, toJsonSchema, wire } from '../../../packages/agent/codec/src/index.ts';
import type { Codec } from '../../../packages/agent/codec/src/index.ts';
import type { Signal, SignalAttribute, SignalKind, TypeShape } from '../../../packages/agent/core/src/index.ts';
import { holds, same, textInput } from '../harness.ts';
import type { Target } from '../harness.ts';
import { interestingText, mutateJson, mutateText, nestText, randomJson, randomText, selfNestText } from '../mutate.ts';
import type { Random } from '../random.ts';
import { dictionaryText, shapeWords } from '../shapes.ts';
import { validValue } from './codecs.ts';

// --- the upgrades ---------------------------------------------------------------

const STORED: { readonly [kind: string]: { readonly codec: Codec<unknown>; readonly upgrade: (text: string, version: number) => string } } = {
  event: { codec: wire.agentEvent as Codec<unknown>, upgrade: wire.upgradedEventText },
  effect: { codec: wire.effect as Codec<unknown>, upgrade: wire.upgradedEffectText },
  message: { codec: wire.agentMessage as Codec<unknown>, upgrade: wire.upgradedMessageText },
};
const STORED_KINDS = Object.keys(STORED);
const UPGRADE_WORDS = [...new Set(Object.values(STORED).flatMap(({ codec }) => [...shapeWords(codec.shape)]))];

function storedOf(kind: string): (typeof STORED)[string] {
  const stored = STORED[kind];
  if (stored === undefined) throw new Error(`no stored kind ${kind}`);
  return stored;
}

/**
 * Stored text of any older version is upgraded and then parsed: the two
 * together give a value or a `ParseError`, never an exception. Text written at
 * the current version passes through every upgrade unchanged in meaning.
 */
const upgrades: Target = {
  name: 'codec.upgrades',
  about: 'the upgrades of stored events, effects and messages from older wire versions',
  generate: (random) => {
    const kind = random.pick(STORED_KINDS);
    const { codec } = storedOf(kind);
    const version = random.between(wire.OLDEST_WIRE_VERSION, wire.EVENT_SCHEMA_VERSION);
    const value = validValue(random, codec);
    const text = random.weighted<() => string>([
      [3, () => JSON.stringify(value)],
      [4, () => JSON.stringify(mutateJson(random, value, UPGRADE_WORDS)) ?? 'null'],
      [2, () => mutateText(random, JSON.stringify(value), UPGRADE_WORDS.map((word) => JSON.stringify(word)))],
      [1, () => JSON.stringify(randomJson(random, 3)) ?? 'null'],
      [1, () => randomText(random, random.size(10, 100))],
      [1, () => selfNestText(random, value, random.weighted([[3, random.between(2, 50)], [2, random.between(500, 20_000)]])) ?? JSON.stringify(value)],
      [1, () => nestText(random, JSON.stringify(value), random.between(1000, 100_000), random.pick(UPGRADE_WORDS))],
    ])();
    return `${kind}\n${version}\n${text}`;
  },
  check: (input) => {
    const [kind = '', versionText = '', ...rest] = textInput(input).split('\n');
    const stored = STORED[kind];
    const version = Number(versionText);
    if (stored === undefined || !Number.isSafeInteger(version) || version < wire.OLDEST_WIRE_VERSION || version > wire.EVENT_SCHEMA_VERSION) return;
    const text = rest.join('\n');
    parseJson(stored.codec, stored.upgrade(text, version));
    const current = parseJson(stored.codec, text);
    if (!current.ok) return;
    const encoded = stored.codec.encode(current.value);
    const upgraded = parseJson(stored.codec, stored.upgrade(encoded, wire.OLDEST_WIRE_VERSION));
    holds(upgraded.ok && same(upgraded.value, current.value), () => `${kind}: current text changed in the upgrades: ${encoded.slice(0, 300)}`);
  },
};

// --- JSON Schema ------------------------------------------------------------------

const SCHEMA_WORDS = ['type', 'string', 'number', 'integer', 'boolean', 'array', 'object', 'null', 'items', 'properties', 'required', 'anyOf', 'oneOf', 'enum', 'const', 'description', 'additionalProperties', '__proto__', 'constructor'];

function randomSchema(random: Random, depth: number): unknown {
  const leaf = depth <= 0 || random.chance(0.3);
  if (leaf) {
    return random.weighted<() => unknown>([
      [4, () => ({ type: random.pick(['string', 'number', 'integer', 'boolean', 'null']) })],
      [1, () => ({ const: dictionaryText(random) })],
      [1, () => ({ enum: Array.from({ length: random.size(3, 20) }, () => dictionaryText(random)) })],
      [1, () => true],
      [1, () => ({})],
      [1, () => ({ type: 'object' })],
    ])();
  }
  return random.weighted<() => unknown>([
    [3, () => ({ type: 'array', items: randomSchema(random, depth - 1) })],
    [4, () => {
      const properties: { [name: string]: unknown } = {};
      const names: string[] = [];
      for (let i = random.size(3, 12); i > 0; i--) {
        const name = random.chance(0.9) ? dictionaryText(random) : interestingText(random);
        names.push(name);
        Object.defineProperty(properties, name, { value: randomSchema(random, depth - 1), enumerable: true, writable: true, configurable: true });
      }
      return { type: 'object', properties, required: names.filter(() => random.chance(0.5)), ...(random.chance(0.3) ? { additionalProperties: false } : {}) };
    }],
    [2, () => ({ [random.pick(['anyOf', 'oneOf'])]: Array.from({ length: random.size(2, 8) }, () => randomSchema(random, depth - 1)) })],
    [2, () => ({
      type: Array.from({ length: random.size(2, 12) }, () => random.pick(['array', 'object', 'string', 'null'])),
      items: randomSchema(random, depth - 1),
      properties: { a: randomSchema(random, depth - 1) },
    })],
  ])();
}

/** A value for `shape`, mostly conforming. */
function valueFor(random: Random, shape: TypeShape, depth: number): unknown {
  if (depth <= 0 || random.chance(0.05)) return randomJson(random, 1);
  switch (shape.kind) {
    case 'String': return dictionaryText(random);
    case 'Number': return random.between(-5, 5) / 2;
    case 'Integer': return random.between(-5, 5);
    case 'Boolean': return random.chance(0.5);
    case 'Literal': return shape.value;
    case 'List': return Array.from({ length: random.size(2, 8) }, () => valueFor(random, shape.item, depth - 1));
    case 'Fields': {
      const out: { [key: string]: unknown } = {};
      for (const field of shape.fields) {
        if (field.presence === 'Optional' && random.chance(0.4)) continue;
        Object.defineProperty(out, field.name, { value: valueFor(random, field.shape, depth - 1), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    case 'Union': return valueFor(random, random.pick(shape.options), depth);
    case 'Unknown': return randomJson(random, 2);
  }
}

/**
 * Any schema text reads to a shape or a `ParseError`, in bounded time; a
 * shape it reads writes back to schema text that reads to the same shape; and
 * checking any value against the shape gives an answer, in bounded time.
 */
const jsonSchema: Target = {
  name: 'codec.json-schema',
  about: 'JSON Schema read into shapes, written back, and values checked against them',
  generate: (random) => {
    const schema = randomSchema(random, random.size(3, 12));
    const text = random.weighted<() => string>([
      [4, () => JSON.stringify(schema)],
      [3, () => JSON.stringify(mutateJson(random, schema, SCHEMA_WORDS)) ?? 'null'],
      [2, () => mutateText(random, JSON.stringify(schema), SCHEMA_WORDS.map((word) => JSON.stringify(word)))],
      [1, () => selfNestText(random, schema, random.between(2, 200)) ?? JSON.stringify(schema)],
      [1, () => nestText(random, JSON.stringify(schema), random.between(2, 100_000), random.pick(SCHEMA_WORDS))],
    ])();
    const read = parseJsonSchema(text);
    const value = read.ok ? valueFor(random, read.value, 8) : randomJson(random, 3);
    const valueText = random.chance(0.8) ? JSON.stringify(value) ?? 'null' : mutateText(random, JSON.stringify(value) ?? 'null');
    return `${JSON.stringify(text)}\n${valueText}`;
  },
  check: (input) => {
    const text = textInput(input);
    const newline = text.indexOf('\n');
    let schemaText: unknown;
    try {
      schemaText = JSON.parse(newline < 0 ? text : text.slice(0, newline));
    } catch {
      return;
    }
    if (typeof schemaText !== 'string') return;
    const read = parseJsonSchema(schemaText);
    if (!read.ok) return;
    const written = toJsonSchema(read.value);
    const again = parseJsonSchema(written);
    holds(again.ok && same(again.value, read.value), () => `a shape changed when written as schema and read back: ${schemaText.slice(0, 300)} -> ${written.slice(0, 300)}`);
    if (newline >= 0) conformsTo(read.value, text.slice(newline + 1));
  },
};

// --- front matter -------------------------------------------------------------------

function frontMatterText(random: Random): string {
  const lines: string[] = [random.weighted([[8, '---'], [1, '--- '], [1, '﻿---']])];
  const scalarText = (): string => random.weighted<() => string>([
    [4, () => dictionaryText(random).replace(/[\r\n]/g, ' ')],
    [1, () => JSON.stringify(dictionaryText(random))],
    [1, () => `'${dictionaryText(random).replace(/'/g, "''").replace(/[\r\n]/g, ' ')}'`],
    [1, () => randomText(random, random.size(4, 20)).replace(/[\r\n]/g, ' ')],
  ])();
  for (let i = random.size(4, 40); i > 0; i--) {
    const key = random.chance(0.9) ? random.pick(['name', 'description', 'tools', 'model', 'argument-hint', 'allowed_tools', 'x', 'a1']) + (random.chance(0.3) ? String(random.below(10)) : '') : randomText(random, 3);
    random.weighted<() => void>([
      [4, () => lines.push(`${key}: ${scalarText()}`)],
      [2, () => lines.push(`${key}: [${Array.from({ length: random.size(2, 8) }, scalarText).join(', ')}]`)],
      [2, () => {
        lines.push(`${key}:`);
        for (let j = random.size(2, 10); j > 0; j--) lines.push(`  - ${scalarText()}`);
      }],
      [2, () => {
        lines.push(`${key}: ${random.pick(['>', '>-', '|', '|-'])}`);
        for (let j = random.size(2, 10); j > 0; j--) lines.push(random.chance(0.2) ? '' : `  ${scalarText()}`);
      }],
      [2, () => {
        lines.push(`${key}:`);
        for (let j = random.size(2, 10); j > 0; j--) lines.push(`  ${random.pick(['a', 'b', 'c'])}${random.below(5)}: ${scalarText()}`);
      }],
      [1, () => lines.push(random.pick(['', '# a comment', '  ', '\t']))],
    ])();
  }
  lines.push(random.weighted([[8, '---'], [1, '...'], [1, '']]));
  lines.push(randomText(random, random.size(10, 100)));
  return lines.join(random.chance(0.9) ? '\n' : '\r\n');
}

/** Any text splits into front matter and a body, or fails with the line, in bounded time. */
const frontMatter: Target = {
  name: 'codec.front-matter',
  about: 'the front matter of Markdown files',
  generate: (random) => {
    const text = frontMatterText(random);
    return random.weighted<() => string>([
      [3, () => text],
      [4, () => mutateText(random, text, ['---', '\n', ': ', '- ', '"', "'", '[', ']', '>', '|', '#', '  '])],
      [1, () => `---\n${Array.from({ length: random.size(100, 60_000) }, (_, i) => `k${i}: v`).join('\n')}\n---\n`],
      [1, () => `---\nk:\n${Array.from({ length: random.size(100, 60_000) }, (_, i) => `  k${i}: v`).join('\n')}\n---\n`],
      [1, () => randomText(random, random.size(10, 200))],
    ])();
  },
  check: (input) => {
    const read = parseFrontMatter(textInput(input));
    if (!read.ok || read.value.kind !== 'FrontMatter') return;
    const keys = read.value.matter.entries.map(([key]) => key);
    holds(new Set(keys).size === keys.length, () => `a key is written twice: ${keys.join(', ')}`);
  },
};

// --- OTLP lines -------------------------------------------------------------------

const SIGNAL_KINDS: readonly SignalKind[] = ['Log', 'Span', 'Metric'];

function readValid<T>(random: Random, codec: Codec<T>): T | undefined {
  const read = codec.read(validValue(random, codec as Codec<unknown>), '$');
  return read.ok ? read.value : undefined;
}

function byComponent(signals: readonly Signal[]): Map<string, Signal[]> {
  const out = new Map<string, Signal[]>();
  for (const signal of signals) {
    const group = out.get(signal.component) ?? [];
    group.push(signal);
    out.set(signal.component, group);
  }
  return out;
}

/**
 * Any line reads to signals or a `ParseError`; signals written as a line read
 * back as the same signals, each component's in order.
 */
const otlpLines: Target = {
  name: 'codec.otlp-line',
  about: 'OTLP/JSON lines, read and written',
  generate: (random) => {
    const kind = random.pick(SIGNAL_KINDS);
    const signals: Signal[] = [];
    for (let i = random.size(3, 30); i > 0; i--) {
      const signal = readValid(random, otlp.signal);
      if (signal !== undefined && signal.kind === kind) signals.push(signal);
    }
    const resource = readValid(random, otlp.attributes) ?? [];
    const line = otlp.otlpLine(kind, { resource, version: dictionaryText(random) }, signals);
    const text = random.weighted<() => string>([
      [3, () => line],
      [4, () => JSON.stringify(mutateJson(random, JSON.parse(line), ['resourceLogs', 'resourceSpans', 'resourceMetrics', 'asInt', 'asDouble', 'stringValue', 'intValue', 'doubleValue', 'boolValue', 'arrayValue', 'kvlistValue'])) ?? 'null'],
      [2, () => mutateText(random, line)],
    ])();
    return `${kind}\n${JSON.stringify({ resource, signals: signals.map((signal) => JSON.parse(otlp.signal.encode(signal))) })}\n${text}`;
  },
  check: (input) => {
    const [kindText = '', written = '', ...rest] = textInput(input).split('\n');
    const line = rest.join('\n');
    otlp.readOtlpLine(line);
    const kind = SIGNAL_KINDS.find((one) => one === kindText);
    if (kind === undefined) return;
    let raw: unknown;
    try {
      raw = JSON.parse(written);
    } catch {
      return;
    }
    if (typeof raw !== 'object' || raw === null || !('signals' in raw) || !('resource' in raw) || !Array.isArray(raw.signals)) return;
    const resource = otlp.attributes.read(raw.resource, '$');
    if (!resource.ok) return;
    const signals: Signal[] = [];
    for (const one of raw.signals as unknown[]) {
      const signal = otlp.signal.read(one, '$');
      if (!signal.ok || signal.value.kind !== kind) return;
      signals.push(signal.value);
    }
    const encoded = otlp.otlpLine(kind, { resource: resource.value as readonly SignalAttribute[], version: 'v' }, signals);
    const back = otlp.readOtlpLine(encoded);
    holds(back.ok, () => `a line it wrote does not read: ${back.ok ? '' : JSON.stringify(back.error)}: ${encoded.slice(0, 300)}`);
    if (!back.ok) return;
    const before = byComponent(signals);
    const after = byComponent(back.value.signals);
    holds(same([...before.keys()].sort(), [...after.keys()].sort()), () => 'the components changed');
    for (const [component, group] of before) {
      const other = after.get(component) ?? [];
      holds(same(group, other), () => `the signals changed in a round trip: ${JSON.stringify(group).slice(0, 400)} -> ${JSON.stringify(other).slice(0, 400)}`);
    }
  },
};

export const codecTextTargets: readonly Target[] = [upgrades, jsonSchema, frontMatter, otlpLines];
