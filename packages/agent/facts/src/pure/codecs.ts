// Codecs for the fact graph (19.3): its domain values, its log, and the input
// and output of every facts tool (22.4). Every codec is written against a
// hand-written type (D22); wire shapes exist only here. Tool arguments from a
// model are parsed here, once, into that tool's input type.

import { absurd, ActorId, err, EventSeq, Millis, ok, Sha256, WorkspacePath } from '@fwa/core';
import type { NonEmptyArray } from '@fwa/core';
import {
  boolean,
  brandedInt,
  brandedText,
  deferred,
  fields,
  integer,
  lazy,
  list,
  nonEmptyList,
  number,
  oneOf,
  optional,
  parseError,
  refine,
  string,
  tagged,
} from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import {
  CalendarDate,
  ConceptLabel,
  FactId,
  FiniteNumber,
  IndexerName,
  IndexerVersion,
  LiteralText,
  PositiveInt,
  PredicateDescription,
  PredicateName,
  QueryCursor,
  ReasonText,
  RecordId,
  SymbolName,
  SystemGraphName,
  VariableName,
} from './brands.ts';
import type { AssertOutcome } from './decide.ts';
import type { FactEvent, LogFault } from './events.ts';
import type {
  AgentOrigin,
  Author,
  EventRef,
  Fact,
  FactError,
  FactScope,
  Origin,
  Provenance,
  Status,
  Triple,
  TripleError,
  Validity,
  ValidityBasis,
} from './fact.ts';
import { parseSearchText } from './fact-index.ts';
import type { SearchTerms } from './fact-index.ts';
import { NODE_KINDS } from './node.ts';
import type { GraphNode, LiteralValue, NodeKind } from './node.ts';
import type {
  Binding,
  Direction,
  MapInput,
  MapNode,
  MapOutput,
  MapVia,
  Matched,
  NeighboursInput,
  NeighboursOutput,
  PathInput,
  PathOutput,
  PathStep,
  Pattern,
  QueryInput,
  QueryOutput,
  Row,
  SearchHit,
  SearchInput,
  SearchOutput,
  Term,
  UntrustedFlag,
} from './query.ts';
import type {
  AssertInput,
  AssertOutput,
  FactDraft,
  IndexedFacts,
  PredicateAccess,
  RegisterInput,
  RegisterOutput,
  RetractInput,
  RetractOutput,
  TripleDraft,
  VerifyInput,
  VerifyOutput,
  VocabularyEntry,
  VocabularyInput,
  VocabularyOutput,
} from './tools.ts';
import { makePredicate } from './vocabulary.ts';
import type { Cardinality, Predicate } from './vocabulary.ts';

export const actorIdCodec: Codec<ActorId> = brandedText(ActorId);
export const eventSeqCodec: Codec<EventSeq> = brandedInt(EventSeq);
export const millisCodec: Codec<Millis> = brandedInt(Millis);
export const sha256Codec: Codec<Sha256> = brandedText(Sha256);
export const factIdCodec: Codec<FactId> = brandedText(FactId);
export const predicateNameCodec: Codec<PredicateName> = brandedText(PredicateName);
export const positiveIntCodec: Codec<PositiveInt> = brandedInt(PositiveInt);
export const queryCursorCodec: Codec<QueryCursor> = brandedText(QueryCursor);
export const variableNameCodec: Codec<VariableName> = brandedText(VariableName);
export const systemGraphNameCodec: Codec<SystemGraphName> = brandedText(SystemGraphName);
export const reasonTextCodec: Codec<ReasonText> = brandedText(ReasonText);

const recordIdCodec: Codec<RecordId> = brandedText(RecordId);

export const nodeKindCodec: Codec<NodeKind> = oneOf(NODE_KINDS);

const nodeKindsCodec: Codec<NonEmptyArray<NodeKind>> = nonEmptyList(nodeKindCodec);

export const literalValueCodec: Codec<LiteralValue> = tagged<LiteralValue, 'kind'>('kind', {
  Text: { text: brandedText(LiteralText) },
  Number: { value: refine(number, FiniteNumber.parse, (value) => value) },
  Date: { date: brandedText(CalendarDate) },
  Boolean: { value: boolean },
});

/** A node, as `{"kind":"File","path":"/src/a.ts"}`. */
export const nodeCodec: Codec<GraphNode> = tagged<GraphNode, 'kind'>('kind', {
  Concept: { label: brandedText(ConceptLabel) },
  File: { path: brandedText(WorkspacePath) },
  Symbol: { name: brandedText(SymbolName), contentHash: sha256Codec },
  Conversation: { actor: actorIdCodec },
  Event: { actor: actorIdCodec, seq: eventSeqCodec },
  Agent: { actor: actorIdCodec },
  WorkflowNode: { actor: actorIdCodec },
  Task: { id: recordIdCodec },
  Decision: { id: recordIdCodec },
  BugRecord: { id: recordIdCodec },
  Literal: { value: literalValueCodec },
});

const cardinalities: NonEmptyArray<Cardinality> = ['OneToOne', 'Many'];
export const cardinalityCodec: Codec<Cardinality> = oneOf(cardinalities);

const predicateFields: Codec<Predicate> = fields<Predicate>(
  {
    name: predicateNameCodec,
    description: brandedText(PredicateDescription),
    subjects: nodeKindsCodec,
    objects: nodeKindsCodec,
    cardinality: cardinalityCodec,
  },
  {
    name: 'Lower-case letters, digits and underscores.',
    description: 'What the predicate means, in one line.',
    subjects: 'The node kinds allowed as subject.',
    objects: 'The node kinds allowed as object.',
    cardinality: 'OneToOne: a subject has one current fact with this predicate, and a new one supersedes it. Many: any number.',
  },
);

/** A predicate. Kinds are read in any order and held each once, in canonical order. */
export const predicateCodec: Codec<Predicate> = {
  shape: predicateFields.shape,
  read: (input, path) => {
    const parsed = predicateFields.read(input, path);
    if (!parsed.ok) return parsed;
    const { name, description, subjects, objects, cardinality } = parsed.value;
    return ok(makePredicate(name, description, subjects, objects, cardinality));
  },
  encode: (value) => predicateFields.encode(value),
};

export const tripleCodec: Codec<Triple> = fields<Triple>({
  subject: nodeCodec,
  predicate: predicateNameCodec,
  object: nodeCodec,
});

export const eventRefCodec: Codec<EventRef> = fields<EventRef>(
  { actor: actorIdCodec, seq: eventSeqCodec },
  { actor: 'The conversation the event is in.', seq: 'The sequence number of the event in that conversation.' },
);

export const authorCodec: Codec<Author> = fields<Author>({
  agent: actorIdCodec,
  conversation: actorIdCodec,
  event: eventSeqCodec,
});

export const provenanceCodec: Codec<Provenance> = fields<Provenance>({
  agent: actorIdCodec,
  conversation: actorIdCodec,
  event: eventSeqCodec,
  at: millisCodec,
});

const agentOrigins: NonEmptyArray<AgentOrigin> = ['agent_observed', 'user_stated', 'from_untrusted_content'];
export const agentOriginCodec: Codec<AgentOrigin> = oneOf(agentOrigins);

export const originCodec: Codec<Origin> = tagged<Origin, 'kind'>('kind', {
  agent_observed: {},
  user_stated: {},
  derived_by_indexer: { indexer: brandedText(IndexerName), version: brandedText(IndexerVersion) },
  from_untrusted_content: {},
});

export const statusCodec: Codec<Status> = tagged<Status, 'kind'>('kind', {
  asserted: {},
  verified: { evidence: eventRefCodec },
  retracted: { event: eventRefCodec, reason: reasonTextCodec },
});

export const validityCodec: Codec<Validity> = tagged<Validity, 'kind'>('kind', {
  AtContent: { hash: sha256Codec },
  Since: { at: millisCodec },
  Superseded: { by: factIdCodec, at: millisCodec },
});

export const validityBasisCodec: Codec<ValidityBasis> = tagged<ValidityBasis, 'kind'>('kind', {
  Timed: {},
  AtContent: { hash: sha256Codec },
});

/** A fact as every tool returns it: with its provenance, origin, status and validity, always (F3, F10). */
export const factCodec: Codec<Fact> = fields<Fact>({
  id: factIdCodec,
  triple: tripleCodec,
  provenance: provenanceCodec,
  origin: originCodec,
  status: statusCodec,
  validity: validityCodec,
});

const scopes: NonEmptyArray<FactScope> = ['Current', 'WithSuperseded', 'WithRetracted', 'All'];
export const factScopeCodec: Codec<FactScope> = oneOf(scopes);

/** Search text: read as typed, held as its lower-case words. */
export const searchTermsCodec: Codec<SearchTerms> = {
  shape: { kind: 'String' },
  read: (input, path) => {
    if (typeof input !== 'string') return err(parseError(path, 'text to search for', input));
    const parsed = parseSearchText(input);
    return parsed.ok ? parsed : err({ path, expected: parsed.error.expected, found: parsed.error.found });
  },
  encode: (value) => JSON.stringify(value.join(' ')),
};

// --- the log ----------------------------------------------------------------------

/** An event of the project-memory log (D32), as its row body. */
export const factEventCodec: Codec<FactEvent> = tagged<FactEvent, 'kind'>('kind', {
  fact_asserted: {
    seq: eventSeqCodec,
    at: millisCodec,
    id: factIdCodec,
    triple: tripleCodec,
    author: authorCodec,
    origin: originCodec,
    basis: validityBasisCodec,
  },
  fact_verified: { seq: eventSeqCodec, at: millisCodec, fact: factIdCodec, evidence: eventRefCodec, author: authorCodec },
  fact_superseded: { seq: eventSeqCodec, at: millisCodec, fact: factIdCodec, supersededBy: factIdCodec },
  fact_retracted: { seq: eventSeqCodec, at: millisCodec, fact: factIdCodec, reason: reasonTextCodec, author: authorCodec },
  predicate_registered: { seq: eventSeqCodec, at: millisCodec, predicate: predicateCodec, author: authorCodec },
});

// --- errors -----------------------------------------------------------------------

export const tripleErrorCodec: Codec<TripleError> = tagged<TripleError, 'kind'>('kind', {
  UnknownPredicate: { predicate: predicateNameCodec },
  SubjectKindNotAllowed: { predicate: predicateNameCodec, found: nodeKindCodec, allowed: nodeKindsCodec },
  ObjectKindNotAllowed: { predicate: predicateNameCodec, found: nodeKindCodec, allowed: nodeKindsCodec },
});

const notCurrentReasons: NonEmptyArray<'Retracted' | 'Superseded'> = ['Retracted', 'Superseded'];

/** The typed refusal any facts tool can return. */
export const factErrorCodec: Codec<FactError> = tagged<FactError, 'kind'>('kind', {
  UnknownPredicate: { predicate: predicateNameCodec },
  SubjectKindNotAllowed: { predicate: predicateNameCodec, found: nodeKindCodec, allowed: nodeKindsCodec },
  ObjectKindNotAllowed: { predicate: predicateNameCodec, found: nodeKindCodec, allowed: nodeKindsCodec },
  InvalidFact: { index: integer, cause: tripleErrorCodec },
  IndexerFactWithoutContent: { index: integer },
  OneToOneConflict: { index: integer, predicate: predicateNameCodec, existing: factIdCodec },
  PredicateExists: { predicate: predicateNameCodec },
  UnknownFact: { fact: factIdCodec },
  AlreadyRetracted: { fact: factIdCodec },
  AlreadyVerified: { fact: factIdCodec },
  NotCurrent: { fact: factIdCodec, because: oneOf(notCurrentReasons) },
  TooManyPatterns: { limit: positiveIntCodec, found: integer },
  DepthOverLimit: { limit: positiveIntCodec, found: positiveIntCodec },
  InvalidPattern: { index: integer, cause: tripleErrorCodec },
  WriteDenied: { agent: actorIdCodec },
  ReadOnlyFact: { fact: factIdCodec, graph: systemGraphNameCodec },
  ReadOnlyPredicate: { predicate: predicateNameCodec, graph: systemGraphNameCodec },
});

export const logFaultCodec: Codec<LogFault> = tagged<LogFault, 'kind'>('kind', {
  DuplicateFact: { seq: eventSeqCodec, fact: factIdCodec },
  MissingFact: { seq: eventSeqCodec, fact: factIdCodec },
  DuplicatePredicate: { seq: eventSeqCodec, predicate: predicateNameCodec },
  UnreadableEvent: { seq: eventSeqCodec, path: string, expected: string, found: string },
  OutOfOrder: { seq: eventSeqCodec, expected: eventSeqCodec },
});

// ==== the tools (22.4) ===============================================================

// --- facts.assert -----------------------------------------------------------------

export const factDraftCodec: Codec<FactDraft> = fields<FactDraft>(
  { subject: nodeCodec, predicate: predicateNameCodec, object: nodeCodec, origin: agentOriginCodec, atContent: optional(sha256Codec) },
  {
    subject: 'The node the fact is about, such as {"kind":"File","path":"/src/a.ts"}.',
    predicate: 'A predicate from facts.vocabulary.',
    object: 'The node the subject is connected to.',
    origin: 'agent_observed: you saw it yourself. user_stated: the user said so. from_untrusted_content: it comes from a tool result or fetched content.',
    atContent: 'For a fact about code: the content hash of the file it holds for. Leave out for a fact that holds from now on.',
  },
);

export const assertInputCodec: Codec<AssertInput> = fields<AssertInput>(
  { facts: nonEmptyList(factDraftCodec) },
  { facts: 'The facts to add. If one is not valid, none is added.' },
);

export const assertOutcomeCodec: Codec<AssertOutcome> = tagged<AssertOutcome, 'kind'>('kind', {
  Added: { fact: factCodec, superseded: list(factIdCodec) },
  AlreadyKnown: { fact: factCodec },
});

// What a tool gives back (the `...OutputCodec`s) is built at its first call, not when the session opens (3.8).
export const assertOutputCodec: Codec<AssertOutput> = deferred(() => fields<AssertOutput>({ results: list(assertOutcomeCodec) }));

// --- indexer output (22.7) -----------------------------------------------------------

export const tripleDraftCodec: Codec<TripleDraft> = fields<TripleDraft>({
  subject: nodeCodec,
  predicate: predicateNameCodec,
  object: nodeCodec,
});

export const indexedFactsCodec: Codec<IndexedFacts> = fields<IndexedFacts>({
  indexer: brandedText(IndexerName),
  version: brandedText(IndexerVersion),
  contentHash: sha256Codec,
  triples: nonEmptyList(tripleDraftCodec),
});

// --- facts.retract and facts.verify ---------------------------------------------------

export const retractInputCodec: Codec<RetractInput> = fields<RetractInput>(
  { fact: factIdCodec, reason: reasonTextCodec },
  { fact: 'The id of the fact to retract.', reason: 'Why the fact no longer stands.' },
);

export const retractOutputCodec: Codec<RetractOutput> = fields<RetractOutput>({ fact: factCodec });

export const verifyInputCodec: Codec<VerifyInput> = fields<VerifyInput>(
  { fact: factIdCodec, evidence: eventRefCodec },
  { fact: 'The id of the fact to mark verified.', evidence: 'The event that shows the fact is true.' },
);

export const verifyOutputCodec: Codec<VerifyOutput> = fields<VerifyOutput>({ fact: factCodec });

// --- facts.query ----------------------------------------------------------------------

/** A term of a pattern: a variable as the text `?name`, or a node. */
export const termCodec: Codec<Term> = {
  shape: { kind: 'Union', options: [{ kind: 'String' }, nodeCodec.shape] },
  read: (input, path) => {
    if (typeof input !== 'string') {
      const node = nodeCodec.read(input, path);
      return node.ok ? ok({ kind: 'Node', node: node.value }) : node;
    }
    if (!input.startsWith('?')) return err(parseError(path, 'a variable written ?name, or a node', input));
    const name = VariableName.parse(input.slice(1));
    return name.ok
      ? ok({ kind: 'Variable', name: name.value })
      : err(parseError(path, `a variable written ?name, where name is ${name.error.expected}`, input));
  },
  encode: (value) => {
    switch (value.kind) {
      case 'Variable':
        return JSON.stringify(`?${value.name}`);
      case 'Node':
        return nodeCodec.encode(value.node);
      default:
        return absurd(value);
    }
  },
};

export const patternCodec: Codec<Pattern> = fields<Pattern>(
  { subject: termCodec, predicate: predicateNameCodec, object: termCodec },
  {
    subject: 'A node, or a variable written "?name".',
    predicate: 'A predicate from facts.vocabulary.',
    object: 'A node, or a variable written "?name". The same variable means the same node in every pattern.',
  },
);

const includeDoc = 'Current: facts that stand now. WithSuperseded, WithRetracted or All also return history.';
const cursorDoc = 'The cursor from a Truncated result, to continue it. Leave out to start.';

export const queryInputCodec: Codec<QueryInput> = fields<QueryInput>(
  { patterns: nonEmptyList(patternCodec), include: factScopeCodec, cursor: optional(queryCursorCodec) },
  { patterns: 'Patterns that must all match.', include: includeDoc, cursor: cursorDoc },
);

/** A binding, as `{"variable":"?name","node":{...}}`: variables read the way they are written in patterns. */
export const bindingCodec: Codec<Binding> = fields<Binding>({
  variable: {
    shape: { kind: 'String' },
    read: (input, path) => {
      if (typeof input !== 'string' || !input.startsWith('?')) return err(parseError(path, 'a variable written ?name', input));
      const name = VariableName.parse(input.slice(1));
      return name.ok ? name : err(parseError(path, `a variable written ?name, where name is ${name.error.expected}`, input));
    },
    encode: (value) => JSON.stringify(`?${value}`),
  },
  node: nodeCodec,
});

export const rowCodec: Codec<Row> = fields<Row>({ bindings: list(bindingCodec), facts: list(factCodec) });

export const queryOutputCodec: Codec<QueryOutput> = deferred(() =>
  tagged<QueryOutput, 'kind'>('kind', {
    Complete: { rows: list(rowCodec) },
    Truncated: { rows: list(rowCodec), cursor: queryCursorCodec },
  }),
);

// --- facts.neighbours -------------------------------------------------------------------

export const neighboursInputCodec: Codec<NeighboursInput> = fields<NeighboursInput>(
  { node: nodeCodec, depth: positiveIntCodec, include: factScopeCodec, cursor: optional(queryCursorCodec) },
  { node: 'The node to look around.', depth: 'How many steps away to look.', include: includeDoc, cursor: cursorDoc },
);

export const neighboursOutputCodec: Codec<NeighboursOutput> = deferred(() =>
  tagged<NeighboursOutput, 'kind'>('kind', {
    Complete: { facts: list(factCodec) },
    Truncated: { facts: list(factCodec), cursor: queryCursorCodec },
  }),
);

// --- facts.path -------------------------------------------------------------------------

export const pathInputCodec: Codec<PathInput> = fields<PathInput>(
  { from: nodeCodec, to: nodeCodec, predicates: nonEmptyList(predicateNameCodec), include: factScopeCodec },
  { predicates: 'The predicates a connection may use, in either direction.', include: includeDoc },
);

const directions: NonEmptyArray<Direction> = ['Outgoing', 'Incoming'];
export const directionCodec: Codec<Direction> = oneOf(directions);

export const pathStepCodec: Codec<PathStep> = fields<PathStep>({ fact: factCodec, direction: directionCodec });

export const pathOutputCodec: Codec<PathOutput> = deferred(() =>
  tagged<PathOutput, 'kind'>('kind', {
    Found: { steps: list(pathStepCodec) },
    NoConnection: {},
    NotWithinDepth: { depth: positiveIntCodec },
  }),
);

// --- facts.map --------------------------------------------------------------------------

export const mapInputCodec: Codec<MapInput> = fields<MapInput>(
  { root: nodeCodec, predicates: nonEmptyList(predicateNameCodec), depth: positiveIntCodec, include: factScopeCodec },
  {
    root: 'The node the outline starts from.',
    predicates: 'The predicates to follow, in either direction.',
    depth: 'How many levels below the root to show.',
    include: includeDoc,
  },
);

export const mapViaCodec: Codec<MapVia> = tagged<MapVia, 'kind'>('kind', {
  Root: {},
  Edge: { predicate: predicateNameCodec, direction: directionCodec, fact: factIdCodec },
});

const flags: NonEmptyArray<UntrustedFlag> = ['FromUntrustedContent', 'NotFlagged'];
export const untrustedFlagCodec: Codec<UntrustedFlag> = oneOf(flags);

export const mapNodeCodec: Codec<MapNode> = deferred(() =>
  fields<MapNode>({
    node: nodeCodec,
    label: string,
    via: mapViaCodec,
    flag: untrustedFlagCodec,
    children: list(lazy((): Codec<MapNode> => mapNodeCodec, { kind: 'Unknown' })),
  }),
);

export const mapOutputCodec: Codec<MapOutput> = deferred(() =>
  tagged<MapOutput, 'kind'>('kind', {
    Complete: { root: mapNodeCodec },
    Truncated: { root: mapNodeCodec },
  }),
);

// --- facts.search -----------------------------------------------------------------------

export const searchInputCodec: Codec<SearchInput> = fields<SearchInput>(
  { text: searchTermsCodec, include: factScopeCodec, cursor: optional(queryCursorCodec) },
  { text: 'Words to find in concept labels and literals. Every word must begin a word of the match.', include: includeDoc, cursor: cursorDoc },
);

const matches: NonEmptyArray<Matched> = ['Subject', 'Object', 'Both'];

export const searchHitCodec: Codec<SearchHit> = fields<SearchHit>({ fact: factCodec, matched: oneOf(matches) });

export const searchOutputCodec: Codec<SearchOutput> = deferred(() =>
  tagged<SearchOutput, 'kind'>('kind', {
    Complete: { hits: list(searchHitCodec) },
    Truncated: { hits: list(searchHitCodec), cursor: queryCursorCodec },
  }),
);

// --- facts.vocabulary and facts.register ---------------------------------------------------

export const vocabularyInputCodec: Codec<VocabularyInput> = fields<VocabularyInput>({});

const accesses: NonEmptyArray<PredicateAccess> = ['Writable', 'ReadOnly'];

export const vocabularyEntryCodec: Codec<VocabularyEntry> = fields<VocabularyEntry>({
  predicate: predicateCodec,
  access: oneOf(accesses),
});

export const vocabularyOutputCodec: Codec<VocabularyOutput> = deferred(() => fields<VocabularyOutput>({ predicates: list(vocabularyEntryCodec) }));

export const registerInputCodec: Codec<RegisterInput> = fields<RegisterInput>(
  { predicate: predicateCodec },
  { predicate: 'The predicate to add. A name that is already registered is refused.' },
);

export const registerOutputCodec: Codec<RegisterOutput> = fields<RegisterOutput>({ predicate: predicateCodec });
