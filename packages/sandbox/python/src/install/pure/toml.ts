// A reader of TOML 1.0, for `pyproject.toml` (an editable install reads the
// project's name, version and build configuration from it). Written here
// rather than taken as a dependency: it is a few hundred lines, and only
// reading is needed. Pure. Dates and times are kept as their text.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';

export type TomlValue =
  | { readonly kind: 'String'; readonly value: string }
  | { readonly kind: 'Integer' | 'Float'; readonly value: number }
  | { readonly kind: 'Boolean'; readonly value: boolean }
  | { readonly kind: 'DateTime'; readonly text: string }
  | { readonly kind: 'Array'; readonly items: TomlValue[] }
  | TomlTable;

export interface TomlTable {
  readonly kind: 'Table';
  readonly entries: Map<string, TomlValue>;
  /** How the table came to be: a `[header]`, a dotted key, inline, or as the parent of one of those. */
  origin: 'Header' | 'Dotted' | 'Inline' | 'Implicit';
}

class TomlError {
  readonly message: string;
  constructor(message: string) {
    this.message = message;
  }
}

function table(origin: TomlTable['origin']): TomlTable {
  return { kind: 'Table', entries: new Map(), origin };
}

const BARE_KEY = /^[A-Za-z0-9_-]+/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)/;
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['b', '\b'],
  ['t', '\t'],
  ['n', '\n'],
  ['f', '\f'],
  ['r', '\r'],
  ['"', '"'],
  ['\\', '\\'],
  ['e', '\u001b'],
]);

const DEEPEST_NESTING = 128;

class Reader {
  readonly #text: string;
  #at = 0;
  #depth = 0;

  constructor(text: string) {
    this.#text = text.replace(/\r\n/g, '\n');
  }

  fail(message: string): never {
    const line = this.#text.slice(0, this.#at).split('\n').length;
    throw new TomlError(`line ${line}: ${message}`);
  }

  #peek(offset = 0): string {
    return this.#text[this.#at + offset] ?? '';
  }

  #startsWith(text: string): boolean {
    return this.#text.startsWith(text, this.#at);
  }

  #spaces(): void {
    while (this.#peek() === ' ' || this.#peek() === '\t') this.#at += 1;
  }

  #comment(): void {
    if (this.#peek() !== '#') return;
    while (this.#at < this.#text.length && this.#peek() !== '\n') this.#at += 1;
  }

  /** White space, comments and newlines, as between the items of an array. */
  #blank(): void {
    for (;;) {
      this.#spaces();
      this.#comment();
      if (this.#peek() !== '\n') return;
      this.#at += 1;
    }
  }

  #endOfLine(): void {
    this.#spaces();
    this.#comment();
    if (this.#at >= this.#text.length) return;
    if (this.#peek() !== '\n') this.fail(`unexpected "${this.#peek()}" after a value`);
    this.#at += 1;
  }

  document(): TomlTable {
    const root = table('Header');
    let current = root;
    for (;;) {
      this.#blank();
      if (this.#at >= this.#text.length) return root;
      if (this.#startsWith('[[')) {
        this.#at += 2;
        const keys = this.#keys();
        if (!this.#startsWith(']]')) this.fail('"]]" was expected');
        this.#at += 2;
        current = this.#arrayTable(root, keys);
      } else if (this.#peek() === '[') {
        this.#at += 1;
        const keys = this.#keys();
        if (this.#peek() !== ']') this.fail('"]" was expected');
        this.#at += 1;
        current = this.#headerTable(root, keys);
      } else {
        this.#pair(current);
      }
      this.#endOfLine();
    }
  }

  #descend(from: TomlTable, keys: readonly string[], origin: TomlTable['origin']): TomlTable {
    let at = from;
    for (const key of keys) {
      const found = at.entries.get(key);
      if (found === undefined) {
        const made = table(origin);
        at.entries.set(key, made);
        at = made;
      } else if (found.kind === 'Table') {
        if (found.origin === 'Inline') this.fail(`${key} is an inline table, which cannot be extended`);
        at = found;
      } else if (found.kind === 'Array' && found.items.length > 0 && found.items[found.items.length - 1]?.kind === 'Table') {
        const last = found.items[found.items.length - 1];
        if (last?.kind !== 'Table') this.fail(`${key} is not a table`);
        at = last;
      } else {
        this.fail(`${key} is already a value, not a table`);
      }
    }
    return at;
  }

  #headerTable(root: TomlTable, keys: readonly string[]): TomlTable {
    const parent = this.#descend(root, keys.slice(0, -1), 'Implicit');
    const last = keys[keys.length - 1] ?? '';
    const found = parent.entries.get(last);
    if (found === undefined) {
      const made = table('Header');
      parent.entries.set(last, made);
      return made;
    }
    if (found.kind === 'Table' && found.origin === 'Implicit') {
      found.origin = 'Header';
      return found;
    }
    return this.fail(`the table [${keys.join('.')}] is defined twice`);
  }

  #arrayTable(root: TomlTable, keys: readonly string[]): TomlTable {
    const parent = this.#descend(root, keys.slice(0, -1), 'Implicit');
    const last = keys[keys.length - 1] ?? '';
    const found = parent.entries.get(last);
    const made = table('Header');
    if (found === undefined) {
      parent.entries.set(last, { kind: 'Array', items: [made] });
    } else if (found.kind === 'Array') {
      found.items.push(made);
    } else {
      this.fail(`[[${keys.join('.')}]] names something that is not an array of tables`);
    }
    return made;
  }

  #pair(into: TomlTable): void {
    const keys = this.#keys();
    this.#spaces();
    if (this.#peek() !== '=') this.fail('"=" was expected after a key');
    this.#at += 1;
    this.#spaces();
    const value = this.#value();
    const parent = this.#descend(into, keys.slice(0, -1), 'Dotted');
    const last = keys[keys.length - 1] ?? '';
    if (parent.entries.has(last)) this.fail(`the key ${keys.join('.')} is defined twice`);
    parent.entries.set(last, value);
  }

  #keys(): string[] {
    const keys: string[] = [];
    for (;;) {
      this.#spaces();
      keys.push(this.#key());
      this.#spaces();
      if (this.#peek() !== '.') return keys;
      this.#at += 1;
    }
  }

  #key(): string {
    if (this.#peek() === '"') return this.#basicString();
    if (this.#peek() === "'") return this.#literalString();
    const bare = BARE_KEY.exec(this.#text.slice(this.#at, this.#at + 256));
    if (bare === null) return this.fail('a key was expected');
    this.#at += bare[0].length;
    return bare[0];
  }

  #value(): TomlValue {
    if (this.#startsWith('"""')) return { kind: 'String', value: this.#multilineBasic() };
    if (this.#startsWith("'''")) return { kind: 'String', value: this.#multilineLiteral() };
    if (this.#peek() === '"') return { kind: 'String', value: this.#basicString() };
    if (this.#peek() === "'") return { kind: 'String', value: this.#literalString() };
    if (this.#peek() === '[' || this.#peek() === '{') {
      if (this.#depth === DEEPEST_NESTING) this.fail(`arrays and inline tables are nested more than ${String(DEEPEST_NESTING)} deep`);
      this.#depth += 1;
      const nested = this.#peek() === '[' ? this.#array() : this.#inlineTable();
      this.#depth -= 1;
      return nested;
    }
    if (this.#startsWith('true')) {
      this.#at += 4;
      return { kind: 'Boolean', value: true };
    }
    if (this.#startsWith('false')) {
      this.#at += 5;
      return { kind: 'Boolean', value: false };
    }
    const rest = this.#text.slice(this.#at, this.#at + 64);
    const date = DATE_TIME.exec(rest);
    if (date !== null) {
      this.#at += (date[0] ?? '').length;
      return { kind: 'DateTime', text: date[0] ?? '' };
    }
    return this.#number();
  }

  #number(): TomlValue {
    const word = /^[+-]?[A-Za-z0-9_.+-]+/.exec(this.#text.slice(this.#at, this.#at + 128));
    if (word === null) return this.fail('a value was expected');
    const text = word[0];
    this.#at += text.length;
    const special = /^([+-])?(inf|nan)$/.exec(text);
    if (special !== null) return { kind: 'Float', value: special[2] === 'nan' ? NaN : special[1] === '-' ? -Infinity : Infinity };
    const radix = /^0([xob])([0-9A-Fa-f_]+)$/.exec(text);
    if (radix !== null) {
      const base = radix[1] === 'x' ? 16 : radix[1] === 'o' ? 8 : 2;
      return { kind: 'Integer', value: parseInt((radix[2] ?? '').replace(/_/g, ''), base) };
    }
    if (/^[+-]?(0|[1-9](_?\d)*)$/.test(text)) return { kind: 'Integer', value: Number(text.replace(/_/g, '')) };
    if (/^[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?$/.test(text)) return { kind: 'Float', value: Number(text.replace(/_/g, '')) };
    return this.fail(`"${text}" is not a value`);
  }

  #array(): TomlValue {
    this.#at += 1;
    const items: TomlValue[] = [];
    for (;;) {
      this.#blank();
      if (this.#peek() === ']') {
        this.#at += 1;
        return { kind: 'Array', items };
      }
      items.push(this.#value());
      this.#blank();
      if (this.#peek() === ',') {
        this.#at += 1;
        continue;
      }
      if (this.#peek() !== ']') this.fail('"," or "]" was expected in an array');
    }
  }

  #inlineTable(): TomlValue {
    this.#at += 1;
    const made = table('Inline');
    this.#spaces();
    if (this.#peek() === '}') {
      this.#at += 1;
      return made;
    }
    for (;;) {
      this.#spaces();
      // Dotted keys inside are tables of their own, which the inline one owns.
      const keys = this.#keys();
      this.#spaces();
      if (this.#peek() !== '=') this.fail('"=" was expected in an inline table');
      this.#at += 1;
      this.#spaces();
      const value = this.#value();
      const parent = this.#descend(made, keys.slice(0, -1), 'Dotted');
      const last = keys[keys.length - 1] ?? '';
      if (parent.entries.has(last)) this.fail(`the key ${keys.join('.')} is defined twice`);
      parent.entries.set(last, value);
      this.#spaces();
      if (this.#peek() === ',') {
        this.#at += 1;
        continue;
      }
      if (this.#peek() !== '}') this.fail('"," or "}" was expected in an inline table');
      this.#at += 1;
      return made;
    }
  }

  #escape(): string {
    const kind = this.#peek(1);
    const simple = ESCAPES.get(kind);
    if (simple !== undefined) {
      this.#at += 2;
      return simple;
    }
    const length = kind === 'u' ? 4 : kind === 'U' ? 8 : kind === 'x' ? 2 : 0;
    const digits = this.#text.slice(this.#at + 2, this.#at + 2 + length);
    if (length === 0 || !/^[0-9A-Fa-f]+$/.test(digits) || digits.length !== length) this.fail(`"\\${kind}" is not an escape`);
    this.#at += 2 + length;
    return String.fromCodePoint(parseInt(digits, 16));
  }

  #basicString(): string {
    this.#at += 1;
    let out = '';
    for (;;) {
      const char = this.#peek();
      if (char === '' || char === '\n') this.fail('an unterminated string');
      if (char === '"') {
        this.#at += 1;
        return out;
      }
      if (char === '\\') {
        out += this.#escape();
        continue;
      }
      out += char;
      this.#at += 1;
    }
  }

  #literalString(): string {
    const end = this.#text.indexOf("'", this.#at + 1);
    const newline = this.#text.indexOf('\n', this.#at + 1);
    if (end < 0 || (newline >= 0 && newline < end)) this.fail('an unterminated string');
    const value = this.#text.slice(this.#at + 1, end);
    this.#at = end + 1;
    return value;
  }

  #multilineBasic(): string {
    this.#at += 3;
    if (this.#peek() === '\n') this.#at += 1;
    let out = '';
    for (;;) {
      if (this.#at >= this.#text.length) this.fail('an unterminated string');
      if (this.#startsWith('"""')) {
        // Up to two quotes just before the closing three belong to the string.
        let quotes = 3;
        while (this.#peek(quotes) === '"' && quotes < 5) quotes += 1;
        out += '"'.repeat(quotes - 3);
        this.#at += quotes;
        return out;
      }
      const char = this.#peek();
      if (char === '\\') {
        // A backslash at the end of a line removes the newline and the white space after it.
        if (/^\\[ \t]*\n/.test(this.#text.slice(this.#at, this.#at + 64))) {
          this.#at += 1;
          while (/[ \t\n]/.test(this.#peek())) this.#at += 1;
          continue;
        }
        out += this.#escape();
        continue;
      }
      out += char;
      this.#at += 1;
    }
  }

  #multilineLiteral(): string {
    this.#at += 3;
    if (this.#peek() === '\n') this.#at += 1;
    const end = this.#text.indexOf("'''", this.#at);
    if (end < 0) this.fail('an unterminated string');
    let close = end;
    while (this.#text[close + 3] === "'" && close < end + 2) close += 1;
    const value = this.#text.slice(this.#at, close);
    this.#at = close + 3;
    return value;
  }
}

/** Parses a TOML document into its root table. */
export function parseToml(text: string): Result<TomlTable, string> {
  try {
    return ok(new Reader(text).document());
  } catch (cause) {
    if (cause instanceof TomlError) return err(cause.message);
    throw cause;
  }
}

/** The value at a dotted path of tables, if there is one. */
export function tomlAt(root: TomlTable, path: readonly string[]): TomlValue | undefined {
  let at: TomlValue = root;
  for (const key of path) {
    if (at.kind !== 'Table') return undefined;
    const next = at.entries.get(key);
    if (next === undefined) return undefined;
    at = next;
  }
  return at;
}

export function tomlString(root: TomlTable, path: readonly string[]): string | undefined {
  const value = tomlAt(root, path);
  return value?.kind === 'String' ? value.value : undefined;
}

/** The strings of an array of strings; undefined when it is not one. */
export function tomlStrings(root: TomlTable, path: readonly string[]): readonly string[] | undefined {
  const value = tomlAt(root, path);
  if (value?.kind !== 'Array') return undefined;
  const out: string[] = [];
  for (const item of value.items) {
    if (item.kind !== 'String') return undefined;
    out.push(item.value);
  }
  return out;
}
