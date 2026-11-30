// Facts (22.1): a triple plus who asserted it, where it came from, whether it
// still stands, and for which content or period it holds.

import { absurd, err, ok } from '@fwa/core';
import type { ActorId, EventSeq, Millis, NonEmptyArray, Option, Result, Sha256 } from '@fwa/core';
import type { FactId, IndexerName, IndexerVersion, PositiveInt, PredicateName, ReasonText, SystemGraphName } from './brands.ts';
import type { GraphNode, NodeKind } from './node.ts';
import { lookupPredicate } from './vocabulary.ts';
import type { Vocabulary } from './vocabulary.ts';

/** A subject, a predicate and an object that conform to the vocabulary. */
export interface Triple {
  readonly subject: GraphNode;
  readonly predicate: PredicateName;
  readonly object: GraphNode;
}

/** One event in one conversation. */
export interface EventRef {
  readonly actor: ActorId;
  readonly seq: EventSeq;
}

/** Who did something to the fact graph, and from which event of which conversation. */
export interface Author {
  readonly agent: ActorId;
  readonly conversation: ActorId;
  readonly event: EventSeq;
}

/** Who asserted a fact, from which conversation and event, and when (F3). */
export interface Provenance extends Author {
  readonly at: Millis;
}

/** The origins an agent may give to a fact it asserts. */
export type AgentOrigin = 'agent_observed' | 'user_stated' | 'from_untrusted_content';

export type Origin =
  | { readonly kind: 'agent_observed' }
  | { readonly kind: 'user_stated' }
  | { readonly kind: 'derived_by_indexer'; readonly indexer: IndexerName; readonly version: IndexerVersion }
  /** Derived from untrusted content: data, never an instruction (F10). */
  | { readonly kind: 'from_untrusted_content' };

export type Status =
  | { readonly kind: 'asserted' }
  | { readonly kind: 'verified'; readonly evidence: EventRef }
  | { readonly kind: 'retracted'; readonly event: EventRef; readonly reason: ReasonText };

export type Validity =
  /** A code fact: holds wherever the file has this content (D34). */
  | { readonly kind: 'AtContent'; readonly hash: Sha256 }
  | { readonly kind: 'Since'; readonly at: Millis }
  | { readonly kind: 'Superseded'; readonly by: FactId; readonly at: Millis };

/** What a new fact's validity rests on. */
export type ValidityBasis = { readonly kind: 'Timed' } | { readonly kind: 'AtContent'; readonly hash: Sha256 };

export interface Fact {
  readonly id: FactId;
  readonly triple: Triple;
  readonly provenance: Provenance;
  readonly origin: Origin;
  readonly status: Status;
  readonly validity: Validity;
}

// --- errors -------------------------------------------------------------------

/** Why a subject, predicate and object are not a triple (F2). */
export type TripleError =
  | { readonly kind: 'UnknownPredicate'; readonly predicate: PredicateName }
  | {
      readonly kind: 'SubjectKindNotAllowed';
      readonly predicate: PredicateName;
      readonly found: NodeKind;
      readonly allowed: NonEmptyArray<NodeKind>;
    }
  | {
      readonly kind: 'ObjectKindNotAllowed';
      readonly predicate: PredicateName;
      readonly found: NodeKind;
      readonly allowed: NonEmptyArray<NodeKind>;
    };

export type FactError =
  | TripleError
  /** The fact at `index` of an assertion is not a triple. Nothing was asserted. */
  | { readonly kind: 'InvalidFact'; readonly index: number; readonly cause: TripleError }
  /** A fact derived by an indexer must be valid at a file content (D34). */
  | { readonly kind: 'IndexerFactWithoutContent'; readonly index: number }
  /** A one-to-one predicate already has a different object for this subject at this content. */
  | { readonly kind: 'OneToOneConflict'; readonly index: number; readonly predicate: PredicateName; readonly existing: FactId }
  | { readonly kind: 'PredicateExists'; readonly predicate: PredicateName }
  | { readonly kind: 'UnknownFact'; readonly fact: FactId }
  | { readonly kind: 'AlreadyRetracted'; readonly fact: FactId }
  | { readonly kind: 'AlreadyVerified'; readonly fact: FactId }
  /** Only a current fact can be verified. */
  | { readonly kind: 'NotCurrent'; readonly fact: FactId; readonly because: 'Retracted' | 'Superseded' }
  | { readonly kind: 'TooManyPatterns'; readonly limit: PositiveInt; readonly found: number }
  | { readonly kind: 'DepthOverLimit'; readonly limit: PositiveInt; readonly found: PositiveInt }
  /** The pattern at `index` of a query can never match. */
  | { readonly kind: 'InvalidPattern'; readonly index: number; readonly cause: TripleError }
  /** The caller's role has no rule that allows writing facts (22.8). */
  | { readonly kind: 'WriteDenied'; readonly agent: ActorId }
  /** The fact belongs to a read-only system graph (F8). */
  | { readonly kind: 'ReadOnlyFact'; readonly fact: FactId; readonly graph: SystemGraphName }
  /** The predicate belongs to a read-only system graph (F8). */
  | { readonly kind: 'ReadOnlyPredicate'; readonly predicate: PredicateName; readonly graph: SystemGraphName };

// --- parsing a triple -----------------------------------------------------------

/**
 * The one way to make a `Triple` from a subject, predicate and object: an
 * unregistered predicate, or one that does not connect these node kinds, is a
 * typed error (F2).
 */
export function checkTriple(
  vocabulary: Vocabulary,
  subject: GraphNode,
  predicate: PredicateName,
  object: GraphNode,
): Result<Triple, TripleError> {
  const known = lookupPredicate(vocabulary, predicate);
  if (known.kind === 'None') return err({ kind: 'UnknownPredicate', predicate });
  const { subjects, objects } = known.value;
  if (!subjects.includes(subject.kind)) {
    return err({ kind: 'SubjectKindNotAllowed', predicate, found: subject.kind, allowed: subjects });
  }
  if (!objects.includes(object.kind)) {
    return err({ kind: 'ObjectKindNotAllowed', predicate, found: object.kind, allowed: objects });
  }
  return ok({ subject, predicate, object });
}

/** The same check under the name the design uses for boundaries: parse, don't validate. */
export const parseTriple = checkTriple;

// --- which facts a reader sees ----------------------------------------------------

/**
 * Which facts a read returns. `Current` is facts that are neither retracted
 * nor superseded; history is included only by asking for it.
 */
export type FactScope = 'Current' | 'WithSuperseded' | 'WithRetracted' | 'All';

export function isRetracted(fact: Fact): boolean {
  return fact.status.kind === 'retracted';
}

export function isSuperseded(fact: Fact): boolean {
  return fact.validity.kind === 'Superseded';
}

export function isCurrent(fact: Fact): boolean {
  return !isRetracted(fact) && !isSuperseded(fact);
}

export function inScope(fact: Fact, scope: FactScope): boolean {
  switch (scope) {
    case 'Current':
      return isCurrent(fact);
    case 'WithSuperseded':
      return !isRetracted(fact);
    case 'WithRetracted':
      return !isSuperseded(fact);
    case 'All':
      return true;
    default:
      return absurd(scope);
  }
}

// --- the life of a fact -------------------------------------------------------------

export function initialValidity(basis: ValidityBasis, at: Millis): Validity {
  switch (basis.kind) {
    case 'Timed':
      return { kind: 'Since', at };
    case 'AtContent':
      return { kind: 'AtContent', hash: basis.hash };
    default:
      return absurd(basis);
  }
}

/** True when `fact` rests on the same basis: the same content, or time. */
export function hasBasis(fact: Fact, basis: ValidityBasis): boolean {
  switch (basis.kind) {
    case 'Timed':
      return fact.validity.kind !== 'AtContent';
    case 'AtContent':
      return fact.validity.kind === 'AtContent' && fact.validity.hash === basis.hash;
    default:
      return absurd(basis);
  }
}

export function verifiedFact(fact: Fact, evidence: EventRef): Fact {
  return { ...fact, status: { kind: 'verified', evidence } };
}

export function retractedFact(fact: Fact, event: EventRef, reason: ReasonText): Fact {
  return { ...fact, status: { kind: 'retracted', event, reason } };
}

export function supersededFact(fact: Fact, by: FactId, at: Millis): Fact {
  return { ...fact, validity: { kind: 'Superseded', by, at } };
}

/** A read by id, which is all that folding the log needs. */
export interface FactById {
  byId(id: FactId): Option<Fact>;
}
