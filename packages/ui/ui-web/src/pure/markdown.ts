// The agent's prose as a tree (DESIGN 32.1): the small part of Markdown that
// agents write, read into nodes that a DOM builder draws with text nodes only.
// Nothing here makes HTML, and no HTML in the text is ever read as markup: a
// `<script>` or an `&amp;` stays the characters it is. A link is kept only
// when its address is http or https; any other keeps its words and loses its
// address, so that a `javascript:` link cannot run.

export type Inline =
  | { readonly kind: 'Text'; readonly text: string }
  | { readonly kind: 'Code'; readonly text: string }
  | { readonly kind: 'Strong'; readonly children: readonly Inline[] }
  | { readonly kind: 'Emphasis'; readonly children: readonly Inline[] }
  | { readonly kind: 'Link'; readonly href: string; readonly children: readonly Inline[] };

export type Block =
  /** Lines of one paragraph keep their breaks: agents write lists of lines as lines. */
  | { readonly kind: 'Paragraph'; readonly children: readonly Inline[] }
  | { readonly kind: 'Heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly children: readonly Inline[] }
  | { readonly kind: 'List'; readonly ordered: boolean; readonly start: number; readonly items: readonly (readonly Inline[])[] }
  | { readonly kind: 'Code'; readonly language: string; readonly text: string };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const BULLET = /^[ \t]*[-*+][ \t]+(.*)$/;
const NUMBERED = /^[ \t]*(\d{1,9})[.)][ \t]+(.*)$/;
const BLANK = /^[ \t]*$/;
/** An address that may be followed: http or https, with no space, quote or angle bracket in it. */
const SAFE_LINK = /^https?:\/\/[^\s<>"'`]+$/i;
const ESCAPABLE = new Set([...'\\`*_[]()#+-.!<>~|{}']);

function headingLevel(marks: string): 1 | 2 | 3 | 4 | 5 | 6 {
  switch (marks.length) {
    case 1:
      return 1;
    case 2:
      return 2;
    case 3:
      return 3;
    case 4:
      return 4;
    case 5:
      return 5;
    case 6:
      return 6;
  }
  throw new Error(`a heading of ${marks.length} marks`);
}

/** Reads text as blocks. Every character of the text is in the result, as text or as code. */
export function parseMarkdown(text: string): readonly Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; start: number; items: string[] } | undefined;
  const flush = (): void => {
    if (paragraph.length > 0) blocks.push({ kind: 'Paragraph', children: parseInline(paragraph.join('\n')) });
    paragraph = [];
    if (list !== undefined) blocks.push({ kind: 'List', ordered: list.ordered, start: list.start, items: list.items.map(parseInline) });
    list = undefined;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const fence = FENCE.exec(line);
    if (fence !== null) {
      flush();
      const marker = fence[1] ?? '```';
      const body: string[] = [];
      index += 1;
      // A fence left open runs to the end, as a model cut off in the middle of code would leave it.
      while (index < lines.length && !isClosingFence(lines[index] ?? '', marker)) {
        body.push(lines[index] ?? '');
        index += 1;
      }
      blocks.push({ kind: 'Code', language: fence[2] ?? '', text: body.join('\n') });
      continue;
    }
    if (BLANK.test(line)) {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      flush();
      blocks.push({ kind: 'Heading', level: headingLevel(heading[1] ?? '#'), children: parseInline(heading[2] ?? '') });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet === null ? NUMBERED.exec(line) : null;
    if (bullet !== null || numbered !== null) {
      const ordered = numbered !== null;
      if (list === undefined || list.ordered !== ordered || paragraph.length > 0) {
        flush();
        list = { ordered, start: numbered === null ? 1 : Number(numbered[1]), items: [] };
      }
      list.items.push((bullet === null ? numbered?.[2] : bullet[1]) ?? '');
      continue;
    }
    if (list !== undefined && /^[ \t]/.test(line)) {
      // An indented line goes on with the item above it.
      const last = list.items.length - 1;
      list.items[last] = `${list.items[last] ?? ''}\n${line.trim()}`;
      continue;
    }
    if (list !== undefined) flush();
    paragraph.push(line);
  }
  flush();
  return blocks;
}

function isClosingFence(line: string, marker: string): boolean {
  const trimmed = line.trim();
  const char = marker[0] ?? '`';
  return trimmed.length >= marker.length && [...trimmed].every((c) => c === char);
}

/** Reads one paragraph's text as inline nodes. */
export function parseInline(text: string): readonly Inline[] {
  const out: Inline[] = [];
  let buffer = '';
  const flush = (): void => {
    if (buffer !== '') out.push({ kind: 'Text', text: buffer });
    buffer = '';
  };
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? '';
    const next = text[index + 1] ?? '';
    if (char === '\\' && ESCAPABLE.has(next)) {
      buffer += next;
      index += 2;
      continue;
    }
    if (char === '`') {
      const run = runLength(text, index, '`');
      const close = findRun(text, index + run, '`', run);
      if (close < 0) {
        buffer += text.slice(index, index + run);
        index += run;
        continue;
      }
      flush();
      const inner = text.slice(index + run, close);
      // One space at each end is padding that lets code start or end with a backtick.
      const padded = inner.length > 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim() !== '';
      out.push({ kind: 'Code', text: padded ? inner.slice(1, -1) : inner });
      index = close + run;
      continue;
    }
    if (char === '[') {
      const close = closingBracket(text, index);
      const end = close >= 0 && text[close + 1] === '(' ? closingParen(text, close + 1) : -1;
      if (end >= 0) {
        flush();
        const children = parseInline(text.slice(index + 1, close));
        const href = text.slice(close + 2, end).trim();
        if (SAFE_LINK.test(href)) out.push({ kind: 'Link', href, children });
        else out.push(...children);
        index = end + 1;
        continue;
      }
    }
    if (char === '<') {
      // An address in angle brackets is a link; anything else in them is text.
      const end = text.indexOf('>', index + 1);
      const inside = end < 0 ? '' : text.slice(index + 1, end);
      if (SAFE_LINK.test(inside)) {
        flush();
        out.push({ kind: 'Link', href: inside, children: [{ kind: 'Text', text: inside }] });
        index = end + 1;
        continue;
      }
    }
    if (char === '*' || char === '_') {
      const emphasis = readEmphasis(text, index, char);
      if (emphasis !== undefined) {
        flush();
        out.push(emphasis.node);
        index = emphasis.end;
        continue;
      }
      const run = runLength(text, index, char);
      buffer += text.slice(index, index + run);
      index += run;
      continue;
    }
    buffer += char;
    index += 1;
  }
  flush();
  return out;
}

function runLength(text: string, at: number, char: string): number {
  let end = at;
  while (text[end] === char) end += 1;
  return end - at;
}

/** Where the next run of exactly `length` of `char` starts, from `from`; -1 when there is none. */
function findRun(text: string, from: number, char: string, length: number): number {
  let index = from;
  while (index < text.length) {
    if (text[index] === char) {
      const run = runLength(text, index, char);
      if (run === length) return index;
      index += run;
    } else {
      index += 1;
    }
  }
  return -1;
}

function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\') {
      index += 1;
    } else if (char === '[') {
      depth += 1;
    } else if (char === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** The `)` that closes the `(` at `open`, counting the pairs inside, as an address such as `f(1)` has; -1 when there is none. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

const WORD = /[\p{L}\p{N}]/u;
const SPACE = /\s/;

/**
 * Bold (two marks), italics (one) or both (three), when the run that opens
 * them has a run that closes them. An opening run is not followed by a space
 * and a closing one not preceded by one. An underscore inside a word is a
 * character of the word, as in `snake_case_names`.
 */
function readEmphasis(text: string, at: number, char: string): { readonly node: Inline; readonly end: number } | undefined {
  const run = runLength(text, at, char);
  const after = text[at + run] ?? '';
  if (after === '' || SPACE.test(after)) return undefined;
  if (char === '_' && WORD.test(text[at - 1] ?? '')) return undefined;
  if (run > 3) return undefined;
  const size = run;
  for (let index = at + run; index < text.length; index += 1) {
    const here = text[index];
    if (here === '`') {
      // Code inside is skipped whole: a mark in code closes nothing.
      const ticks = runLength(text, index, '`');
      const close = findRun(text, index + ticks, '`', ticks);
      index = close < 0 ? index + ticks - 1 : close + ticks - 1;
      continue;
    }
    if (here !== char) continue;
    const closing = runLength(text, index, char);
    const before = text[index - 1] ?? '';
    const follows = text[index + closing] ?? '';
    const flanked = !SPACE.test(before) && !(char === '_' && WORD.test(follows));
    if (flanked && closing === size) {
      const inner = parseInline(text.slice(at + size, index));
      const node: Inline =
        size === 3 ? { kind: 'Strong', children: [{ kind: 'Emphasis', children: inner }] } : size === 2 ? { kind: 'Strong', children: inner } : { kind: 'Emphasis', children: inner };
      return { node, end: index + size };
    }
    index += closing - 1;
  }
  return undefined;
}

/** The text of inline nodes, without their marks: a link's or a heading's words. */
export function inlineText(nodes: readonly Inline[]): string {
  return nodes.map((node) => (node.kind === 'Text' || node.kind === 'Code' ? node.text : inlineText(node.children))).join('');
}
