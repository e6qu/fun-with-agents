// Codec combinators (D23). Each builds a parser, an encoder and a description
// of the shape together. Domain types come first: a codec is written against a
// hand-written type and checked by the compiler; nothing is inferred from it.
//
// JSON stays at the edge (principle 7): a codec reads `unknown` and writes JSON
// text. No JSON-shaped type is exported or exists.

import { err, fromBase64, isNonEmpty, MediaType, none, ok, some, toBase64, utf8Decode, utf8Encode } from '@fwa/core';
import type { BrandError, FieldShape, NonEmptyArray, Option, Payload, Result, TypeShape } from '@fwa/core';

export interface ParseError {
  /** Where in the input, as a JSON-pointer-like path. `$` is the root. */
  readonly path: string;
  readonly expected: string;
  readonly found: string;
}

export interface Codec<T> {
  readonly shape: TypeShape;
  /** Parses a value produced by a JSON parser or handed over by a host API. */
  readonly read: (input: unknown, path: string) => Result<T, ParseError>;
  /** Encodes to JSON text. */
  readonly encode: (value: T) => string;
}

export function parseError(path: string, expected: string, found: unknown): ParseError {
  return { path, expected, found: describe(found) };
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'nothing';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'string') return value.length > 60 ? `text "${value.slice(0, 60)}…"` : `text "${value}"`;
  if (typeof value === 'number' || typeof value === 'boolean') return `${typeof value} ${String(value)}`;
  if (typeof value === 'object') return 'a structure';
  return typeof value;
}

/** Parses JSON text with `codec`. Malformed JSON is a `ParseError` at the root. */
export function parseJson<T>(codec: Codec<T>, text: string): Result<T, ParseError> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return err({ path: '$', expected: 'JSON text', found: cause instanceof Error ? cause.message : 'malformed text' });
  }
  return codec.read(raw, '$');
}

export function parseJsonBytes<T>(codec: Codec<T>, bytes: Uint8Array): Result<T, ParseError> {
  const decoded = utf8Decode(bytes);
  if (decoded.kind === 'NotUtf8') {
    return err({ path: '$', expected: 'UTF-8 text', found: `an invalid byte at offset ${decoded.offset}` });
  }
  return parseJson(codec, decoded.text);
}

export function encodeJsonBytes<T>(codec: Codec<T>, value: T): Uint8Array {
  return utf8Encode(codec.encode(value));
}

export const string: Codec<string> = {
  shape: { kind: 'String' },
  read: (input, path) => (typeof input === 'string' ? ok(input) : err(parseError(path, 'text', input))),
  encode: (value) => JSON.stringify(value),
};

export const number: Codec<number> = {
  shape: { kind: 'Number' },
  read: (input, path) =>
    typeof input === 'number' && Number.isFinite(input) ? ok(input) : err(parseError(path, 'a finite number', input)),
  encode: (value) => {
    if (!Number.isFinite(value)) throw new Error('cannot encode a non-finite number');
    return String(value);
  },
};

export const integer: Codec<number> = {
  shape: { kind: 'Integer' },
  read: (input, path) =>
    typeof input === 'number' && Number.isSafeInteger(input) ? ok(input) : err(parseError(path, 'an integer', input)),
  encode: (value) => {
    if (!Number.isSafeInteger(value)) throw new Error('cannot encode a non-integer as an integer');
    return String(value);
  },
};

export const boolean: Codec<boolean> = {
  shape: { kind: 'Boolean' },
  read: (input, path) => (typeof input === 'boolean' ? ok(input) : err(parseError(path, 'true or false', input))),
  encode: (value) => (value ? 'true' : 'false'),
};

export function literal<const V extends string>(value: V): Codec<V> {
  const is = (input: unknown): input is V => input === value;
  return {
    shape: { kind: 'Literal', value },
    read: (input, path) => (is(input) ? ok(input) : err(parseError(path, `"${value}"`, input))),
    encode: () => JSON.stringify(value),
  };
}

/** A closed set of text values, for modes written as unions. */
export function oneOf<const V extends string>(values: NonEmptyArray<V>): Codec<V> {
  const is = (input: unknown): input is V => typeof input === 'string' && values.some((v) => v === input);
  const [first, ...rest] = values;
  const options: NonEmptyArray<TypeShape> = [
    { kind: 'Literal', value: first },
    ...rest.map((value): TypeShape => ({ kind: 'Literal', value })),
  ];
  return {
    shape: { kind: 'Union', options },
    read: (input, path) =>
      is(input) ? ok(input) : err(parseError(path, `one of ${values.map((v) => `"${v}"`).join(', ')}`, input)),
    encode: (value) => JSON.stringify(value),
  };
}

export function list<T>(item: Codec<T>): Codec<readonly T[]> {
  return {
    shape: { kind: 'List', item: item.shape },
    read: (input, path) => {
      if (!Array.isArray(input)) return err(parseError(path, 'a list', input));
      const out: T[] = [];
      for (let i = 0; i < input.length; i++) {
        const element: unknown = input[i];
        const parsed = item.read(element, `${path}[${i}]`);
        if (!parsed.ok) return parsed;
        out.push(parsed.value);
      }
      return ok(out);
    },
    encode: (value) => `[${value.map((v) => item.encode(v)).join(',')}]`,
  };
}

export function nonEmptyList<T>(item: Codec<T>): Codec<NonEmptyArray<T>> {
  const inner = list(item);
  return {
    shape: inner.shape,
    read: (input, path) => {
      const parsed = inner.read(input, path);
      if (!parsed.ok) return parsed;
      return isNonEmpty(parsed.value) ? ok(parsed.value) : err(parseError(path, 'a list with at least one item', '[]'));
    },
    encode: (value) => inner.encode(value),
  };
}

// --- structures -------------------------------------------------------------
//
// The combinators below pair a field's codec with that field's value by key, at
// run time. The compiler cannot follow that pairing through a generic mapped
// type, so the internals work on an erased view and this file is the one place
// in the pure packages where type assertions are permitted (see
// scripts/check-core.ts). The public signatures stay fully typed.

interface Erased {
  readonly shape: TypeShape;
  readonly read: (input: unknown, path: string) => Result<unknown, ParseError>;
  readonly encode: (value: unknown) => string;
}

type ErasedFields = { readonly [key: string]: Erased };
type Bag = { readonly [key: string]: unknown };

const optionals = new WeakSet<object>();

/**
 * A field that may be absent on the wire. In the domain it is an `Option`, so
 * absence is a variant. Only meaningful as a field of `fields` or `tagged`.
 */
export function optional<T>(inner: Codec<T>): Codec<Option<T>> {
  const codec: Codec<Option<T>> = {
    shape: inner.shape,
    read: (input, path) => {
      if (input === undefined || input === null) return ok({ kind: 'None' });
      const parsed = inner.read(input, path);
      return parsed.ok ? ok({ kind: 'Some', value: parsed.value }) : parsed;
    },
    encode: (value) => (value.kind === 'Some' ? inner.encode(value.value) : 'null'),
  };
  optionals.add(codec);
  return codec;
}

/**
 * A field that may be missing, read as `fallback` when it is: for a field
 * added to a shape that is already stored, whose older values meant the
 * fallback. It is always written.
 */
export function withDefault<T>(inner: Codec<T>, fallback: T): Codec<T> {
  const codec: Codec<T> = {
    shape: inner.shape,
    read: (input, path) => (input === undefined || input === null ? ok(fallback) : inner.read(input, path)),
    encode: (value) => inner.encode(value),
  };
  optionals.add(codec);
  return codec;
}

export type FieldCodecs<T> = { readonly [K in keyof T]-?: Codec<T[K]> };

export type FieldDocs<T> = { readonly [K in keyof T]?: string };

function isRecord(input: unknown): input is Bag {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function isNone(value: unknown): boolean {
  return isRecord(value) && value['kind'] === 'None';
}

function readRecord(codecs: ErasedFields, input: Bag, path: string, skip: string): Result<Bag, ParseError> {
  const out: { [key: string]: unknown } = {};
  for (const key of Object.keys(codecs)) {
    const codec = codecs[key];
    if (codec === undefined) continue;
    const raw = input[key];
    if (raw === undefined && !optionals.has(codec)) return err(parseError(`${path}.${key}`, 'a value', undefined));
    const parsed = codec.read(raw, `${path}.${key}`);
    if (!parsed.ok) return parsed;
    out[key] = parsed.value;
  }
  for (const key of Object.keys(input)) {
    if (key !== skip && !Object.hasOwn(codecs, key)) return err(parseError(`${path}.${key}`, 'no such field', input[key]));
  }
  return ok(out);
}

function encodeRecord(codecs: ErasedFields, value: Bag, lead: string): string {
  const parts: string[] = lead === '' ? [] : [lead];
  for (const key of Object.keys(codecs)) {
    const codec = codecs[key];
    if (codec === undefined) continue;
    const field = value[key];
    if (optionals.has(codec) && isNone(field)) continue;
    parts.push(`${JSON.stringify(key)}:${codec.encode(field)}`);
  }
  return `{${parts.join(',')}}`;
}

function fieldShapes(codecs: ErasedFields, docs: { readonly [key: string]: string | undefined }): FieldShape[] {
  const out: FieldShape[] = [];
  for (const key of Object.keys(codecs)) {
    const codec = codecs[key];
    if (codec === undefined) continue;
    out.push({
      name: key,
      shape: codec.shape,
      presence: optionals.has(codec) ? 'Optional' : 'Required',
      description: docs[key] ?? '',
    });
  }
  return out;
}

/** A structure with exactly these fields. An unknown field is a parse error. */
export function fields<T>(codecs: FieldCodecs<T>, docs: FieldDocs<T> = {}): Codec<T> {
  const erased = codecs as unknown as ErasedFields;
  return {
    shape: { kind: 'Fields', fields: fieldShapes(erased, docs as { readonly [key: string]: string | undefined }) },
    read: (input, path) => {
      if (!isRecord(input)) return err(parseError(path, 'a structure', input));
      return readRecord(erased, input, path, '') as Result<T, ParseError>;
    },
    encode: (value) => encodeRecord(erased, value as Bag, ''),
  };
}

type VariantOf<U, Tag extends keyof U, K> = U extends unknown ? (U[Tag] extends K ? U : never) : never;

export type VariantCodecs<U, Tag extends keyof U> = {
  readonly [K in U[Tag] & string]: FieldCodecs<Omit<VariantOf<U, Tag, K>, Tag>>;
};

/**
 * A discriminated union: the variant is named by the text field `tag`, and
 * each variant has exactly its own fields.
 */
export function tagged<U extends { readonly [P in Tag]: string }, const Tag extends keyof U & string>(
  tag: Tag,
  variants: VariantCodecs<U, Tag>,
): Codec<U> {
  const erased = variants as unknown as { readonly [name: string]: ErasedFields };
  const names = Object.keys(erased);
  const options: TypeShape[] = [];
  for (const name of names) {
    options.push({
      kind: 'Fields',
      fields: [
        { name: tag, shape: { kind: 'Literal', value: name }, presence: 'Required', description: '' },
        ...fieldShapes(erased[name] ?? {}, {}),
      ],
    });
  }
  const shape: TypeShape = isNonEmpty(options) ? { kind: 'Union', options } : { kind: 'Unknown' };
  const expected = `one of ${names.map((n) => `"${n}"`).join(', ')}`;
  return {
    shape,
    read: (input, path) => {
      if (!isRecord(input)) return err(parseError(path, 'a structure', input));
      const name = input[tag];
      const codecs = typeof name === 'string' && Object.hasOwn(erased, name) ? erased[name] : undefined;
      if (codecs === undefined) return err(parseError(`${path}.${tag}`, expected, name));
      const parsed = readRecord(codecs, input, path, tag);
      if (!parsed.ok) return parsed;
      return ok({ [tag]: name, ...parsed.value } as unknown as U);
    },
    encode: (value) => {
      const name = value[tag];
      const codecs = Object.hasOwn(erased, name) ? erased[name] : undefined;
      if (codecs === undefined) throw new Error(`no codec for variant "${name}"`);
      return encodeRecord(codecs, value as unknown as Bag, `${JSON.stringify(tag)}:${JSON.stringify(name)}`);
    },
  };
}

/** Maps a codec through a refinement, such as a branded type's parser. */
export function refine<A, B>(
  inner: Codec<A>,
  to: (value: A) => Result<B, BrandError>,
  from: (value: B) => A,
): Codec<B> {
  return {
    shape: inner.shape,
    read: (input, path) => {
      const parsed = inner.read(input, path);
      if (!parsed.ok) return parsed;
      const refined = to(parsed.value);
      return refined.ok ? refined : err({ path, expected: refined.error.expected, found: refined.error.found });
    },
    encode: (value) => inner.encode(from(value)),
  };
}

/** A branded text value. */
export function brandedText<B extends string>(brand: { readonly parse: (text: string) => Result<B, BrandError> }): Codec<B> {
  return refine(string, brand.parse, (value) => value);
}

/** A branded integer value. */
export function brandedInt<B extends number>(brand: { readonly parse: (value: number) => Result<B, BrandError> }): Codec<B> {
  return refine(integer, brand.parse, (value) => value);
}

/** Defers construction, for recursive types. A recursive shape cannot be written out, so the caller names what stands for it. */
export function lazy<T>(make: () => Codec<T>, shape: TypeShape): Codec<T> {
  let made: Option<Codec<T>> = { kind: 'None' };
  const get = (): Codec<T> => {
    if (made.kind === 'Some') return made.value;
    const codec = make();
    made = { kind: 'Some', value: codec };
    return codec;
  };
  return { shape, read: (input, path) => get().read(input, path), encode: (value) => get().encode(value) };
}

/**
 * Built at its first use, its shape included, rather than when its module
 * loads: for a codec a just-opened session does not need (3.8). One that
 * cannot be built throws there, as it would have at load. Kept small, since a
 * session holds one for each such codec until it is used.
 */
export function deferred<T>(make: () => Codec<T>): Codec<T> {
  let made: Option<Codec<T>> = none;
  const get = (): Codec<T> => {
    if (made.kind === 'Some') return made.value;
    const codec = make();
    made = some(codec);
    return codec;
  };
  return {
    get shape(): TypeShape {
      return get().shape;
    },
    read: (input, path) => get().read(input, path),
    encode: (value) => get().encode(value),
  };
}

/** Raw bytes, as base64 on the wire. */
export const bytes: Codec<Uint8Array> = {
  shape: { kind: 'String' },
  read: (input, path) => {
    if (typeof input !== 'string') return err(parseError(path, 'base64 text', input));
    const decoded = fromBase64(input);
    return decoded.kind === 'Bytes' ? ok(decoded.bytes) : err(parseError(path, 'base64 text', input));
  },
  encode: (value) => JSON.stringify(toBase64(value)),
};

/**
 * An opaque payload (D24). Text is written as text so stored history stays
 * searchable; anything that is not valid UTF-8 is written as base64.
 */
export const payload: Codec<Payload> = {
  shape: {
    kind: 'Fields',
    fields: [
      { name: 'mediaType', shape: { kind: 'String' }, presence: 'Required', description: '' },
      { name: 'text', shape: { kind: 'String' }, presence: 'Optional', description: '' },
      { name: 'base64', shape: { kind: 'String' }, presence: 'Optional', description: '' },
    ],
  },
  read: (input, path) => {
    if (!isRecord(input)) return err(parseError(path, 'a payload', input));
    // As in `fields`, a field it does not have is a parse error.
    for (const key of Object.keys(input)) {
      if (key !== 'mediaType' && key !== 'text' && key !== 'base64') return err(parseError(`${path}.${key}`, 'no such field', input[key]));
    }
    const media = input['mediaType'];
    if (typeof media !== 'string') return err(parseError(`${path}.mediaType`, 'a media type', media));
    const mediaType = MediaType.parse(media);
    if (!mediaType.ok) return err(parseError(`${path}.mediaType`, mediaType.error.expected, media));
    const text = input['text'];
    const base64 = input['base64'];
    if (typeof text === 'string' && base64 === undefined) {
      return ok({ mediaType: mediaType.value, bytes: utf8Encode(text) });
    }
    if (typeof base64 === 'string' && text === undefined) {
      const decoded = fromBase64(base64);
      if (decoded.kind === 'NotBase64') return err(parseError(`${path}.base64`, 'base64 text', base64));
      return ok({ mediaType: mediaType.value, bytes: decoded.bytes });
    }
    return err(parseError(path, 'exactly one of "text" and "base64"', input));
  },
  encode: (value) => {
    const decoded = utf8Decode(value.bytes);
    const body =
      decoded.kind === 'Text'
        ? `"text":${JSON.stringify(decoded.text)}`
        : `"base64":${JSON.stringify(toBase64(value.bytes))}`;
    return `{"mediaType":${JSON.stringify(value.mediaType)},${body}}`;
  },
};
