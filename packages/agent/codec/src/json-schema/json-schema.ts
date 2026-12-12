// JSON Schema is an output and an input at the edge, never a type (19.3).
// `toJsonSchema` writes schema text from a TypeShape, for vendor tool
// definitions and the self-manifest. `parseJsonSchema` turns third-party schema
// text into a TypeShape.

import { err, isNonEmpty, ok } from '@fwa/core';
import type { FieldShape, Result, TypeShape } from '@fwa/core';
import { parseError } from '../combinators/codec.ts';
import type { ParseError } from '../combinators/codec.ts';

export function toJsonSchema(shape: TypeShape): string {
  // Built as a value and written once, so the text is always well-formed JSON.
  return JSON.stringify(schemaOf(shape));
}

type Schema = { readonly [key: string]: unknown };

function schemaOf(shape: TypeShape): Schema {
  switch (shape.kind) {
    case 'String':
      return { type: 'string' };
    case 'Number':
      return { type: 'number' };
    case 'Integer':
      return { type: 'integer' };
    case 'Boolean':
      return { type: 'boolean' };
    case 'Literal':
      return { type: 'string', const: shape.value };
    case 'List':
      return { type: 'array', items: schemaOf(shape.item) };
    case 'Fields': {
      // Built from entries, so that a field named `__proto__` is a property and not the object's prototype.
      const properties = Object.fromEntries(shape.fields.map((field) => [field.name, describeField(field)]));
      const required = shape.fields.filter((f) => f.presence === 'Required').map((f) => f.name);
      return { type: 'object', properties, required, additionalProperties: false };
    }
    case 'Union': {
      const literals = shape.options.flatMap((option) => (option.kind === 'Literal' ? [option.value] : []));
      if (literals.length === shape.options.length) return { type: 'string', enum: literals };
      return { anyOf: shape.options.map(schemaOf) };
    }
    case 'Unknown':
      return {};
  }
}

function describeField(field: FieldShape): Schema {
  const schema = schemaOf(field.shape);
  return field.description === '' ? schema : { description: field.description, ...schema };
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
    // Each type once: the schema is read again for each, and a type named twice at every level of a nested
    // schema made that work grow exponentially with its depth.
    for (const one of new Set(type)) {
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
      return ok({ kind: 'Number' });
    case 'integer':
      return ok({ kind: 'Integer' });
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
      if (properties === undefined) {
        // An object with no properties is a free-form map unless it is closed. Below the root that is
        // `Unknown`: as `Fields []` it would be written back as a closed empty object. The root stays a
        // structure, which a tool's input must be.
        return path === '$' || input['additionalProperties'] === false ? ok({ kind: 'Fields', fields: [] }) : ok({ kind: 'Unknown' });
      }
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

/**
 * Checks JSON text against a shape (MA9: an output that does not parse to its
 * declared shape fails the node). A `String` shape accepts any text as it is.
 */
export function conformsTo(shape: TypeShape, text: string): Result<true, ParseError> {
  if (shape.kind === 'String' || shape.kind === 'Unknown') return ok(true);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err({ path: '$', expected: 'JSON text', found: text.length > 60 ? `${text.slice(0, 60)}…` : text });
  }
  return conforms(shape, raw, '$');
}

function conforms(shape: TypeShape, value: unknown, path: string): Result<true, ParseError> {
  switch (shape.kind) {
    case 'Unknown':
      return ok(true);
    case 'String':
      return typeof value === 'string' ? ok(true) : err(parseError(path, 'text', value));
    case 'Number':
      return typeof value === 'number' ? ok(true) : err(parseError(path, 'a number', value));
    case 'Integer':
      return typeof value === 'number' && Number.isInteger(value) ? ok(true) : err(parseError(path, 'an integer', value));
    case 'Boolean':
      return typeof value === 'boolean' ? ok(true) : err(parseError(path, 'true or false', value));
    case 'Literal':
      return value === shape.value ? ok(true) : err(parseError(path, `"${shape.value}"`, value));
    case 'List': {
      if (!Array.isArray(value)) return err(parseError(path, 'a list', value));
      for (let i = 0; i < value.length; i++) {
        const item = conforms(shape.item, value[i], `${path}[${i}]`);
        if (!item.ok) return item;
      }
      return ok(true);
    }
    case 'Fields': {
      if (!isRecord(value)) return err(parseError(path, 'a structure', value));
      // Fields not named are let through: a third-party schema read into this shape may be open, and the
      // shape does not record whether it was (a server's result may carry more than its schema lists).
      for (const field of shape.fields) {
        // Only the value's own fields: an inherited one, such as `constructor`, is not in the JSON.
        const present = Object.hasOwn(value, field.name) ? value[field.name] : undefined;
        if (present === undefined) {
          if (field.presence === 'Required') return err(parseError(`${path}.${field.name}`, 'a value', undefined));
          continue;
        }
        // An optional field may be null. A required one is null only where its shape allows it: a schema of
        // `anyOf: [{...}, {"type": "null"}]` reads as a union with `Unknown`, which takes null.
        if (present === null && field.presence === 'Optional') continue;
        const checked = conforms(field.shape, present, `${path}.${field.name}`);
        if (!checked.ok) return checked;
      }
      return ok(true);
    }
    case 'Union': {
      for (const option of shape.options) if (conforms(option, value, path).ok) return ok(true);
      return err(parseError(path, 'one of the declared alternatives', value));
    }
  }
}
