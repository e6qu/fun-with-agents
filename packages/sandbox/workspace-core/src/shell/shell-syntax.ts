// The shell's command language (T8): a small subset of the POSIX shell, parsed
// once into a tree. What is outside the subset is a typed error naming the
// feature, never a guess (principle 1). There is no control flow: a task that
// needs loops or conditions is a program for `run_code` or `run_python`.
//
// Supported: commands with arguments; single and double quotes; backslash
// escapes; `$NAME`, `${NAME}` and `$?`; command substitution `$(...)`;
// pipelines; `&&`, `||`, `;` and line breaks; `!` before a pipeline;
// `NAME=value` assignments; comments; the redirections `<`, `>`, `>>`, `2>`,
// `2>>`, `2>&1`, `>&2`, here-documents `<<WORD` and here-strings `<<<`.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';

export type WordPart =
  /** Quoted or escaped text: taken as it is. */
  | { readonly kind: 'Literal'; readonly text: string }
  /** Unquoted text: `*`, `?` and `[` in it match file names. */
  | { readonly kind: 'Bare'; readonly text: string }
  /** `quoted` values stay one word; unquoted ones are split at white space. */
  | { readonly kind: 'Variable'; readonly name: string; readonly quoted: boolean }
  | { readonly kind: 'Status'; readonly quoted: boolean }
  | { readonly kind: 'Substitution'; readonly script: Script; readonly quoted: boolean };

/** One word before expansion. An empty list is the empty string, as `''` writes it. */
export interface Word {
  readonly parts: readonly WordPart[];
}

export type Redirect =
  | { readonly kind: 'In'; readonly from: Word }
  /** A here-document or here-string: the text is the command's input. */
  | { readonly kind: 'Text'; readonly text: Word }
  | { readonly kind: 'Out'; readonly stream: 'Stdout' | 'Stderr'; readonly to: Word; readonly mode: 'Truncate' | 'Append' }
  | { readonly kind: 'ErrToOut' }
  | { readonly kind: 'OutToErr' };

export interface Assignment {
  readonly name: string;
  readonly value: Word;
}

export interface Command {
  readonly assignments: readonly Assignment[];
  readonly words: readonly Word[];
  readonly redirects: readonly Redirect[];
}

export interface Pipeline {
  readonly negated: boolean;
  readonly commands: readonly Command[];
}

export type Connector = 'And' | 'Or' | 'Then';

export interface Script {
  /** Each pipeline with the connector that leads to it; the first one's is `Then`. */
  readonly steps: readonly { readonly connector: Connector; readonly pipeline: Pipeline }[];
}

export type ShellSyntaxError =
  | { readonly kind: 'Unsupported'; readonly feature: string; readonly at: number }
  | { readonly kind: 'Syntax'; readonly detail: string; readonly at: number };

export function describeShellSyntaxError(error: ShellSyntaxError): string {
  return error.kind === 'Unsupported'
    ? `the shell does not support ${error.feature} (at character ${error.at}); use run_code or run_python for anything beyond commands, pipes and redirections`
    : `syntax error at character ${error.at}: ${error.detail}`;
}

const KEYWORDS = ['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', 'select'];

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

/** Thrown inside the parser and caught at its one entry point; it never leaves this module. */
class Failure {
  readonly error: ShellSyntaxError;
  constructor(error: ShellSyntaxError) {
    this.error = error;
  }
}

function unsupported(feature: string, at: number): never {
  throw new Failure({ kind: 'Unsupported', feature, at });
}

function syntax(detail: string, at: number): never {
  throw new Failure({ kind: 'Syntax', detail, at });
}

interface Cursor {
  readonly text: string;
  /** Contiguous bodies already parsed after this logical command line. */
  bodies?: { start: number; end: number };
  at: number;
  /** How many command substitutions the cursor is inside. */
  depth: number;
  /** Counts for the whole command line, here-documents' bodies included. */
  readonly line: { hereDocuments: number };
}

/**
 * How deeply command substitutions may nest. The parser and the runner recurse
 * on each, and a few thousand ran them out of stack; no command line needs more
 * than a few.
 */
export const MAX_SUBSTITUTION_DEPTH = 64;

/** Bound the number of redirections and bodies built for one script. */
export const MAX_HERE_DOCUMENTS = 1000;

function peek(cursor: Cursor, offset = 0): string {
  return cursor.text.charAt(cursor.at + offset);
}

function skipBlanks(cursor: Cursor): void {
  for (;;) {
    if (cursor.bodies && cursor.at === cursor.bodies.start) {
      cursor.at = cursor.bodies.end;
      delete cursor.bodies;
    }
    const c = peek(cursor);
    if (c === ' ' || c === '\t') cursor.at += 1;
    else if (c === '\\' && peek(cursor, 1) === '\n') cursor.at += 2;
    else if (c === '#') {
      while (cursor.at < cursor.text.length && peek(cursor) !== '\n') cursor.at += 1;
    } else return;
  }
}

function isWordEnd(c: string): boolean {
  return c === '' || c === ' ' || c === '\t' || c === '\n' || c === '|' || c === '&' || c === ';' || c === '<' || c === '>' || c === '(' || c === ')';
}

/** Reads `$...` at the cursor, which is on the `$`. */
function readDollar(cursor: Cursor, quoted: boolean): WordPart {
  const start = cursor.at;
  const next = peek(cursor, 1);
  if (next === '(') {
    if (peek(cursor, 2) === '(') unsupported('arithmetic `$((...))`', start);
    if (cursor.depth >= MAX_SUBSTITUTION_DEPTH) unsupported(`command substitutions nested more than ${MAX_SUBSTITUTION_DEPTH} deep`, start);
    cursor.at += 2;
    cursor.depth += 1;
    const script = readScript(cursor, ')');
    cursor.depth -= 1;
    if (peek(cursor) !== ')') syntax('`$(` is never closed', start);
    cursor.at += 1;
    return { kind: 'Substitution', script, quoted };
  }
  if (next === '?') {
    cursor.at += 2;
    return { kind: 'Status', quoted };
  }
  if (next === '{') {
    const close = cursor.text.indexOf('}', cursor.at);
    if (close < 0) syntax('`${` is never closed', start);
    const inside = cursor.text.slice(cursor.at + 2, close);
    const name = NAME.exec(inside);
    if (name === null || name[0].length !== inside.length) unsupported(`the parameter form \`\${${inside}}\``, start);
    cursor.at = close + 1;
    return { kind: 'Variable', name: inside, quoted };
  }
  const name = NAME.exec(cursor.text.slice(cursor.at + 1, cursor.at + 257));
  if (name !== null) {
    cursor.at += 1 + name[0].length;
    return { kind: 'Variable', name: name[0], quoted };
  }
  if (/^[0-9@*#!$-]/.test(next)) unsupported(`the special parameter \`$${next}\``, start);
  cursor.at += 1;
  return { kind: 'Literal', text: '$' };
}

/**
 * Reads double-quoted text, the cursor on the opening quote; or, in `HereDocument`
 * mode, the whole of an unquoted here-document's body, where `"` is an ordinary
 * character and the end of the text ends the body.
 */
function readDoubleQuoted(cursor: Cursor, mode: 'Quoted' | 'HereDocument'): WordPart[] {
  const start = cursor.at;
  const quoted = mode === 'Quoted';
  if (quoted) cursor.at += 1;
  const parts: WordPart[] = [];
  let text = '';
  const flush = (): void => {
    if (text !== '') parts.push({ kind: 'Literal', text });
    text = '';
  };
  for (;;) {
    const c = peek(cursor);
    if (c === '' && quoted) syntax('a double quote is never closed', start);
    if (c === '' || (c === '"' && quoted)) {
      if (quoted) cursor.at += 1;
      flush();
      // `""` is the empty string, and still a word.
      return parts.length === 0 ? [{ kind: 'Literal', text: '' }] : parts;
    }
    if (c === '\\') {
      const escaped = peek(cursor, 1);
      if (escaped === '\n') {
        cursor.at += 2;
      } else if (escaped === '$' || escaped === '\\' || escaped === '`' || (escaped === '"' && quoted)) {
        // In a here-document `\"` stays as written, as POSIX says.
        text += escaped;
        cursor.at += 2;
      } else {
        text += '\\';
        cursor.at += 1;
      }
      continue;
    }
    if (c === '`') unsupported('backquotes; write `$(...)`', cursor.at);
    if (c === '$') {
      flush();
      parts.push(readDollar(cursor, true));
      continue;
    }
    text += c;
    cursor.at += 1;
  }
}

/** Undefined when the cursor is not on a word. */
function readWord(cursor: Cursor): Word | undefined {
  const parts: WordPart[] = [];
  let bare = '';
  const flush = (): void => {
    if (bare !== '') parts.push({ kind: 'Bare', text: bare });
    bare = '';
  };
  let any = false;
  for (;;) {
    const c = peek(cursor);
    if (isWordEnd(c)) break;
    any = true;
    if (c === "'") {
      const close = cursor.text.indexOf("'", cursor.at + 1);
      if (close < 0) syntax('a single quote is never closed', cursor.at);
      flush();
      parts.push({ kind: 'Literal', text: cursor.text.slice(cursor.at + 1, close) });
      cursor.at = close + 1;
    } else if (c === '"') {
      flush();
      parts.push(...readDoubleQuoted(cursor, 'Quoted'));
    } else if (c === '\\') {
      const escaped = peek(cursor, 1);
      if (escaped === '') syntax('a backslash ends the command', cursor.at);
      flush();
      if (escaped !== '\n') parts.push({ kind: 'Literal', text: escaped });
      cursor.at += 2;
    } else if (c === '`') {
      unsupported('backquotes; write `$(...)`', cursor.at);
    } else if (c === '$') {
      flush();
      parts.push(readDollar(cursor, false));
    } else {
      bare += c;
      cursor.at += 1;
    }
  }
  flush();
  return any ? { parts } : undefined;
}

/** The index just past the end of the line the cursor is on, looking past quoted text. */
function endOfLine(cursor: Cursor): number {
  let at = cursor.at;
  let quote = '';
  while (at < cursor.text.length) {
    const c = cursor.text.charAt(at);
    if (quote === '') {
      if (c === '\n') return at + 1;
      // A comment runs to the end of the line, whatever quotes it holds: `#` at the start of a word, as `skipBlanks` reads it.
      if (c === '#' && (at === 0 || isWordEnd(cursor.text.charAt(at - 1)))) {
        const feed = cursor.text.indexOf('\n', at);
        return feed < 0 ? cursor.text.length : feed + 1;
      }
      if (c === "'" || c === '"') quote = c;
      else if (c === '\\') at += 1;
    } else if (c === quote) {
      quote = '';
    } else if (c === '\\' && quote === '"') {
      at += 1;
    }
    at += 1;
  }
  return cursor.text.length;
}

/**
 * Reads a here-document: its lines follow the current line, up to a line that
 * is the delimiter alone. Locate the line end only once and advance a
 * separate offset for each body. Keeping the input intact also preserves
 * source positions for diagnostics in later commands.
 */
function readHereDocument(cursor: Cursor, at: number): Word {
  if (cursor.line.hereDocuments >= MAX_HERE_DOCUMENTS) unsupported(`more than ${MAX_HERE_DOCUMENTS} here-documents in one command line`, at);
  cursor.line.hereDocuments += 1;
  const stripTabs = peek(cursor) === '-';
  if (stripTabs) cursor.at += 1;
  skipBlanks(cursor);
  const delimiter = readWord(cursor);
  if (delimiter === undefined) syntax('`<<` needs a delimiter word', at);
  let name = '';
  let expands = true;
  for (const part of delimiter.parts) {
    if (part.kind === 'Bare') name += part.text;
    else if (part.kind === 'Literal') {
      name += part.text;
      expands = false;
    } else syntax('a here-document delimiter is a plain word', at);
  }
  const bodyStart = cursor.bodies?.start ?? endOfLine(cursor);
  const lines: string[] = [];
  let scan = cursor.bodies?.end ?? bodyStart;
  let closed = false;
  while (scan < cursor.text.length) {
    const lineEnd = cursor.text.indexOf('\n', scan);
    const raw = lineEnd < 0 ? cursor.text.slice(scan) : cursor.text.slice(scan, lineEnd);
    scan = lineEnd < 0 ? cursor.text.length : lineEnd + 1;
    const line = stripTabs ? raw.replace(/^\t+/, '') : raw;
    if (line === name) {
      closed = true;
      break;
    }
    lines.push(line);
  }
  if (!closed) syntax(`the here-document is never closed by a line saying ${name}`, at);
  const body = lines.map((line) => `${line}\n`).join('');
  cursor.bodies = { start: bodyStart, end: scan };
  if (!expands) return { parts: [{ kind: 'Literal', text: body }] };
  // An unquoted delimiter: variables and substitutions in the body are expanded, as inside double quotes.
  return { parts: readDoubleQuoted({ text: body, at: 0, depth: cursor.depth, line: cursor.line }, 'HereDocument') };
}

function readRedirect(cursor: Cursor): Redirect | undefined {
  const at = cursor.at;
  let fd = '';
  if ((peek(cursor) === '1' || peek(cursor) === '2') && peek(cursor, 1) === '>') {
    fd = peek(cursor);
    cursor.at += 1;
  } else if (/[0-9]/.test(peek(cursor))) {
    const digits = /^[0-9]+/.exec(cursor.text.slice(cursor.at, cursor.at + 8));
    const after = digits === null ? '' : cursor.text.charAt(cursor.at + digits[0].length);
    if (after === '>' || after === '<') unsupported('redirecting any file descriptor but 1 and 2', at);
    return undefined;
  }
  const c = peek(cursor);
  if (c !== '<' && c !== '>') return undefined;
  const target = (): Word => {
    skipBlanks(cursor);
    const word = readWord(cursor);
    if (word === undefined) syntax('a redirection needs a file name', at);
    return word;
  };
  if (c === '<') {
    if (peek(cursor, 1) === '(') unsupported('process substitution `<(...)`', at);
    if (peek(cursor, 1) === '<' && peek(cursor, 2) === '<') {
      cursor.at += 3;
      return { kind: 'Text', text: { parts: [...target().parts, { kind: 'Literal', text: '\n' }] } };
    }
    if (peek(cursor, 1) === '<') {
      cursor.at += 2;
      return { kind: 'Text', text: readHereDocument(cursor, at) };
    }
    if (peek(cursor, 1) === '&') unsupported('duplicating an input descriptor', at);
    cursor.at += 1;
    return { kind: 'In', from: target() };
  }
  const stream = fd === '2' ? 'Stderr' : 'Stdout';
  if (peek(cursor, 1) === '(') unsupported('process substitution `>(...)`', at);
  if (peek(cursor, 1) === '&') {
    const to = peek(cursor, 2);
    // The descriptor is one digit and ends the word: `2>&10` or `2>&1x` is not `2>&1` followed by more.
    const whole = isWordEnd(peek(cursor, 3));
    cursor.at += 3;
    if (whole && stream === 'Stderr' && to === '1') return { kind: 'ErrToOut' };
    if (whole && stream === 'Stdout' && to === '2') return { kind: 'OutToErr' };
    return unsupported('this descriptor duplication; only `2>&1` and `>&2` exist', at);
  }
  if (peek(cursor, 1) === '>') {
    cursor.at += 2;
    return { kind: 'Out', stream, to: target(), mode: 'Append' };
  }
  if (peek(cursor, 1) === '|') cursor.at += 1;
  cursor.at += 1;
  return { kind: 'Out', stream, to: target(), mode: 'Truncate' };
}

/** `NAME=value` at the start of a command: the name, and the word that is the value. */
function asAssignment(word: Word): Assignment | undefined {
  const first = word.parts[0];
  if (first === undefined || first.kind !== 'Bare') return undefined;
  const name = NAME.exec(first.text);
  if (name === null || first.text.charAt(name[0].length) !== '=') return undefined;
  const rest = first.text.slice(name[0].length + 1);
  const value: WordPart[] = rest === '' ? [] : [{ kind: 'Bare', text: rest }];
  return { name: name[0], value: { parts: [...value, ...word.parts.slice(1)] } };
}

function readCommand(cursor: Cursor): Command {
  const assignments: Assignment[] = [];
  const words: Word[] = [];
  const redirects: Redirect[] = [];
  for (;;) {
    skipBlanks(cursor);
    const at = cursor.at;
    const redirect = readRedirect(cursor);
    if (redirect !== undefined) {
      redirects.push(redirect);
      continue;
    }
    if (peek(cursor) === '(') unsupported('subshells and function definitions `( ... )`', at);
    const word = readWord(cursor);
    if (word === undefined) break;
    if (words.length === 0) {
      const assignment = asAssignment(word);
      if (assignment !== undefined) {
        assignments.push(assignment);
        continue;
      }
      const only = word.parts.length === 1 ? word.parts[0] : undefined;
      if (only !== undefined && only.kind === 'Bare') {
        if (KEYWORDS.includes(only.text)) unsupported(`control flow (\`${only.text}\`)`, at);
        if (only.text === '{' || only.text === '}') unsupported('command groups `{ ... }`', at);
      }
    }
    words.push(word);
  }
  if (words.length === 0 && assignments.length === 0 && redirects.length === 0) syntax('a command is missing here', cursor.at);
  return { assignments, words, redirects };
}

function readPipeline(cursor: Cursor): Pipeline {
  skipBlanks(cursor);
  let negated = false;
  if (peek(cursor) === '!' && isWordEnd(peek(cursor, 1))) {
    negated = true;
    cursor.at += 1;
  }
  const commands: Command[] = [readCommand(cursor)];
  for (;;) {
    skipBlanks(cursor);
    if (peek(cursor) !== '|' || peek(cursor, 1) === '|') break;
    if (peek(cursor, 1) === '&') unsupported('`|&`; write `2>&1 |`', cursor.at);
    cursor.at += 1;
    // A pipe may be followed by a line break.
    skipSeparators(cursor, false);
    commands.push(readCommand(cursor));
  }
  return { negated, commands };
}

/** Skips blanks, comments and line breaks; and `;` too when `semicolons` is set. */
function skipSeparators(cursor: Cursor, semicolons: boolean): void {
  for (;;) {
    skipBlanks(cursor);
    const c = peek(cursor);
    if (c === '\n' || (semicolons && c === ';' && peek(cursor, 1) !== ';')) cursor.at += 1;
    else return;
  }
}

/** Reads pipelines up to the end of the text, or up to `closer` when one is given. */
function readScript(cursor: Cursor, closer: string): Script {
  const steps: { connector: Connector; pipeline: Pipeline }[] = [];
  let connector: Connector = 'Then';
  for (;;) {
    skipSeparators(cursor, connector === 'Then');
    const c = peek(cursor);
    if (c === '' || (closer !== '' && c === closer)) {
      if (connector !== 'Then') syntax('a command is missing after `&&` or `||`', cursor.at);
      return { steps };
    }
    if (c === ')') syntax('`)` closes nothing', cursor.at);
    steps.push({ connector, pipeline: readPipeline(cursor) });
    skipBlanks(cursor);
    const next = peek(cursor);
    if (next === '&' && peek(cursor, 1) === '&') {
      connector = 'And';
      cursor.at += 2;
    } else if (next === '|' && peek(cursor, 1) === '|') {
      connector = 'Or';
      cursor.at += 2;
    } else if (next === '&') {
      unsupported('background jobs (`&`)', cursor.at);
    } else if (next === ';' && peek(cursor, 1) === ';') {
      unsupported('`;;`', cursor.at);
    } else if (next === ';' || next === '\n') {
      connector = 'Then';
      cursor.at += 1;
    } else if (next === '' || (closer !== '' && next === closer)) {
      connector = 'Then';
    } else {
      syntax(`unexpected \`${next}\``, cursor.at);
    }
  }
}

/** Parses a command line. An empty one is a script with no steps. */
export function parseShell(text: string): Result<Script, ShellSyntaxError> {
  const cursor: Cursor = { text, at: 0, depth: 0, line: { hereDocuments: 0 } };
  try {
    return ok(readScript(cursor, ''));
  } catch (cause) {
    if (cause instanceof Failure) return err(cause.error);
    throw cause;
  }
}

/** True when unquoted text holds a character that matches file names. */
export function hasGlobCharacters(text: string): boolean {
  return /[*?[]/.test(text);
}
