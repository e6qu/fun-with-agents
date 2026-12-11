// The HTTP headers a 2026-07-28 request carries besides its body: the method,
// the name it acts on, and tool arguments a server asked to see as headers
// (`x-mcp-header`). Intermediaries route on these without reading the body,
// and a server checks that they agree with it, so each value is the body's
// own value, encoded so that no argument can add a header line of its own.

import { readJson } from '@fwa/codec';
import { err, ok, toBase64, utf8Encode } from '@fwa/core';
import type { HttpHeader, Result } from '@fwa/core';

/** A tool argument a server asked to see as the header `Mcp-Param-{header}`. */
export interface ParamHeader {
  /** The chain of `properties` keys from the schema's root to the argument. */
  readonly path: readonly string[];
  readonly header: string;
  readonly type: 'string' | 'integer' | 'boolean';
}

const SENTINEL = /^=\?base64\?.*\?=$/s;

/**
 * A value as a header carries it: as it is when it is plain visible ASCII,
 * otherwise as `=?base64?…?=` of its UTF-8. A plain value that looks like the
 * encoded form is encoded too, so that the two cannot be confused.
 */
export function headerSafe(value: string): string {
  const plain = /^[\x20-\x7e]*$/.test(value) && value.trim() === value && !SENTINEL.test(value);
  return plain ? value : `=?base64?${toBase64(utf8Encode(value))}?=`;
}

// RFC 9110 token characters.
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// Keywords whose values are data, not schemas: a key spelled `x-mcp-header` inside them annotates nothing.
const DATA_KEYWORDS: ReadonlySet<string> = new Set(['default', 'examples', 'const', 'enum']);

type Bag = { readonly [key: string]: unknown };

function isBag(input: unknown): input is Bag {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function walk(node: unknown, path: readonly string[], reachable: boolean, found: ParamHeader[]): Result<true, string> {
  if (Array.isArray(node)) {
    for (const item of node) {
      const inner = walk(item, path, false, found);
      if (!inner.ok) return inner;
    }
    return ok(true);
  }
  if (!isBag(node)) return ok(true);
  const where = path.length === 0 ? 'the schema root' : `"${path.join('.')}"`;
  const declared = node['x-mcp-header'];
  if (declared !== undefined) {
    // Only a property reached through `properties` alone has one place in the arguments to read.
    if (!reachable || path.length === 0) return err(`x-mcp-header at ${where} is not on a property reached through "properties" alone`);
    if (typeof declared !== 'string' || !TOKEN.test(declared)) return err(`x-mcp-header at ${where} is not an HTTP header name token`);
    const type = node['type'];
    if (type !== 'string' && type !== 'integer' && type !== 'boolean') return err(`x-mcp-header at ${where} is on a property that is not a string, integer or boolean`);
    if (found.some((other) => other.header.toLowerCase() === declared.toLowerCase())) return err(`x-mcp-header "${declared}" is declared twice`);
    found.push({ path, header: declared, type });
  }
  for (const [key, value] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(key)) continue;
    if (key === 'properties' && isBag(value)) {
      for (const [name, property] of Object.entries(value)) {
        const inner = walk(property, [...path, name], reachable, found);
        if (!inner.ok) return inner;
      }
      continue;
    }
    const inner = walk(value, path, false, found);
    if (!inner.ok) return inner;
  }
  return ok(true);
}

/**
 * The arguments a tool's input schema asks to see as headers. A declaration
 * the protocol does not allow makes the whole tool unusable over HTTP: the
 * protocol says such a tool is left out of the list.
 */
export function paramHeaders(inputSchema: string): Result<readonly ParamHeader[], string> {
  // Read with the codecs' bound on nesting, which also bounds the walk's recursion.
  const schema = readJson(inputSchema);
  if (!schema.ok) return err(schema.error.expected === 'JSON text' ? 'the input schema is not JSON' : `the input schema is not ${schema.error.expected}`);
  const found: ParamHeader[] = [];
  const walked = walk(schema.value, [], true, found);
  return walked.ok ? ok(found) : walked;
}

/** The `Mcp-Param-*` headers of one call: an argument that is absent or null is left out. */
export function paramHeaderValues(declared: readonly ParamHeader[], argumentsJson: string): Result<readonly HttpHeader[], string> {
  if (declared.length === 0) return ok([]);
  let args: unknown;
  try {
    args = JSON.parse(argumentsJson);
  } catch {
    return err('the arguments are not JSON');
  }
  const headers: HttpHeader[] = [];
  for (const param of declared) {
    let value: unknown = args;
    for (const key of param.path) value = isBag(value) && Object.hasOwn(value, key) ? value[key] : undefined;
    if (value === undefined || value === null) continue;
    const name = `mcp-param-${param.header.toLowerCase()}`;
    const where = param.path.join('.');
    if (param.type === 'string') {
      if (typeof value !== 'string') return err(`argument "${where}" is mirrored into a header as text and is not text`);
      headers.push({ name, value: headerSafe(value) });
    } else if (param.type === 'integer') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return err(`argument "${where}" is mirrored into a header as an integer and is not a safe integer`);
      headers.push({ name, value: String(value) });
    } else {
      if (typeof value !== 'boolean') return err(`argument "${where}" is mirrored into a header as true or false and is neither`);
      headers.push({ name, value: value ? 'true' : 'false' });
    }
  }
  return ok(headers);
}
