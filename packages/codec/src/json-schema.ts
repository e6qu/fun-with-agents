// JSON Schema is an output and an input at the edge, never a type (19.3).
// `toJsonSchema` writes schema text from a TypeShape, for vendor tool
// definitions and the self-manifest. `parseJsonSchema` turns third-party schema
// text into a TypeShape.

import { err, isNonEmpty, ok } from '@fwa/core';
import type { FieldShape, Result, TypeShape } from '@fwa/core';
import { parseError } from './codec.ts';
import type { ParseError } from './codec.ts';

export function toJsonSchema(shape: TypeShape): string {
  switch (shape.kind) {
    case 'String':
      return '{"type":"string"}';
    case 'Number':
      return '{"type":"number"}';
    case 'Boolean':
      return '{"type":"boolean"}';
    case 'Literal':
      return `{"type":"string","const":${JSON.stringify(shape.value)}}`;
    case 'List':
      return `{"type":"array","items":${toJsonSchema(shape.item)}}`;
    case 'Fields': {
      const properties = shape.fields.map((field) => `${JSON.stringify(field.name)}:${describeField(field)}`);
      const required = shape.fields.filter((f) => f.presence === 'Required').map((f) => JSON.stringify(f.name));
      return `{"type":"object","properties":{${properties.join(',')}},"required":[${required.join(',')}],"additionalProperties":false}`;
    }
    case 'Union': {
      const literals = shape.options.every((option) => option.kind === 'Literal');
      if (literals) {
        const values = shape.options.map((option) => (option.kind === 'Literal' ? JSON.stringify(option.value) : '""'));
        return `{"type":"string","enum":[${values.join(',')}]}`;
      }
      return `{"anyOf":[${shape.options.map(toJsonSchema).join(',')}]}`;
    }
    case 'Unknown':
      return '{}';
  }
}

function describeField(field: FieldShape): string {
  const schema = toJsonSchema(field.shape);
  if (field.description === '') return schema;
  return `{"description":${JSON.stringify(field.description)},${schema.slice(1)}`;
}

function isRecord(input: unknown): input is { readonly [key: string]: unknown } {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

/** Parses JSON Schema text into a TypeShape. Constructs outside the closed union become `Unknown`, explicitly. */
export function parseJsonSchema(text: string): Result<TypeShape, ParseError> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return err({ path: '$', expected: 'JSON text', found: cause instanceof Error ? cause.message : 'malformed text' });
  }
  return readSchema(raw, '$', 0);
}

function readSchema(input: unknown, path: string, depth: number): Result<TypeShape, ParseError> {
  if (depth > 32) return err(parseError(path, 'a schema nested at most 32 levels', 'deeper nesting'));
  if (input === true) return ok({ kind: 'Unknown' });
  if (!isRecord(input)) return err(parseError(path, 'a schema', input));

  const constant = input['const'];
  if (typeof constant === 'string') return ok({ kind: 'Literal', value: constant });

  const enumeration = input['enum'];
  if (Array.isArray(enumeration)) {
    const options: TypeShape[] = [];
    for (const value of enumeration) {
      if (typeof value !== 'string') return ok({ kind: 'Unknown' });
      options.push({ kind: 'Literal', value });
    }
    return isNonEmpty(options) ? ok({ kind: 'Union', options }) : ok({ kind: 'Unknown' });
  }

  const alternatives = input['anyOf'] ?? input['oneOf'];
  if (Array.isArray(alternatives)) {
    const options: TypeShape[] = [];
    for (let i = 0; i < alternatives.length; i++) {
      const parsed = readSchema(alternatives[i], `${path}.anyOf[${i}]`, depth + 1);
      if (!parsed.ok) return parsed;
      options.push(parsed.value);
    }
    return isNonEmpty(options) ? ok({ kind: 'Union', options }) : ok({ kind: 'Unknown' });
  }

  const type = input['type'];
  if (Array.isArray(type)) {
    const options: TypeShape[] = [];
    for (const one of type) {
      if (one === 'null') continue;
      const parsed = readSchema({ ...input, type: one }, path, depth + 1);
      if (!parsed.ok) return parsed;
      options.push(parsed.value);
    }
    return isNonEmpty(options) ? ok(options.length === 1 ? options[0] : { kind: 'Union', options }) : ok({ kind: 'Unknown' });
  }
  switch (type) {
    case 'string':
      return ok({ kind: 'String' });
    case 'number':
    case 'integer':
      return ok({ kind: 'Number' });
    case 'boolean':
      return ok({ kind: 'Boolean' });
    case 'array': {
      const items = input['items'];
      if (items === undefined) return ok({ kind: 'List', item: { kind: 'Unknown' } });
      const item = readSchema(items, `${path}.items`, depth + 1);
      return item.ok ? ok({ kind: 'List', item: item.value }) : item;
    }
    case 'object': {
      const properties = input['properties'];
      if (properties === undefined) return ok({ kind: 'Fields', fields: [] });
      if (!isRecord(properties)) return err(parseError(`${path}.properties`, 'a structure of schemas', properties));
      const requiredRaw = input['required'];
      const required = new Set<string>();
      if (Array.isArray(requiredRaw)) for (const name of requiredRaw) if (typeof name === 'string') required.add(name);
      const out: FieldShape[] = [];
      for (const name in properties) {
        const property = properties[name];
        const parsed = readSchema(property, `${path}.properties.${name}`, depth + 1);
        if (!parsed.ok) return parsed;
        const description = isRecord(property) && typeof property['description'] === 'string' ? property['description'] : '';
        out.push({ name, shape: parsed.value, presence: required.has(name) ? 'Required' : 'Optional', description });
      }
      return ok({ kind: 'Fields', fields: out });
    }
    default:
      return ok({ kind: 'Unknown' });
  }
}
