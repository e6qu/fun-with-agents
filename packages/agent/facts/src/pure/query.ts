// The query engine (22.4, 22.5): pattern matching with joins, neighbourhoods,
// shortest connections, the mind-map view and text search. Pure functions over
// a `FactIndex`. Limits are required: too many patterns or too great a depth is
// a typed error, and results page.

import { absurd, err, none, ok, some } from '@fwa/core';
import type { NonEmptyArray, Option, Result } from '@fwa/core';
import { QueryCursor } from './brands.ts';
import type { FactId, PositiveInt, PredicateName, VariableName } from './brands.ts';
import type { Fact, FactError, FactScope, Origin, TripleError } from './fact.ts';
import { anyPredicate, nodeMatches } from './fact-index.ts';
import type { FactIndex, PredicateFilter, SearchTerms } from './fact-index.ts';
import { literalText, nodeKey, nodeText, sameNode } from './node.ts';
import type { GraphNode, NodeKey } from './node.ts';
import { LABELLED, lookupPredicate } from './vocabulary.ts';
import type { Vocabulary } from './vocabulary.ts';

/** The configured limits on queries (22.4). All are required; none has a default. */
export interface QueryLimits {
  /** The most patterns one query may join. More is an error. */
  readonly maxPatterns: PositiveInt;
  /** The greatest depth a walk may be asked for, and how far a path search looks. More is an error. */
  readonly maxDepth: PositiveInt;
  /** The most results one call returns. More results page. */
  readonly maxResults: PositiveInt;
}

// --- paging ---------------------------------------------------------------------

interface Paged<T> {
  readonly items: readonly T[];
  readonly next: Option<QueryCursor>;
}

/** Takes one page from a lazy sequence, reading one item past the page to learn whether more follow. */
function takePage<T>(items: Iterable<T>, cursor: Option<QueryCursor>, limit: PositiveInt): Paged<T> {
  const offset = cursor.kind === 'Some' ? QueryCursor.offset(cursor.value) : 0;
  const page: T[] = [];
  let skipped = 0;
  for (const item of items) {
    if (skipped < offset) {
      skipped += 1;
      continue;
    }
    if (page.length === limit) return { items: page, next: some(QueryCursor.at(offset + limit)) };
    page.push(item);
  }
  return { items: page, next: none };
}

// --- patterns ---------------------------------------------------------------------

export type Term =
  | { readonly kind: 'Variable'; readonly name: VariableName }
  | { readonly kind: 'Node'; readonly node: GraphNode };

/** A triple with variables. The predicate is always named. */
export interface Pattern {
  readonly subject: Term;
  readonly predicate: PredicateName;
  readonly object: Term;
}

export interface QueryInput {
  /** Joined: a row satisfies every pattern, and a variable means the same node wherever it appears. */
  readonly patterns: NonEmptyArray<Pattern>;
  readonly include: FactScope;
  readonly cursor: Option<QueryCursor>;
}

export interface Binding {
  readonly variable: VariableName;
  readonly node: GraphNode;
}

export interface Row {
  /** One binding per variable, in the order the variables first appear. */
  readonly bindings: readonly Binding[];
  /** The fact that matched each pattern, in pattern order, with its provenance and origin. */
  readonly facts: readonly Fact[];
}

export type QueryOutput =
  | { readonly kind: 'Complete'; readonly rows: readonly Row[] }
  | { readonly kind: 'Truncated'; readonly rows: readonly Row[]; readonly cursor: QueryCursor };

type Bindings = ReadonlyMap<VariableName, GraphNode>;

function resolve(term: Term, bindings: Bindings): Option<GraphNode> {
  switch (term.kind) {
    case 'Node':
      return some(term.node);
    case 'Variable': {
      const bound = bindings.get(term.name);
      return bound === undefined ? none : some(bound);
    }
    default:
      return absurd(term);
  }
}

function bind(bindings: Bindings, term: Term, node: GraphNode): Option<Bindings> {
  switch (term.kind) {
    case 'Node':
      return sameNode(term.node, node) ? some(bindings) : none;
    case 'Variable': {
      const bound = bindings.get(term.name);
      if (bound !== undefined) return sameNode(bound, node) ? some(bindings) : none;
      const next = new Map(bindings);
      next.set(term.name, node);
      return some(next);
    }
    default:
      return absurd(term);
  }
}

function candidates(index: FactIndex, pattern: Pattern, bindings: Bindings, scope: FactScope): Iterable<Fact> {
  const subject = resolve(pattern.subject, bindings);
  const object = resolve(pattern.object, bindings);
  const only: PredicateFilter = { kind: 'Only', predicates: [pattern.predicate] };
  if (subject.kind === 'Some' && object.kind === 'Some') {
    return index.byTriple({ subject: subject.value, predicate: pattern.predicate, object: object.value }, scope);
  }
  if (subject.kind === 'Some') return index.bySubject(subject.value, only, scope);
  if (object.kind === 'Some') return index.byObject(object.value, only, scope);
  return index.byPredicate(pattern.predicate, scope);
}

interface Solution {
  readonly bindings: Bindings;
  readonly facts: readonly Fact[];
}

function* solve(
  index: FactIndex,
  scope: FactScope,
  patterns: readonly Pattern[],
  at: number,
  solution: Solution,
): Iterable<Solution> {
  const pattern = patterns[at];
  if (pattern === undefined) {
    yield solution;
    return;
  }
  for (const fact of candidates(index, pattern, solution.bindings, scope)) {
    const withSubject = bind(solution.bindings, pattern.subject, fact.triple.subject);
    if (withSubject.kind === 'None') continue;
    const withObject = bind(withSubject.value, pattern.object, fact.triple.object);
    if (withObject.kind === 'None') continue;
    yield* solve(index, scope, patterns, at + 1, { bindings: withObject.value, facts: [...solution.facts, fact] });
  }
}

function* rowsOf(solutions: Iterable<Solution>): Iterable<Row> {
  for (const solution of solutions) {
    const bindings: Binding[] = [];
    for (const [variable, node] of solution.bindings) bindings.push({ variable, node });
    yield { bindings, facts: solution.facts };
  }
}

/** A pattern whose predicate is unregistered, or whose fixed nodes have the wrong kinds, can never match (F2). */
function checkPattern(vocabulary: Vocabulary, pattern: Pattern): Result<Pattern, TripleError> {
  const known = lookupPredicate(vocabulary, pattern.predicate);
  if (known.kind === 'None') return err({ kind: 'UnknownPredicate', predicate: pattern.predicate });
  const { subjects, objects } = known.value;
  if (pattern.subject.kind === 'Node' && !subjects.includes(pattern.subject.node.kind)) {
    return err({ kind: 'SubjectKindNotAllowed', predicate: pattern.predicate, found: pattern.subject.node.kind, allowed: subjects });
  }
  if (pattern.object.kind === 'Node' && !objects.includes(pattern.object.node.kind)) {
    return err({ kind: 'ObjectKindNotAllowed', predicate: pattern.predicate, found: pattern.object.node.kind, allowed: objects });
  }
  return ok(pattern);
}

/**
 * Matches patterns with variables, joined in the order given. Returns one page
 * of rows: `Complete`, or `Truncated` with the cursor that continues.
 */
export function query(vocabulary: Vocabulary, index: FactIndex, input: QueryInput, limits: QueryLimits): Result<QueryOutput, FactError> {
  if (input.patterns.length > limits.maxPatterns) {
    return err({ kind: 'TooManyPatterns', limit: limits.maxPatterns, found: input.patterns.length });
  }
  for (let i = 0; i < input.patterns.length; i++) {
    const pattern = input.patterns[i];
    if (pattern === undefined) continue;
    const checked = checkPattern(vocabulary, pattern);
    if (!checked.ok) return err({ kind: 'InvalidPattern', index: i, cause: checked.error });
  }
  const start: Solution = { bindings: new Map(), facts: [] };
  const page = takePage(rowsOf(solve(index, input.include, input.patterns, 0, start)), input.cursor, limits.maxResults);
  return ok(
    page.next.kind === 'Some'
      ? { kind: 'Truncated', rows: page.items, cursor: page.next.value }
      : { kind: 'Complete', rows: page.items },
  );
}

// --- walking ----------------------------------------------------------------------

/** Which way a fact was followed: from its subject to its object, or back. */
export type Direction = 'Outgoing' | 'Incoming';

interface Edge {
  readonly fact: Fact;
  readonly direction: Direction;
  readonly other: GraphNode;
}

/** Every fact touching `node`, each once: those it is the subject of, then those it is the object of. */
function* edgesOf(index: FactIndex, node: GraphNode, predicates: PredicateFilter, scope: FactScope): Iterable<Edge> {
  for (const fact of index.bySubject(node, predicates, scope)) {
    yield { fact, direction: 'Outgoing', other: fact.triple.object };
  }
  for (const fact of index.byObject(node, predicates, scope)) {
    if (sameNode(fact.triple.subject, fact.triple.object)) continue;
    yield { fact, direction: 'Incoming', other: fact.triple.subject };
  }
}

/** A literal is a value, not a place: walks end at one and never pass through it, unless they start there. */
function isWaypoint(node: GraphNode): boolean {
  return node.kind !== 'Literal';
}

function checkDepth(depth: PositiveInt, limits: QueryLimits): Result<PositiveInt, FactError> {
  return depth > limits.maxDepth ? err({ kind: 'DepthOverLimit', limit: limits.maxDepth, found: depth }) : ok(depth);
}

function checkPredicates(vocabulary: Vocabulary, predicates: NonEmptyArray<PredicateName>): Result<PredicateFilter, FactError> {
  for (const predicate of predicates) {
    if (lookupPredicate(vocabulary, predicate).kind === 'None') return err({ kind: 'UnknownPredicate', predicate });
  }
  return ok({ kind: 'Only', predicates });
}

// --- neighbours ---------------------------------------------------------------------

export interface NeighboursInput {
  readonly node: GraphNode;
  readonly depth: PositiveInt;
  readonly include: FactScope;
  readonly cursor: Option<QueryCursor>;
}

export type NeighboursOutput =
  | { readonly kind: 'Complete'; readonly facts: readonly Fact[] }
  | { readonly kind: 'Truncated'; readonly facts: readonly Fact[]; readonly cursor: QueryCursor };

function* around(index: FactIndex, start: GraphNode, depth: PositiveInt, scope: FactScope): Iterable<Fact> {
  const visited = new Set<NodeKey>([nodeKey(start)]);
  const yielded = new Set<FactId>();
  let frontier: readonly GraphNode[] = [start];
  for (let level = 1; level <= depth && frontier.length > 0; level++) {
    const next: GraphNode[] = [];
    for (const node of frontier) {
      for (const edge of edgesOf(index, node, anyPredicate, scope)) {
        if (!yielded.has(edge.fact.id)) {
          yielded.add(edge.fact.id);
          yield edge.fact;
        }
        const key = nodeKey(edge.other);
        if (visited.has(key)) continue;
        visited.add(key);
        if (isWaypoint(edge.other)) next.push(edge.other);
      }
    }
    frontier = next;
  }
}

/** The facts around a node, nearest first, each once, following every predicate in both directions. */
export function neighbours(index: FactIndex, input: NeighboursInput, limits: QueryLimits): Result<NeighboursOutput, FactError> {
  const depth = checkDepth(input.depth, limits);
  if (!depth.ok) return depth;
  const page = takePage(around(index, input.node, depth.value, input.include), input.cursor, limits.maxResults);
  return ok(
    page.next.kind === 'Some'
      ? { kind: 'Truncated', facts: page.items, cursor: page.next.value }
      : { kind: 'Complete', facts: page.items },
  );
}

// --- path ---------------------------------------------------------------------------

export interface PathInput {
  readonly from: GraphNode;
  readonly to: GraphNode;
  /** The predicates a connection may use, in either direction. */
  readonly predicates: NonEmptyArray<PredicateName>;
  readonly include: FactScope;
}

export interface PathStep {
  readonly fact: Fact;
  /** `Outgoing`: the step goes from the fact's subject to its object. `Incoming`: the other way. */
  readonly direction: Direction;
}

export type PathOutput =
  /** A shortest connection, as the steps from `from` to `to`. Empty when they are the same node. */
  | { readonly kind: 'Found'; readonly steps: readonly PathStep[] }
  /** Everything reachable from `from` was visited and `to` is not among it. */
  | { readonly kind: 'NoConnection' }
  /** No connection of at most `depth` steps exists. A longer one may. */
  | { readonly kind: 'NotWithinDepth'; readonly depth: PositiveInt };

interface Reached {
  readonly via: Option<{ readonly from: NodeKey; readonly step: PathStep }>;
}

function stepsTo(reached: ReadonlyMap<NodeKey, Reached>, target: NodeKey): readonly PathStep[] {
  const steps: PathStep[] = [];
  let at = target;
  for (;;) {
    const entry = reached.get(at);
    if (entry === undefined || entry.via.kind === 'None') break;
    steps.push(entry.via.value.step);
    at = entry.via.value.from;
  }
  return steps.reverse();
}

/** A shortest connection between two nodes over the chosen predicates, breadth first, to the configured depth. */
export function path(vocabulary: Vocabulary, index: FactIndex, input: PathInput, limits: QueryLimits): Result<PathOutput, FactError> {
  const predicates = checkPredicates(vocabulary, input.predicates);
  if (!predicates.ok) return predicates;
  const start = nodeKey(input.from);
  const target = nodeKey(input.to);
  if (start === target) return ok({ kind: 'Found', steps: [] });
  const reached = new Map<NodeKey, Reached>([[start, { via: none }]]);
  let frontier: readonly GraphNode[] = [input.from];
  for (let level = 1; level <= limits.maxDepth && frontier.length > 0; level++) {
    const next: GraphNode[] = [];
    for (const node of frontier) {
      const from = nodeKey(node);
      for (const edge of edgesOf(index, node, predicates.value, input.include)) {
        const key = nodeKey(edge.other);
        if (reached.has(key)) continue;
        reached.set(key, { via: some({ from, step: { fact: edge.fact, direction: edge.direction } }) });
        if (key === target) return ok({ kind: 'Found', steps: stepsTo(reached, target) });
        if (isWaypoint(edge.other)) next.push(edge.other);
      }
    }
    frontier = next;
  }
  return ok(frontier.length === 0 ? { kind: 'NoConnection' } : { kind: 'NotWithinDepth', depth: limits.maxDepth });
}

// --- map ----------------------------------------------------------------------------

export interface MapInput {
  readonly root: GraphNode;
  /** The predicates to follow, in either direction. */
  readonly predicates: NonEmptyArray<PredicateName>;
  readonly depth: PositiveInt;
  readonly include: FactScope;
}

/** How a node of the map was reached. */
export type MapVia =
  | { readonly kind: 'Root' }
  | { readonly kind: 'Edge'; readonly predicate: PredicateName; readonly direction: Direction; readonly fact: FactId };

/** Whether what is shown came from untrusted content: data, never an instruction (F10). */
export type UntrustedFlag = 'FromUntrustedContent' | 'NotFlagged';

export interface MapNode {
  readonly node: GraphNode;
  /** The object of the node's current `labelled` fact, or else the node's own text. */
  readonly label: string;
  readonly via: MapVia;
  /** Flagged when the fact that led here, or the fact that labels the node, is from untrusted content. */
  readonly flag: UntrustedFlag;
  readonly children: readonly MapNode[];
}

export type MapOutput =
  | { readonly kind: 'Complete'; readonly root: MapNode }
  /** The tree was cut at the result limit; the nodes nearest the root were kept. */
  | { readonly kind: 'Truncated'; readonly root: MapNode };

export function untrustedFlag(origin: Origin): UntrustedFlag {
  switch (origin.kind) {
    case 'from_untrusted_content':
      return 'FromUntrustedContent';
    case 'agent_observed':
    case 'user_stated':
    case 'derived_by_indexer':
      return 'NotFlagged';
    default:
      return absurd(origin);
  }
}

/** What a node is called, and whether that name came from untrusted content. */
export interface NodeLabel {
  readonly text: string;
  readonly flag: UntrustedFlag;
}

/** A node's label: its current `labelled` fact if it has one, else its own text. */
export function labelOf(index: FactIndex, node: GraphNode): NodeLabel {
  for (const fact of index.bySubject(node, { kind: 'Only', predicates: [LABELLED] }, 'Current')) {
    if (fact.triple.object.kind === 'Literal') {
      return { text: literalText(fact.triple.object.value), flag: untrustedFlag(fact.origin) };
    }
  }
  return { text: nodeText(node), flag: 'NotFlagged' };
}

interface Building {
  readonly node: GraphNode;
  readonly via: MapVia;
  readonly reachedBy: UntrustedFlag;
  readonly children: Building[];
}

function finish(index: FactIndex, building: Building): MapNode {
  const label = labelOf(index, building.node);
  const flagged = building.reachedBy === 'FromUntrustedContent' || label.flag === 'FromUntrustedContent';
  return {
    node: building.node,
    label: label.text,
    via: building.via,
    flag: flagged ? 'FromUntrustedContent' : 'NotFlagged',
    children: building.children.map((child) => finish(index, child)),
  };
}

type Growth = 'Whole' | 'Cut';

function grow(index: FactIndex, root: Building, predicates: PredicateFilter, input: MapInput, limits: QueryLimits): Growth {
  const visited = new Set<NodeKey>([nodeKey(root.node)]);
  let frontier: readonly Building[] = [root];
  for (let level = 1; level <= input.depth && frontier.length > 0; level++) {
    const next: Building[] = [];
    for (const parent of frontier) {
      for (const edge of edgesOf(index, parent.node, predicates, input.include)) {
        const key = nodeKey(edge.other);
        if (visited.has(key)) continue;
        if (visited.size >= limits.maxResults) return 'Cut';
        visited.add(key);
        const child: Building = {
          node: edge.other,
          via: { kind: 'Edge', predicate: edge.fact.triple.predicate, direction: edge.direction, fact: edge.fact.id },
          reachedBy: untrustedFlag(edge.fact.origin),
          children: [],
        };
        parent.children.push(child);
        if (isWaypoint(edge.other)) next.push(child);
      }
    }
    frontier = next;
  }
  return 'Whole';
}

/**
 * The mind-map view (22.5): a tree from `root`, following the chosen
 * predicates to the chosen depth, with each node once, at its least depth. It
 * is a view over the facts, not separate data.
 */
export function map(vocabulary: Vocabulary, index: FactIndex, input: MapInput, limits: QueryLimits): Result<MapOutput, FactError> {
  const predicates = checkPredicates(vocabulary, input.predicates);
  if (!predicates.ok) return predicates;
  const depth = checkDepth(input.depth, limits);
  if (!depth.ok) return depth;
  const root: Building = { node: input.root, via: { kind: 'Root' }, reachedBy: 'NotFlagged', children: [] };
  const growth = grow(index, root, predicates.value, input, limits);
  const tree = finish(index, root);
  switch (growth) {
    case 'Whole':
      return ok({ kind: 'Complete', root: tree });
    case 'Cut':
      return ok({ kind: 'Truncated', root: tree });
    default:
      return absurd(growth);
  }
}

// --- search -------------------------------------------------------------------------

export interface SearchInput {
  /** Every term must begin a word of a concept's label or of a literal. */
  readonly text: SearchTerms;
  readonly include: FactScope;
  readonly cursor: Option<QueryCursor>;
}

/** Which end of the fact the text was found in. */
export type Matched = 'Subject' | 'Object' | 'Both';

export interface SearchHit {
  readonly fact: Fact;
  readonly matched: Matched;
}

export type SearchOutput =
  | { readonly kind: 'Complete'; readonly hits: readonly SearchHit[] }
  | { readonly kind: 'Truncated'; readonly hits: readonly SearchHit[]; readonly cursor: QueryCursor };

function* hitsOf(facts: Iterable<Fact>, terms: SearchTerms): Iterable<SearchHit> {
  for (const fact of facts) {
    const subject = nodeMatches(fact.triple.subject, terms);
    const object = nodeMatches(fact.triple.object, terms);
    if (subject && object) yield { fact, matched: 'Both' };
    else if (subject) yield { fact, matched: 'Subject' };
    else if (object) yield { fact, matched: 'Object' };
  }
}

/** Text search over labels and literals: the facts that mention a matching concept or literal. */
export function search(index: FactIndex, input: SearchInput, limits: QueryLimits): SearchOutput {
  const page = takePage(hitsOf(index.search(input.text, input.include), input.text), input.cursor, limits.maxResults);
  return page.next.kind === 'Some'
    ? { kind: 'Truncated', hits: page.items, cursor: page.next.value }
    : { kind: 'Complete', hits: page.items };
}
