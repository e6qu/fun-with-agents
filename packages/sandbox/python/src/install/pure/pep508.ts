// Requirements and environment markers (PEP 508): what `install` is asked
// for, and what a wheel's `Requires-Dist` lines say it needs, evaluated for
// the interpreter in the sandbox. Pure. Markers are evaluated as `packaging`
// evaluates them: a comparison whose right side is a version specifier
// compares versions, and any other compares text.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import { normalizePackageName } from './names.ts';
import { parseSpecifier, parseSpecifierSet, parseVersion, specifierContains } from './pep440.ts';
import type { SpecifierSet } from './pep440.ts';

export type MarkerVariable =
  | 'python_version'
  | 'python_full_version'
  | 'os_name'
  | 'sys_platform'
  | 'platform_release'
  | 'platform_system'
  | 'platform_version'
  | 'platform_machine'
  | 'platform_python_implementation'
  | 'implementation_name'
  | 'implementation_version'
  | 'extra';

/** The values of the markers for one interpreter; `extra` is given where a requirement is evaluated. */
export type MarkerEnvironment = { readonly [name in Exclude<MarkerVariable, 'extra'>]: string };

const VARIABLES: readonly MarkerVariable[] = [
  'python_version',
  'python_full_version',
  'os_name',
  'sys_platform',
  'platform_release',
  'platform_system',
  'platform_version',
  'platform_machine',
  'platform_python_implementation',
  'implementation_name',
  'implementation_version',
  'extra',
];

/** Older spellings that PEP 508 still accepts. */
const ALIASES: ReadonlyMap<string, MarkerVariable> = new Map([
  ['os.name', 'os_name'],
  ['sys.platform', 'sys_platform'],
  ['platform.version', 'platform_version'],
  ['platform.machine', 'platform_machine'],
  ['platform.python_implementation', 'platform_python_implementation'],
  ['python_implementation', 'platform_python_implementation'],
]);

type MarkerOperator = '<=' | '<' | '!=' | '==' | '>=' | '>' | '~=' | '===' | 'in' | 'not in';

type Operand = { readonly kind: 'Variable'; readonly name: MarkerVariable } | { readonly kind: 'Text'; readonly value: string };

export type Marker =
  | { readonly kind: 'Compare'; readonly left: Operand; readonly operator: MarkerOperator; readonly right: Operand }
  | { readonly kind: 'And' | 'Or'; readonly left: Marker; readonly right: Marker };

export interface Requirement {
  /** The name as written. */
  readonly name: string;
  /** Normalised, as package indexes key it. */
  readonly key: string;
  /** Normalised extra names. */
  readonly extras: readonly string[];
  readonly specifiers: SpecifierSet;
  readonly marker: Marker | undefined;
  /** The text it was parsed from. */
  readonly text: string;
}

// --- tokens --------------------------------------------------------------------------------------------------

type Token =
  | { readonly kind: 'Word'; readonly text: string }
  | { readonly kind: 'Text'; readonly text: string }
  | { readonly kind: 'Op'; readonly text: MarkerOperator }
  | { readonly kind: 'Open' | 'Close' };

const OPERATORS: readonly MarkerOperator[] = ['===', '<=', '>=', '==', '!=', '~=', '<', '>'];

const MOST_MARKER_TOKENS = 1024;
const WORD = /[A-Za-z_][A-Za-z0-9_.]*/y;

function tokenize(text: string): Result<Token[], string> {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    if (tokens.length === MOST_MARKER_TOKENS) return err(`the marker "${text.slice(0, 80)}…" has more than ${String(MOST_MARKER_TOKENS)} parts`);
    const char = text[at] ?? '';
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    if (char === '(' || char === ')') {
      tokens.push({ kind: char === '(' ? 'Open' : 'Close' });
      at += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = text.indexOf(char, at + 1);
      if (end < 0) return err(`an unterminated string in the marker "${text}"`);
      tokens.push({ kind: 'Text', text: text.slice(at + 1, end) });
      at = end + 1;
      continue;
    }
    const operator = OPERATORS.find((candidate) => text.startsWith(candidate, at));
    if (operator !== undefined) {
      tokens.push({ kind: 'Op', text: operator });
      at += operator.length;
      continue;
    }
    WORD.lastIndex = at;
    const word = WORD.exec(text);
    if (word === null) return err(`unexpected "${char}" in the marker "${text}"`);
    tokens.push({ kind: 'Word', text: word[0] });
    at += word[0].length;
  }
  return ok(tokens);
}

// --- markers -------------------------------------------------------------------------------------------------

class MarkerParser {
  readonly #tokens: readonly Token[];
  readonly #text: string;
  #at = 0;

  constructor(tokens: readonly Token[], text: string) {
    this.#tokens = tokens;
    this.#text = text;
  }

  done(): boolean {
    return this.#at >= this.#tokens.length;
  }

  #word(text: string): boolean {
    const token = this.#tokens[this.#at];
    if (token?.kind === 'Word' && token.text === text) {
      this.#at += 1;
      return true;
    }
    return false;
  }

  or(): Result<Marker, string> {
    let left = this.and();
    while (left.ok && this.#word('or')) {
      const right = this.and();
      if (!right.ok) return right;
      left = ok({ kind: 'Or', left: left.value, right: right.value });
    }
    return left;
  }

  and(): Result<Marker, string> {
    let left = this.atom();
    while (left.ok && this.#word('and')) {
      const right = this.atom();
      if (!right.ok) return right;
      left = ok({ kind: 'And', left: left.value, right: right.value });
    }
    return left;
  }

  atom(): Result<Marker, string> {
    const token = this.#tokens[this.#at];
    if (token?.kind === 'Open') {
      this.#at += 1;
      const inner = this.or();
      if (!inner.ok) return inner;
      if (this.#tokens[this.#at]?.kind !== 'Close') return err(`a missing ")" in the marker "${this.#text}"`);
      this.#at += 1;
      return inner;
    }
    const left = this.operand();
    if (!left.ok) return left;
    const operator = this.operator();
    if (!operator.ok) return operator;
    const right = this.operand();
    if (!right.ok) return right;
    return ok({ kind: 'Compare', left: left.value, operator: operator.value, right: right.value });
  }

  operand(): Result<Operand, string> {
    const token = this.#tokens[this.#at];
    this.#at += 1;
    if (token?.kind === 'Text') return ok({ kind: 'Text', value: token.text });
    if (token?.kind === 'Word') {
      const name = ALIASES.get(token.text) ?? VARIABLES.find((variable) => variable === token.text);
      if (name !== undefined) return ok({ kind: 'Variable', name });
      return err(`"${token.text}" is not a marker variable (in "${this.#text}")`);
    }
    return err(`a marker variable or a string was expected in "${this.#text}"`);
  }

  operator(): Result<MarkerOperator, string> {
    const token = this.#tokens[this.#at];
    this.#at += 1;
    if (token?.kind === 'Op') return ok(token.text);
    if (token?.kind === 'Word' && token.text === 'in') return ok('in');
    if (token?.kind === 'Word' && token.text === 'not' && this.#word('in')) return ok('not in');
    return err(`an operator was expected in the marker "${this.#text}"`);
  }
}

export function parseMarker(text: string): Result<Marker, string> {
  const tokens = tokenize(text);
  if (!tokens.ok) return tokens;
  const parser = new MarkerParser(tokens.value, text);
  const marker = parser.or();
  if (!marker.ok) return marker;
  if (!parser.done()) return err(`unexpected text at the end of the marker "${text}"`);
  return marker;
}

function valueOf(operand: Operand, environment: MarkerEnvironment, extra: string): string {
  if (operand.kind === 'Text') return operand.value;
  if (operand.name === 'extra') return extra;
  return environment[operand.name];
}

function compareText(left: string, operator: MarkerOperator, right: string): Result<boolean, string> {
  switch (operator) {
    case 'in':
      return ok(right.includes(left));
    case 'not in':
      return ok(!right.includes(left));
    case '==':
    case '===':
      return ok(left === right);
    case '!=':
      return ok(left !== right);
    case '<':
      return ok(left < right);
    case '<=':
      return ok(left <= right);
    case '>':
      return ok(left > right);
    case '>=':
      return ok(left >= right);
    case '~=':
      return err(`~= compares versions, and "${left}" or "${right}" is not one`);
  }
}

function compare(marker: Extract<Marker, { kind: 'Compare' }>, environment: MarkerEnvironment, extra: string): Result<boolean, string> {
  const isExtra = (operand: Operand): boolean => operand.kind === 'Variable' && operand.name === 'extra';
  // An extra's name is compared normalised, on both sides.
  const normal = isExtra(marker.left) || isExtra(marker.right);
  const left = valueOf(marker.left, environment, extra);
  const right = valueOf(marker.right, environment, extra);
  if (normal) return compareText(normalizePackageName(left), marker.operator, normalizePackageName(right));
  if (marker.operator !== 'in' && marker.operator !== 'not in') {
    const specifier = parseSpecifier(`${marker.operator}${right}`);
    const version = parseVersion(left);
    if (specifier.ok && version.ok) return ok(specifierContains(specifier.value, version.value));
  }
  return compareText(left, marker.operator, right);
}

/** Evaluates a marker for an interpreter, with `extra` the extra asked for ("" when none). */
export function evaluateMarker(marker: Marker, environment: MarkerEnvironment, extra: string): Result<boolean, string> {
  if (marker.kind === 'Compare') return compare(marker, environment, extra);
  const left = evaluateMarker(marker.left, environment, extra);
  if (!left.ok) return left;
  if (marker.kind === 'And' && !left.value) return ok(false);
  if (marker.kind === 'Or' && left.value) return ok(true);
  return evaluateMarker(marker.right, environment, extra);
}

/**
 * Whether a requirement applies, and through which of the extras asked for:
 * `Base` when it applies with no extra, `Extra` when only one of `extras`
 * makes it apply, `No` otherwise.
 */
export function applies(requirement: Requirement, environment: MarkerEnvironment, extras: readonly string[]): Result<'Base' | 'Extra' | 'No', string> {
  if (requirement.marker === undefined) return ok('Base');
  const base = evaluateMarker(requirement.marker, environment, '');
  if (!base.ok) return base;
  if (base.value) return ok('Base');
  for (const extra of extras) {
    const through = evaluateMarker(requirement.marker, environment, extra);
    if (!through.ok) return through;
    if (through.value) return ok('Extra');
  }
  return ok('No');
}

// --- requirements --------------------------------------------------------------------------------------------

const REQUIREMENT = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[([^\]]*)\])?\s*(.*)$/s;

/** Parses one requirement: a name, extras, a version specifier and a marker. A direct reference (`name @ url`) is refused. */
export function parseRequirement(text: string): Result<Requirement, string> {
  const [body = '', ...markerParts] = text.split(';');
  const markerText = markerParts.join(';').trim();
  const match = REQUIREMENT.exec(body);
  if (match === null) return err(`"${text}" is not a requirement`);
  const name = match[1] ?? '';
  const extras = (match[2] ?? '')
    .split(',')
    .map((extra) => extra.trim())
    .filter((extra) => extra !== '');
  if (extras.some((extra) => !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(extra))) return err(`"${text}" names an extra that is not a name`);
  let rest = (match[3] ?? '').trim();
  if (rest.startsWith('@')) return err(`"${text}" is a direct reference to a file or address, which install does not take`);
  if (rest.startsWith('(')) {
    if (!rest.endsWith(')')) return err(`"${text}" has a "(" without its ")"`);
    rest = rest.slice(1, -1);
  }
  const specifiers = parseSpecifierSet(rest);
  if (!specifiers.ok) return err(`"${text}": ${specifiers.error}`);
  let marker: Marker | undefined;
  if (markerText !== '') {
    const parsed = parseMarker(markerText);
    if (!parsed.ok) return err(`"${text}": ${parsed.error}`);
    marker = parsed.value;
  }
  return ok({ name, key: normalizePackageName(name), extras: extras.map(normalizePackageName), specifiers: specifiers.value, marker, text: text.trim() });
}
