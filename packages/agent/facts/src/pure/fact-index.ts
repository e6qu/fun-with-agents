// The read interface the decision logic and the query engine work through.
// Facts live in SQLite, not in memory (22.8), so the pure code never holds the
// store: it asks through `FactIndex`, which the imperative shell implements
// over SQL and tests implement over an array. Every read is lazy, so a reader
// that has enough stops paying.

import { absurd, err, isNonEmpty, none, ok, some } from '@fwa/core';
import type { Brand, BrandError, NonEmptyArray, Option, Result } from '@fwa/core';
import type { FactId, PredicateName } from './brands.ts';
import { inScope } from './fact.ts';
import type { Fact, FactById, FactScope, Triple } from './fact.ts';
import { literalText, nodeKey } from './node.ts';
import type { GraphNode } from './node.ts';

export type PredicateFilter =
  | { readonly kind: 'AnyPredicate' }
  | { readonly kind: 'Only'; readonly predicates: NonEmptyArray<PredicateName> };

export const anyPredicate: PredicateFilter = { kind: 'AnyPredicate' };

export function passesFilter(predicate: PredicateName, filter: PredicateFilter): boolean {
  switch (filter.kind) {
    case 'AnyPredicate':
      return true;
    case 'Only':
      return filter.predicates.includes(predicate);
    default:
      return absurd(filter);
  }
}

/**
 * Synchronous reads over facts. Every listing yields facts in the order they
 * were asserted, restricted to `scope`.
 */
export interface FactIndex extends FactById {
  /** Facts with exactly this subject, predicate and object. */
  byTriple(triple: Triple, scope: FactScope): Iterable<Fact>;
  bySubject(subject: GraphNode, predicates: PredicateFilter, scope: FactScope): Iterable<Fact>;
  byObject(object: GraphNode, predicates: PredicateFilter, scope: FactScope): Iterable<Fact>;
  byPredicate(predicate: PredicateName, scope: FactScope): Iterable<Fact>;
  /** Facts whose subject or object is a concept or literal whose text matches every term. */
  search(terms: SearchTerms, scope: FactScope): Iterable<Fact>;
}

// --- text search ----------------------------------------------------------------

/** One lower-case word of letters and digits. */
export type SearchTerm = Brand<string, 'SearchTerm'>;

/** The words of a search. A node matches when every term begins one of its words. */
export type SearchTerms = NonEmptyArray<SearchTerm>;

const MAX_TERMS = 16;
const MAX_TERM_LENGTH = 64;

/**
 * Splits text into lower-case words of letters and digits. The pattern is
 * made when called, not written as a literal: an engine without Unicode
 * property escapes (the component build for wasmtime) then fails here, when
 * text is searched, and not when the module loads.
 */
export function searchWords(text: string): readonly string[] {
  return text
    .normalize('NFC')
    .toLowerCase()
    .split(new RegExp('[^\\p{L}\\p{N}]+', 'u'))
    .filter((word) => word !== '');
}

function isSearchTerm(text: string): text is SearchTerm {
  if (text.length === 0 || text.length > MAX_TERM_LENGTH) return false;
  const words = searchWords(text);
  return words.length === 1 && words[0] === text;
}

export const SearchTerm = { is: isSearchTerm };

/** Parses what a caller typed into search terms. Text without a single word is an error. */
export function parseSearchText(text: string): Result<SearchTerms, BrandError> {
  const failure = (expected: string): Result<SearchTerms, BrandError> =>
    err({ brand: 'SearchTerms', expected, found: text.length > 80 ? `${text.slice(0, 80)}…` : text });
  const terms: SearchTerm[] = [];
  for (const word of searchWords(text)) {
    if (!isSearchTerm(word)) return failure(`words of at most ${MAX_TERM_LENGTH} characters`);
    if (!terms.includes(word)) terms.push(word);
  }
  if (terms.length > MAX_TERMS) return failure(`at most ${MAX_TERMS} different words`);
  return isNonEmpty(terms) ? ok(terms) : failure('at least one word of letters or digits');
}

/** The words a node is found by. Only labels and literals are searchable (22.4). */
export function nodeSearchWords(node: GraphNode): readonly string[] {
  switch (node.kind) {
    case 'Concept':
      return searchWords(node.label);
    case 'Literal':
      return searchWords(literalText(node.value));
    case 'File':
    case 'Symbol':
    case 'Conversation':
    case 'Event':
    case 'Agent':
    case 'WorkflowNode':
    case 'Task':
    case 'Decision':
    case 'BugRecord':
      return [];
    default:
      return absurd(node);
  }
}

export function nodeMatches(node: GraphNode, terms: SearchTerms): boolean {
  const words = nodeSearchWords(node);
  return terms.every((term) => words.some((word) => word.startsWith(term)));
}

// --- an index over an array -------------------------------------------------------

function* select(facts: readonly Fact[], scope: FactScope, keep: (fact: Fact) => boolean): Iterable<Fact> {
  for (const fact of facts) {
    if (inScope(fact, scope) && keep(fact)) yield fact;
  }
}

/** A `FactIndex` over facts held in memory, in the order given: for tests and for small system graphs. */
export function arrayFactIndex(facts: readonly Fact[]): FactIndex {
  return {
    byId: (id: FactId): Option<Fact> => {
      const found = facts.find((fact) => fact.id === id);
      return found === undefined ? none : some(found);
    },
    byTriple: (triple, scope) => {
      const subject = nodeKey(triple.subject);
      const object = nodeKey(triple.object);
      return select(
        facts,
        scope,
        (fact) =>
          fact.triple.predicate === triple.predicate &&
          nodeKey(fact.triple.subject) === subject &&
          nodeKey(fact.triple.object) === object,
      );
    },
    bySubject: (subject, predicates, scope) => {
      const key = nodeKey(subject);
      return select(facts, scope, (fact) => passesFilter(fact.triple.predicate, predicates) && nodeKey(fact.triple.subject) === key);
    },
    byObject: (object, predicates, scope) => {
      const key = nodeKey(object);
      return select(facts, scope, (fact) => passesFilter(fact.triple.predicate, predicates) && nodeKey(fact.triple.object) === key);
    },
    byPredicate: (predicate, scope) => select(facts, scope, (fact) => fact.triple.predicate === predicate),
    search: (terms, scope) =>
      select(facts, scope, (fact) => nodeMatches(fact.triple.subject, terms) || nodeMatches(fact.triple.object, terms)),
  };
}

// --- several indexes read as one ----------------------------------------------------

function* chain(parts: readonly (() => Iterable<Fact>)[]): Iterable<Fact> {
  const seen = new Set<FactId>();
  for (const part of parts) {
    for (const fact of part()) {
      if (seen.has(fact.id)) continue;
      seen.add(fact.id);
      yield fact;
    }
  }
}

/**
 * Reads several indexes as one graph: the first index's facts, then the
 * next's. A fact id found in an earlier index hides the same id in a later one.
 */
export function mergeFactIndexes(indexes: NonEmptyArray<FactIndex>): FactIndex {
  const all = (read: (index: FactIndex) => Iterable<Fact>): Iterable<Fact> =>
    chain(indexes.map((index) => () => read(index)));
  return {
    byId: (id) => {
      for (const index of indexes) {
        const found = index.byId(id);
        if (found.kind === 'Some') return found;
      }
      return none;
    },
    byTriple: (triple, scope) => all((index) => index.byTriple(triple, scope)),
    bySubject: (subject, predicates, scope) => all((index) => index.bySubject(subject, predicates, scope)),
    byObject: (object, predicates, scope) => all((index) => index.byObject(object, predicates, scope)),
    byPredicate: (predicate, scope) => all((index) => index.byPredicate(predicate, scope)),
    search: (terms, scope) => all((index) => index.search(terms, scope)),
  };
}
