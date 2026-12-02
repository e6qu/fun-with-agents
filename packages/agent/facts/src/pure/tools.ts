// The inputs and outputs of the facts tools (22.4) that are not already the
// query engine's own types, and the commands the write tools stand for. The
// types are written by hand and come first (D22); the codecs that conform to
// them are in `codecs.ts`.

import { absurd } from '@fwa/core';
import type { NonEmptyArray, Option, Sha256 } from '@fwa/core';
import type { FactId, IndexerName, IndexerVersion, PredicateName, ReasonText } from './brands.ts';
import type { AssertOutcome, Command, FactProposal, Stamp } from './decide.ts';
import type { AgentOrigin, EventRef, Fact, Origin } from './fact.ts';
import type { GraphNode } from './node.ts';
import type { Predicate } from './vocabulary.ts';

function mapNonEmpty<A, B>(items: NonEmptyArray<A>, change: (item: A) => B): NonEmptyArray<B> {
  const [first, ...rest] = items;
  return [change(first), ...rest.map(change)];
}

// --- facts.assert -----------------------------------------------------------------

/** A fact an agent wants asserted. */
export interface FactDraft {
  readonly subject: GraphNode;
  readonly predicate: PredicateName;
  readonly object: GraphNode;
  readonly origin: AgentOrigin;
  /** `Some`: a code fact that holds wherever the file has this content (D34). `None`: it holds from now. */
  readonly atContent: Option<Sha256>;
}

export interface AssertInput {
  readonly facts: NonEmptyArray<FactDraft>;
}

export interface AssertOutput {
  /** One result per fact, in the order given. */
  readonly results: readonly AssertOutcome[];
}

function agentOrigin(origin: AgentOrigin): Origin {
  switch (origin) {
    case 'agent_observed':
      return { kind: 'agent_observed' };
    case 'user_stated':
      return { kind: 'user_stated' };
    case 'from_untrusted_content':
      return { kind: 'from_untrusted_content' };
    default:
      return absurd(origin);
  }
}

function proposalOf(draft: FactDraft): FactProposal {
  return {
    subject: draft.subject,
    predicate: draft.predicate,
    object: draft.object,
    origin: agentOrigin(draft.origin),
    basis: draft.atContent.kind === 'Some' ? { kind: 'AtContent', hash: draft.atContent.value } : { kind: 'Timed' },
  };
}

/** The command `facts.assert` stands for. */
export function assertCommand(input: AssertInput, stamp: Stamp): Command {
  return { kind: 'Assert', stamp, facts: mapNonEmpty(input.facts, proposalOf) };
}

// --- indexer output (22.7) -----------------------------------------------------------

/** A subject, predicate and object not yet checked against the vocabulary. */
export interface TripleDraft {
  readonly subject: GraphNode;
  readonly predicate: PredicateName;
  readonly object: GraphNode;
}

/**
 * What a code indexer emits for one file content. It crosses the untrusted
 * channel from the sandbox, so it is parsed like any other input. The facts
 * are valid at `contentHash` and carry the indexer and its version.
 */
export interface IndexedFacts {
  readonly indexer: IndexerName;
  readonly version: IndexerVersion;
  readonly contentHash: Sha256;
  readonly triples: NonEmptyArray<TripleDraft>;
}

/** The command an indexer's output stands for. */
export function indexedCommand(input: IndexedFacts, stamp: Stamp): Command {
  const origin: Origin = { kind: 'derived_by_indexer', indexer: input.indexer, version: input.version };
  return {
    kind: 'Assert',
    stamp,
    facts: mapNonEmpty(input.triples, (triple) => ({ ...triple, origin, basis: { kind: 'AtContent', hash: input.contentHash } })),
  };
}

// --- facts.retract and facts.verify ---------------------------------------------------

export interface RetractInput {
  readonly fact: FactId;
  readonly reason: ReasonText;
}

/** The fact as it now stands: retracted, and still there (F4). */
export interface RetractOutput {
  readonly fact: Fact;
}

export interface VerifyInput {
  readonly fact: FactId;
  /** The event that is the evidence. */
  readonly evidence: EventRef;
}

export interface VerifyOutput {
  readonly fact: Fact;
}

// --- facts.vocabulary and facts.register ---------------------------------------------------

/** `facts.vocabulary` takes no arguments: a structure with no fields. */
export interface VocabularyInput {}

/** `Writable`: agents may assert facts with it. `ReadOnly`: it belongs to a system graph (F8). */
export type PredicateAccess = 'Writable' | 'ReadOnly';

export interface VocabularyEntry {
  readonly predicate: Predicate;
  readonly access: PredicateAccess;
}

export interface VocabularyOutput {
  readonly predicates: readonly VocabularyEntry[];
}

export interface RegisterInput {
  readonly predicate: Predicate;
}

export interface RegisterOutput {
  readonly predicate: Predicate;
}
