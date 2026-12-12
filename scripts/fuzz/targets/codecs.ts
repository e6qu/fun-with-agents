// Every codec of the wire formats that cross a trust boundary, checked by one
// generic property: any text parses to a value or to a `ParseError`; a value
// that parses encodes to one line of JSON that parses to the same value, and
// encodes the same way again.
//
// Inputs are made from each codec's shape, repaired against the codec until
// they parse (so that most of them reach the encoder), then mutated as JSON or
// as text, or are random text.

import { client, otlp, parseJson, wire } from '../../../packages/agent/codec/src/index.ts';
import type { Codec, ParseError } from '../../../packages/agent/codec/src/index.ts';
import * as gitCodecs from '../../../packages/agent/git/src/model/codecs.ts';
import { realmMessage, realmRequest } from '../../../packages/agent/ports/src/realm/realm-protocol.ts';
import { fromSandbox, sandboxSettings, toSandbox } from '../../../packages/hosts/host-node/src/sandbox/sandbox-protocol.ts';
import * as browserMessages from '../../../packages/hosts/host-browser/src/messages/messages.ts';
import { socketCall, socketHello, socketReply } from '../../../packages/hosts/host-cloudflare/src/agent/socket-messages.ts';
import { realmOptions } from '../../../packages/hosts/host-wasmtime/src/guest/realm-options.ts';
import { handedOutToken, relayCall, relayFrame } from '../../../packages/egress/egress/src/relay/relay-protocol.ts';
import { holds, same, textInput } from '../harness.ts';
import type { FuzzInput, Target } from '../harness.ts';
import { mutateJson, mutateText, nestText, randomJson, randomText, selfNestText } from '../mutate.ts';
import type { Random } from '../random.ts';
import { DICTIONARY, dictionaryText, fromShape, shapeWords } from '../shapes.ts';

type AnyCodec = Codec<unknown>;

function isCodec(value: unknown): value is AnyCodec {
  return typeof value === 'object' && value !== null && 'read' in value && 'encode' in value && 'shape' in value;
}

function codecsOf(module: { readonly [name: string]: unknown }): Map<string, AnyCodec> {
  const out = new Map<string, AnyCodec>();
  for (const name of Object.keys(module).sort()) {
    const value = module[name];
    if (isCodec(value)) out.set(name, value);
  }
  return out;
}

// --- repairing a value until the codec reads it --------------------------------

type PathStep = string | number;

/** `$.a.b[3].c` as steps. A field name with a dot or bracket in it is not split right, which only costs a repair. */
function stepsOf(path: string): PathStep[] | undefined {
  if (!path.startsWith('$')) return undefined;
  const steps: PathStep[] = [];
  const pattern = /\.([^.[]*)|\[(\d+)\]/gy;
  pattern.lastIndex = 1;
  while (pattern.lastIndex < path.length) {
    const match = pattern.exec(path);
    if (match === null) return undefined;
    if (match[1] !== undefined) steps.push(match[1]);
    else steps.push(Number(match[2]));
  }
  return steps;
}

function setAt(root: unknown, steps: readonly PathStep[], make: (node: unknown, parent: unknown, step: PathStep) => unknown, remove: boolean): unknown {
  if (steps.length === 0) return make(root, undefined, '');
  let node: unknown = root;
  for (let i = 0; i < steps.length - 1; i++) {
    const step = steps[i];
    if (typeof node !== 'object' || node === null || step === undefined) return root;
    node = (node as { readonly [key: string]: unknown })[String(step)];
  }
  const last = steps[steps.length - 1];
  if (typeof node !== 'object' || node === null || last === undefined) return root;
  const parent = node as { [key: string]: unknown };
  if (remove) {
    if (Array.isArray(parent)) parent.splice(Number(last), 1);
    else delete parent[String(last)];
  } else {
    Object.defineProperty(parent, String(last), { value: make(parent[String(last)], parent, last), enumerable: true, writable: true, configurable: true });
  }
  return root;
}

function repairValue(random: Random, error: ParseError, node: unknown): unknown {
  const expected = error.expected;
  const choices = [...expected.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? '');
  if (expected.startsWith('one of') && choices.length > 0) return random.pick(choices);
  if (expected.startsWith('"') && choices.length === 1) return choices[0];
  if (expected === 'a structure') return {};
  if (expected === 'a list') return [];
  if (expected.startsWith('a list with at least one')) return [randomJson(random, 1)];
  if (expected === 'text') return dictionaryText(random);
  if (expected === 'true or false') return random.chance(0.5);
  if (expected.includes('0 to 1')) return random.below(1001) / 1000;
  if (expected === 'an integer' || expected === 'a finite number') return random.between(0, 100);
  if (typeof node === 'number' && /number|integer|count|millis|seq/i.test(expected)) return random.pick([0, 1, 2, 0.5, random.between(0, 100), random.between(0, 2 ** 31)]);
  if (expected === 'a payload') return random.chance(0.5) ? { mediaType: 'text/plain', text: dictionaryText(random) } : { mediaType: 'image/png', base64: 'AAEC' };
  if (expected === 'base64 text') return random.pick(['', 'aGVsbG8=', 'AAEC']);
  if (expected === 'a value') return random.chance(0.5) ? {} : dictionaryText(random);
  if (typeof node === 'string') return random.pick(DICTIONARY);
  return randomJson(random, 1);
}

/** A value of `codec`, made from its shape and repaired until it reads, or as near as a few tries get. */
export function validValue(random: Random, codec: AnyCodec): unknown {
  let value = fromShape(random, codec.shape, 6);
  for (let attempt = 0; attempt < 400; attempt++) {
    const read = codec.read(value, '$');
    if (read.ok) return value;
    const steps = stepsOf(read.error.path);
    if (steps === undefined) return value;
    const remove = read.error.expected === 'no such field';
    value = setAt(value, steps, (node) => repairValue(random, read.error, node), remove);
  }
  return value;
}

// --- the property ---------------------------------------------------------------

/** Checks the codec property on one text: no throw, and a parsed value round-trips. */
export function checkCodec(name: string, codec: AnyCodec, text: string): void {
  const parsed = parseJson(codec, text);
  if (!parsed.ok) return;
  const encoded = codec.encode(parsed.value);
  holds(!encoded.includes('\n') && !encoded.includes('\r'), () => `${name}: the encoding has a line break: ${encoded.slice(0, 200)}`);
  let raw: unknown;
  try {
    raw = JSON.parse(encoded);
  } catch {
    holds(false, () => `${name}: the encoding is not JSON: ${encoded.slice(0, 200)}`);
  }
  const again = codec.read(raw, '$');
  holds(again.ok, () => `${name}: its own encoding does not parse: ${again.ok ? '' : JSON.stringify(again.error)}: ${encoded.slice(0, 300)}`);
  if (!again.ok) return;
  holds(same(parsed.value, again.value), () => `${name}: the value changed in a round trip: ${text.slice(0, 300)} -> ${encoded.slice(0, 300)}`);
  const twice = codec.encode(again.value);
  holds(twice === encoded, () => `${name}: encoding is not stable: ${encoded.slice(0, 200)} then ${twice.slice(0, 200)}`);
}

function generateFor(random: Random, codecs: Map<string, AnyCodec>, words: Map<string, readonly string[]>): string {
  const names = [...codecs.keys()];
  const name = random.pick(names);
  const codec = codecs.get(name);
  if (codec === undefined) throw new Error(`no codec ${name}`);
  const dictionary = words.get(name) ?? [];
  const text = random.weighted<() => string>([
    [3, () => JSON.stringify(validValue(random, codec))],
    [4, () => JSON.stringify(mutateJson(random, validValue(random, codec), dictionary)) ?? 'null'],
    [2, () => mutateText(random, JSON.stringify(validValue(random, codec)), [...dictionary.map((word) => JSON.stringify(word)), ',', ':', '{', '}', '[', ']', 'null'])],
    [1, () => JSON.stringify(randomJson(random, 4)) ?? 'null'],
    [1, () => randomText(random, random.size(10, 200))],
    [2, () => {
      const value = validValue(random, codec);
      return selfNestText(random, value, random.weighted([[3, random.between(2, 50)], [2, random.between(500, 20_000)]])) ?? JSON.stringify(value);
    }],
    [1, () => nestText(random, JSON.stringify(validValue(random, codec)), random.between(1000, 200_000), dictionary.length > 0 ? random.pick(dictionary) : 'a')],
  ])();
  return `${name}\n${text}`;
}

function codecTarget(name: string, about: string, module: { readonly [name: string]: unknown }): Target {
  const codecs = codecsOf(module);
  if (codecs.size === 0) throw new Error(`${name}: no codecs`);
  const words = new Map<string, readonly string[]>();
  for (const [codecName, codec] of codecs) words.set(codecName, [...shapeWords(codec.shape)]);
  return {
    name,
    about: `${about} (${codecs.size} codecs)`,
    generate: (random) => generateFor(random, codecs, words),
    check: (input: FuzzInput) => {
      const text = textInput(input);
      const newline = text.indexOf('\n');
      const codecName = newline < 0 ? text : text.slice(0, newline);
      const codec = codecs.get(codecName);
      if (codec === undefined) return;
      checkCodec(codecName, codec, text.slice(newline + 1));
    },
  };
}

export const codecTargets: readonly Target[] = [
  codecTarget('codec.wire', 'the events, effects and messages of a session', wire),
  codecTarget('codec.client', 'the client protocol', client),
  codecTarget('codec.otlp', 'the OTLP signals', otlp),
  codecTarget('git.codecs', "git's requests, replies and records", gitCodecs),
  codecTarget('ports.realm', 'the realm protocol', { realmRequest, realmMessage }),
  codecTarget('host-node.sandbox', 'the named-sandbox protocol', { toSandbox, fromSandbox, sandboxSettings }),
  codecTarget('egress.relay', "the relay's protocol", { relayCall, relayFrame, handedOutToken }),
  codecTarget('hosts.messages', "the browser host's page, agent and frame messages, the Cloudflare host's socket and the wasmtime realm's options", { ...browserMessages, socketCall, socketReply, socketHello, realmOptions }),
];
