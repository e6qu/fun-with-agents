import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId, textPayload } from '@fwa/core';
import type { Option, Payload, TypeShape } from '@fwa/core';
import {
  MAX_JSON_DEPTH,
  boolean,
  brandedText,
  conformsTo,
  deferred,
  fields,
  integer,
  list,
  literal,
  nonEmptyList,
  number,
  oneOf,
  optional,
  parseJson,
  parseJsonSchema,
  payload,
  string,
  tagged,
  toJsonSchema,
  withDefault,
  wire,
} from '../src/index.ts';
import type { Codec } from '../src/index.ts';

type Shape =
  | { readonly kind: 'Circle'; readonly radius: number; readonly label: Option<string> }
  | { readonly kind: 'Group'; readonly owner: ActorId; readonly members: readonly Shape[]; readonly data: Payload };

const shape: Codec<Shape> = tagged<Shape, 'kind'>('kind', {
  Circle: { radius: integer, label: optional(string) },
  Group: { owner: brandedText(ActorId), members: list({ shape: { kind: 'Unknown' }, read: (i, p) => shape.read(i, p), encode: (v) => shape.encode(v) }), data: payload },
});

test('encoding then parsing returns the original value', () => {
  const owner = ActorId.parse('main.1');
  assert.ok(owner.ok);
  const value: Shape = {
    kind: 'Group',
    owner: owner.value,
    members: [
      { kind: 'Circle', radius: 2, label: { kind: 'None' } },
      { kind: 'Circle', radius: 3, label: { kind: 'Some', value: 'x "quoted"' } },
    ],
    data: textPayload('héllo'),
  };
  const parsed = parseJson(shape, shape.encode(value));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, value);
});

test('binary payloads survive as base64', () => {
  const value: Payload = { ...textPayload(''), bytes: Uint8Array.from([0xff, 0xfe, 0x00, 0x80]) };
  const text = payload.encode(value);
  assert.match(text, /"base64"/);
  const parsed = parseJson(payload, text);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, value);
});

test('3.8: a deferred codec is built once, at its first use, and its shape is the built one', () => {
  let built = 0;
  const point = deferred(() => {
    built += 1;
    return fields<{ readonly x: number }>({ x: integer });
  });
  assert.equal(built, 0);
  assert.deepEqual(parseJson(point, '{"x":1}'), { ok: true, value: { x: 1 } });
  assert.equal(point.encode({ x: 2 }), '{"x":2}');
  assert.equal(point.shape.kind, 'Fields');
  assert.equal(built, 1);
  const broken = deferred<number>(() => {
    throw new Error('this codec cannot be built');
  });
  assert.throws(() => broken.read(1, '$'), /cannot be built/);
});

test('3.8: a shape is described when asked for, the same each time, and as the codec was written', () => {
  type Item = { readonly kind: 'Note'; readonly text: string } | { readonly kind: 'Tick' };
  type Outer = { readonly mode: 'on' | 'off'; readonly tags: readonly string[]; readonly count: Option<number>; readonly ratio: number; readonly items: readonly [Item, ...Item[]]; readonly fixed: 'x' };
  const codec = fields<Outer>(
    {
      mode: oneOf(['on', 'off']),
      tags: list(string),
      count: optional(integer),
      ratio: withDefault(number, 1),
      items: nonEmptyList(tagged<Item, 'kind'>('kind', { Note: { text: string }, Tick: {} })),
      fixed: literal('x'),
    },
    { mode: 'Whether it runs.' },
  );
  const tag = (value: string) => ({ name: 'kind', shape: { kind: 'Literal', value }, presence: 'Required', description: '' });
  const expected = {
    kind: 'Fields',
    fields: [
      { name: 'mode', shape: { kind: 'Union', options: [{ kind: 'Literal', value: 'on' }, { kind: 'Literal', value: 'off' }] }, presence: 'Required', description: 'Whether it runs.' },
      { name: 'tags', shape: { kind: 'List', item: { kind: 'String' } }, presence: 'Required', description: '' },
      { name: 'count', shape: { kind: 'Integer' }, presence: 'Optional', description: '' },
      { name: 'ratio', shape: { kind: 'Number' }, presence: 'Optional', description: '' },
      {
        name: 'items',
        shape: {
          kind: 'List',
          item: {
            kind: 'Union',
            options: [
              { kind: 'Fields', fields: [tag('Note'), { name: 'text', shape: { kind: 'String' }, presence: 'Required', description: '' }] },
              { kind: 'Fields', fields: [tag('Tick')] },
            ],
          },
        },
        presence: 'Required',
        description: '',
      },
      { name: 'fixed', shape: { kind: 'Literal', value: 'x' }, presence: 'Required', description: '' },
    ],
  };
  assert.deepEqual(codec.shape, expected);
  assert.deepEqual(codec.shape, codec.shape);
  assert.notEqual(codec.shape, codec.shape, 'a shape is not kept between asks');
});

test('malformed input yields a typed error naming the path', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['{"kind":"Circle","radius":"2"}', '$.radius'],
    ['{"kind":"Circle"}', '$.radius'],
    ['{"kind":"Square"}', '$.kind'],
    ['{"kind":"Circle","radius":1,"extra":true}', '$.extra'],
    ['{"kind":"Group","owner":"bad id!","members":[],"data":{"mediaType":"text/plain","text":""}}', '$.owner'],
    ['{"kind":"Group","owner":"a","members":[{"kind":"Circle","radius":1.5}],"data":{"mediaType":"text/plain","text":""}}', '$.members[0].radius'],
    // A payload, like any structure, has no field it does not declare.
    ['{"kind":"Group","owner":"a","members":[],"data":{"mediaType":"text/plain","text":"","note":1}}', '$.data.note'],
    ['not json', '$'],
  ];
  for (const [text, path] of cases) {
    const parsed = parseJson(shape, text);
    assert.equal(parsed.ok, false, text);
    if (!parsed.ok) assert.equal(parsed.error.path, path, text);
  }
});

test('schema text is generated from the codec and parses back to the same shape', () => {
  const codec = fields<{ readonly name: string; readonly tags: readonly string[]; readonly on: Option<boolean> }>(
    { name: string, tags: list(string), on: optional(boolean) },
    { name: 'the name' },
  );
  const schema = toJsonSchema(codec.shape);
  assert.equal(
    schema,
    '{"type":"object","properties":{"name":{"description":"the name","type":"string"},"tags":{"type":"array","items":{"type":"string"}},"on":{"type":"boolean"}},"required":["name","tags"],"additionalProperties":false}',
  );
  const parsed = parseJsonSchema(schema);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, codec.shape);
});

test('19.3: an integer stays an integer through the schema, and a fraction does not conform to it', () => {
  const codec = fields<{ readonly count: number; readonly ratio: number }>({ count: integer, ratio: number });
  const schema = toJsonSchema(codec.shape);
  assert.equal(schema, '{"type":"object","properties":{"count":{"type":"integer"},"ratio":{"type":"number"}},"required":["count","ratio"],"additionalProperties":false}');
  const parsed = parseJsonSchema(schema);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, codec.shape);
  assert.ok(conformsTo(codec.shape, '{"count":2,"ratio":1.5}').ok);
  assert.deepEqual(conformsTo(codec.shape, '{"count":1.5,"ratio":1}'), { ok: false, error: { path: '$.count', expected: 'an integer', found: 'number 1.5' } });
});

test('19.3, MA9: a required field that its schema lets be null conforms when null, and a field the value only inherits is not there', () => {
  // As a Python server's `Optional[str]` without a default is written: required, and any of a string or null.
  const parsed = parseJsonSchema(
    '{"type":"object","properties":{"note":{"anyOf":[{"type":"string"},{"type":"null"}]},"name":{"type":"string"},"constructor":{"type":"string"}},"required":["note","name"]}',
  );
  assert.ok(parsed.ok);
  assert.ok(conformsTo(parsed.value, '{"note":null,"name":"a"}').ok);
  assert.ok(conformsTo(parsed.value, '{"note":"n","name":"a","constructor":"c"}').ok);
  // A required field whose shape does not take null does not conform with null, nor with nothing.
  assert.deepEqual(conformsTo(parsed.value, '{"note":null,"name":null}'), { ok: false, error: { path: '$.name', expected: 'text', found: 'null' } });
  assert.deepEqual(conformsTo(parsed.value, '{"note":null}'), { ok: false, error: { path: '$.name', expected: 'a value', found: 'nothing' } });
  // An optional field may be null, and one the object only inherits (`constructor`) is absent, not a function.
  assert.ok(conformsTo(parsed.value, '{"note":"n","name":"a"}').ok);
  const required = parseJsonSchema('{"type":"object","properties":{"toString":{"type":"string"}},"required":["toString"]}');
  assert.ok(required.ok);
  assert.deepEqual(conformsTo(required.value, '{}'), { ok: false, error: { path: '$.toString', expected: 'a value', found: 'nothing' } });
});

test('third-party schema constructs outside the closed union become Unknown', () => {
  const parsed = parseJsonSchema('{"type":"object","properties":{"x":{"$ref":"#/defs/x"},"y":{"type":["string","null"]}}}');
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, {
    kind: 'Fields',
    fields: [
      { name: 'x', shape: { kind: 'Unknown' }, presence: 'Optional', description: '' },
      { name: 'y', shape: { kind: 'String' }, presence: 'Optional', description: '' },
    ],
  });
});

test('19.3: a nested free-form object stays open instead of being written back as a closed empty one', () => {
  const parsed = parseJsonSchema(
    '{"type":"object","properties":{"headers":{"type":"object","additionalProperties":{"type":"string"}},"extra":{"type":"object"},"none":{"type":"object","additionalProperties":false}}}',
  );
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, {
    kind: 'Fields',
    fields: [
      { name: 'headers', shape: { kind: 'Unknown' }, presence: 'Optional', description: '' },
      { name: 'extra', shape: { kind: 'Unknown' }, presence: 'Optional', description: '' },
      { name: 'none', shape: { kind: 'Fields', fields: [] }, presence: 'Optional', description: '' },
    ],
  });
  assert.deepEqual(JSON.parse(toJsonSchema(parsed.value)).properties.headers, {});
  // The root stays a structure: a tool's input must be one (T5).
  const root = parseJsonSchema('{"type":"object"}');
  assert.deepEqual(root.ok ? root.value : root.error, { kind: 'Fields', fields: [] });
});

test('19.3: a described field of any shape is written as well-formed JSON Schema, the unknown shape included', () => {
  const text = toJsonSchema({
    kind: 'Fields',
    fields: [
      { name: 'input', shape: { kind: 'Unknown' }, presence: 'Required', description: 'The arguments, as the tool says.' },
      { name: 'mode', shape: { kind: 'Union', options: [{ kind: 'Literal', value: 'a' }, { kind: 'Literal', value: 'b' }] }, presence: 'Optional', description: 'Which one.' },
    ],
  });
  assert.deepEqual(JSON.parse(text), {
    type: 'object',
    properties: { input: { description: 'The arguments, as the tool says.' }, mode: { description: 'Which one.', type: 'string', enum: ['a', 'b'] } },
    required: ['input'],
    additionalProperties: false,
  });
});

test('D23: JSON nested deeper than the limit is a typed error at the root, not a stack overflow in a recursive codec', () => {
  // Found by fuzzing: a type shape of a few thousand nested lists ran the recursive codec out of stack.
  const lists = (levels: number): string => `${'{"kind":"List","item":'.repeat(levels)}{"kind":"String"}${'}'.repeat(levels)}`;
  const deep = parseJson(wire.typeShape, lists(5000));
  assert.deepEqual(deep.ok ? deep.value : deep.error, { path: '$', expected: `JSON nested at most ${MAX_JSON_DEPTH} deep`, found: 'deeper nesting' });
  assert.equal(parseJson(wire.typeShape, lists(MAX_JSON_DEPTH - 1)).ok, true, 'the limit itself is allowed');
  assert.equal(parseJson(wire.typeShape, lists(MAX_JSON_DEPTH)).ok, false);
  // Brackets inside text are not nesting.
  const text = parseJson(string, JSON.stringify(`${'['.repeat(10_000)}"\\`));
  assert.equal(text.ok, true);
});

test('19.3: a schema naming a type twice at every level is read in time linear in its size, as one option per type', () => {
  // Found by fuzzing: each type in a list read the whole schema again, so 681 bytes of nested lists took eight seconds.
  let text = '{"type":"string"}';
  for (let level = 0; level < 12; level++) text = `{"type":["array","array","array","array","array","array","array","array"],"items":${text}}`;
  const started = performance.now();
  const parsed = parseJsonSchema(text);
  assert.ok(performance.now() - started < 1000);
  let expected: TypeShape = { kind: 'String' };
  for (let level = 0; level < 12; level++) expected = { kind: 'List', item: expected };
  assert.deepEqual(parsed.ok ? parsed.value : parsed.error, expected);
});

test('19.3: a field named __proto__ is written to schema text and read back', () => {
  // Found by fuzzing: assigned by name, the field set the prototype of the properties and was left out of the text.
  const shape: TypeShape = { kind: 'Fields', fields: [{ name: '__proto__', shape: { kind: 'String' }, presence: 'Required', description: '' }] };
  const text = toJsonSchema(shape);
  assert.deepEqual(JSON.parse(text), { type: 'object', properties: JSON.parse('{"__proto__":{"type":"string"}}'), required: ['__proto__'], additionalProperties: false });
  const parsed = parseJsonSchema(text);
  assert.deepEqual(parsed.ok ? parsed.value : parsed.error, shape);
});
