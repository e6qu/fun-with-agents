// The front matter of a Markdown file (30.2): the `---` block that opens an
// Agent Skills `SKILL.md` or a prompt template, in the small part of YAML such
// blocks use. What is outside that part is refused with the line it is on,
// never guessed at:
//
//   key: plain text            key: "double quoted"       key: 'single quoted'
//   key: [a, "b", c]           key:                       key:
//   key: >   (or >-, |, |-)      - an item                  name: value
//     folded or literal lines    - another                  other: value
//
// Keys are at the start of a line; nested lines are indented. Values are text:
// `true` or `3` is the text "true" or "3". Blank lines and lines that start with
// `#` are skipped between keys.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import type { ParseError } from '../combinators/codec.ts';

export type FrontMatterValue =
  | { readonly kind: 'Text'; readonly text: string }
  | { readonly kind: 'List'; readonly items: readonly string[] }
  | { readonly kind: 'Map'; readonly entries: readonly (readonly [string, string])[] };

export interface FrontMatter {
  /** The keys in the order they are written. A key is never written twice. */
  readonly entries: readonly (readonly [string, FrontMatterValue])[];
}

/** A Markdown file split into its front matter, if it has any, and its body. */
export type WithFrontMatter = { readonly kind: 'NoFrontMatter'; readonly body: string } | { readonly kind: 'FrontMatter'; readonly matter: FrontMatter; readonly body: string };

const KEY = /^([A-Za-z][A-Za-z0-9_-]*):(?:[ \t]+(.*)|[ \t]*)$/;

function problem(line: number, expected: string, found: string): ParseError {
  return { path: `line ${line}`, expected, found: found.slice(0, 80) };
}

/** A scalar on one line: quoted, or plain with any ` #` comment taken off. */
function scalar(text: string, line: number): Result<string, ParseError> {
  const trimmed = text.trim();
  if (trimmed.startsWith('"')) {
    let out = '';
    for (let at = 1; at < trimmed.length; at++) {
      const char = trimmed[at] ?? '';
      if (char === '"') {
        if (trimmed.slice(at + 1).trim() !== '') return err(problem(line, 'nothing after the closing quote', trimmed));
        return ok(out);
      }
      if (char === '\\') {
        const next = trimmed[at + 1] ?? '';
        const escaped = next === 'n' ? '\n' : next === 't' ? '\t' : next === '"' || next === '\\' || next === '/' ? next : undefined;
        if (escaped === undefined) return err(problem(line, 'an escape of \\", \\\\, \\/, \\n or \\t', trimmed));
        out += escaped;
        at += 1;
        continue;
      }
      out += char;
    }
    return err(problem(line, 'a closing double quote', trimmed));
  }
  if (trimmed.startsWith("'")) {
    let out = '';
    for (let at = 1; at < trimmed.length; at++) {
      const char = trimmed[at] ?? '';
      if (char === "'") {
        if (trimmed[at + 1] === "'") {
          out += "'";
          at += 1;
          continue;
        }
        if (trimmed.slice(at + 1).trim() !== '') return err(problem(line, 'nothing after the closing quote', trimmed));
        return ok(out);
      }
      out += char;
    }
    return err(problem(line, 'a closing single quote', trimmed));
  }
  const comment = trimmed.search(/\s#/);
  const plain = (comment === -1 ? trimmed : trimmed.slice(0, comment)).trim();
  if (/^[&*!%@`|>{[]/.test(plain) || plain.includes(': ')) return err(problem(line, 'plain text, or text in quotes', plain));
  return ok(plain);
}

/** `[a, "b", c]`. Items are split at commas outside quotes. */
function flowList(text: string, line: number): Result<readonly string[], ParseError> {
  const inner = text.trim().slice(1, -1);
  if (inner.trim() === '') return ok([]);
  const parts: string[] = [];
  let current = '';
  let quote = '';
  for (const char of inner) {
    if (quote !== '') {
      if (char === quote) quote = '';
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === ',') {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (quote !== '') return err(problem(line, 'a closing quote in the list', text));
  parts.push(current);
  const items: string[] = [];
  for (const part of parts) {
    if (part.trim() === '') return err(problem(line, 'an item between commas', text));
    const item = scalar(part, line);
    if (!item.ok) return item;
    items.push(item.value);
  }
  return ok(items);
}

function indented(text: string): boolean {
  return text.startsWith(' ') || text.startsWith('\t');
}

/** The front matter between the opening `---` and the closing one. `first` is the line number of the first of `lines`. */
function parseBlock(lines: readonly string[], first: number): Result<FrontMatter, ParseError> {
  const entries: [string, FrontMatterValue][] = [];
  // The keys seen, as a set: a search of the entries for each key took time quadratic in their number.
  const names = new Set<string>();
  let at = 0;
  while (at < lines.length) {
    const text = lines[at] ?? '';
    const number = first + at;
    if (text.trim() === '' || text.startsWith('#')) {
      at += 1;
      continue;
    }
    const key = KEY.exec(text);
    if (key === null) return err(problem(number, 'a line "key: value", the key at the start of the line', text));
    const name = key[1] ?? '';
    if (names.has(name)) return err(problem(number, `each key once; "${name}" is written again`, text));
    names.add(name);
    const rest = (key[2] ?? '').trim();
    at += 1;
    // The lines that belong to this key: indented, or blank between indented ones.
    const nested: { readonly text: string; readonly number: number }[] = [];
    while (at < lines.length && (indented(lines[at] ?? '') || (lines[at] ?? '').trim() === '')) {
      nested.push({ text: lines[at] ?? '', number: first + at });
      at += 1;
    }
    while (nested.length > 0 && (nested[nested.length - 1]?.text.trim() ?? '') === '') nested.pop();
    if (/^[>|]-?$/.test(rest)) {
      if (nested.length === 0) return err(problem(number, 'indented lines after a block scalar', text));
      const content = nested.map((entry) => entry.text.trim());
      const joined = rest.startsWith('|') ? content.join('\n') : content.reduce((all, piece) => (all === '' ? piece : piece === '' ? `${all}\n` : all.endsWith('\n') ? `${all}${piece}` : `${all} ${piece}`), '');
      entries.push([name, { kind: 'Text', text: joined }]);
      continue;
    }
    if (rest !== '' && !rest.startsWith('#')) {
      if (nested.length > 0) return err(problem(nested[0]?.number ?? number, `nothing indented under "${name}", which has its value on its own line`, nested[0]?.text ?? ''));
      if (rest.startsWith('[')) {
        if (!rest.endsWith(']')) return err(problem(number, 'a list closed with ] on the same line', rest));
        const items = flowList(rest, number);
        if (!items.ok) return items;
        entries.push([name, { kind: 'List', items: items.value }]);
        continue;
      }
      const value = scalar(rest, number);
      if (!value.ok) return value;
      entries.push([name, { kind: 'Text', text: value.value }]);
      continue;
    }
    if (nested.length === 0) {
      entries.push([name, { kind: 'Text', text: '' }]);
      continue;
    }
    const lead = nested[0]?.text.trim() ?? '';
    if (lead.startsWith('- ') || lead === '-') {
      const items: string[] = [];
      for (const entry of nested) {
        const item = entry.text.trim();
        if (item === '') continue;
        if (!item.startsWith('- ')) return err(problem(entry.number, 'a list item, "- item"', entry.text));
        const value = scalar(item.slice(2), entry.number);
        if (!value.ok) return value;
        items.push(value.value);
      }
      entries.push([name, { kind: 'List', items }]);
      continue;
    }
    const map: [string, string][] = [];
    const innerNames = new Set<string>();
    for (const entry of nested) {
      if (entry.text.trim() === '') continue;
      const inner = KEY.exec(entry.text.trim());
      if (inner === null || (inner[2] ?? '').trim() === '') return err(problem(entry.number, 'an indented line "key: value"', entry.text));
      const innerName = inner[1] ?? '';
      if (innerNames.has(innerName)) return err(problem(entry.number, `each key once; "${innerName}" is written again`, entry.text));
      innerNames.add(innerName);
      const value = scalar(inner[2] ?? '', entry.number);
      if (!value.ok) return value;
      map.push([innerName, value.value]);
    }
    entries.push([name, { kind: 'Map', entries: map }]);
  }
  return ok({ entries });
}

/**
 * Splits off the front matter. A file whose first line is not `---` has none;
 * one that opens a block and never closes it is an error.
 */
export function parseFrontMatter(text: string): Result<WithFrontMatter, ParseError> {
  const source = text.startsWith('﻿') ? text.slice(1) : text;
  const lines = source.split(/\r?\n/);
  if ((lines[0] ?? '').trimEnd() !== '---') return ok({ kind: 'NoFrontMatter', body: source });
  const close = lines.findIndex((line, index) => index > 0 && (line.trimEnd() === '---' || line.trimEnd() === '...'));
  if (close === -1) return err(problem(1, 'a line "---" that closes the front matter', lines[0] ?? ''));
  const matter = parseBlock(lines.slice(1, close), 2);
  if (!matter.ok) return matter;
  const body = lines.slice(close + 1).join('\n').replace(/^\n+/, '');
  return ok({ kind: 'FrontMatter', matter: matter.value, body });
}

/** The value of `key`, if it is written. */
export function frontMatterValue(matter: FrontMatter, key: string): FrontMatterValue | undefined {
  return matter.entries.find(([name]) => name === key)?.[1];
}
