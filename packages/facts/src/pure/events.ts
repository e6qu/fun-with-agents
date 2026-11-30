// Facts are events (D32). The store is a projection of these five events, and
// this module is the fold: what each event does to that projection.

import { absurd, err, none, ok, some } from '@fwa/core';
import type { EventSeq, Millis, Option, Result } from '@fwa/core';
import type { FactId, PredicateName, ReasonText } from './brands.ts';
import { initialValidity, retractedFact, supersededFact, verifiedFact } from './fact.ts';
import type { Author, EventRef, Fact, FactById, Origin, Triple, ValidityBasis } from './fact.ts';
import { registerPredicate } from './vocabulary.ts';
import type { Predicate, Vocabulary } from './vocabulary.ts';

/** An event in the project-memory actor's log. `seq` is its place in that log. */
export type FactEvent =
  | {
      readonly kind: 'fact_asserted';
      readonly seq: EventSeq;
      readonly at: Millis;
      readonly id: FactId;
      readonly triple: Triple;
      readonly author: Author;
      readonly origin: Origin;
      readonly basis: ValidityBasis;
    }
  | {
      readonly kind: 'fact_verified';
      readonly seq: EventSeq;
      readonly at: Millis;
      readonly fact: FactId;
      readonly evidence: EventRef;
      readonly author: Author;
    }
  | {
      readonly kind: 'fact_superseded';
      readonly seq: EventSeq;
      readonly at: Millis;
      readonly fact: FactId;
      readonly supersededBy: FactId;
    }
  | {
      readonly kind: 'fact_retracted';
      readonly seq: EventSeq;
      readonly at: Millis;
      readonly fact: FactId;
      readonly reason: ReasonText;
      readonly author: Author;
    }
  | {
      readonly kind: 'predicate_registered';
      readonly seq: EventSeq;
      readonly at: Millis;
      readonly predicate: Predicate;
      readonly author: Author;
    };

export type FactEventKind = FactEvent['kind'];

/** The event in the author's own conversation that an author acted from. */
export function authorEvent(author: Author): EventRef {
  return { actor: author.conversation, seq: author.event };
}

/** The fact a `fact_asserted` event brings into being. */
export function assertedFact(event: Extract<FactEvent, { readonly kind: 'fact_asserted' }>): Fact {
  return {
    id: event.id,
    triple: event.triple,
    provenance: { ...event.author, at: event.at },
    origin: event.origin,
    status: { kind: 'asserted' },
    validity: initialValidity(event.basis, event.at),
  };
}

/** What one event changes in the projection. */
export type ProjectionChange =
  | { readonly kind: 'FactAdded'; readonly seq: EventSeq; readonly fact: Fact }
  | { readonly kind: 'FactChanged'; readonly fact: Fact }
  | { readonly kind: 'PredicateAdded'; readonly seq: EventSeq; readonly predicate: Predicate };

/** A log that cannot be folded. This is damage, not a domain failure. */
export type LogFault =
  | { readonly kind: 'DuplicateFact'; readonly seq: EventSeq; readonly fact: FactId }
  | { readonly kind: 'MissingFact'; readonly seq: EventSeq; readonly fact: FactId }
  | { readonly kind: 'DuplicatePredicate'; readonly seq: EventSeq; readonly predicate: PredicateName }
  | { readonly kind: 'UnreadableEvent'; readonly seq: EventSeq; readonly path: string; readonly expected: string; readonly found: string }
  | { readonly kind: 'OutOfOrder'; readonly seq: EventSeq; readonly expected: EventSeq };

function changeExisting(
  facts: FactById,
  seq: EventSeq,
  id: FactId,
  change: (fact: Fact) => Fact,
): Result<ProjectionChange, LogFault> {
  const found = facts.byId(id);
  if (found.kind === 'None') return err({ kind: 'MissingFact', seq, fact: id });
  return ok({ kind: 'FactChanged', fact: change(found.value) });
}

/**
 * The projection step: the single change `event` makes, given the vocabulary
 * and facts folded so far. Facts are added and their status or validity moves
 * on; nothing is ever removed (F4).
 */
export function projectEvent(vocabulary: Vocabulary, facts: FactById, event: FactEvent): Result<ProjectionChange, LogFault> {
  switch (event.kind) {
    case 'fact_asserted':
      if (facts.byId(event.id).kind === 'Some') return err({ kind: 'DuplicateFact', seq: event.seq, fact: event.id });
      return ok({ kind: 'FactAdded', seq: event.seq, fact: assertedFact(event) });
    case 'fact_verified':
      return changeExisting(facts, event.seq, event.fact, (fact) => verifiedFact(fact, event.evidence));
    case 'fact_superseded':
      return changeExisting(facts, event.seq, event.fact, (fact) => supersededFact(fact, event.supersededBy, event.at));
    case 'fact_retracted':
      return changeExisting(facts, event.seq, event.fact, (fact) => retractedFact(fact, authorEvent(event.author), event.reason));
    case 'predicate_registered':
      if (vocabulary.predicates.has(event.predicate.name)) {
        return err({ kind: 'DuplicatePredicate', seq: event.seq, predicate: event.predicate.name });
      }
      return ok({ kind: 'PredicateAdded', seq: event.seq, predicate: event.predicate });
    default:
      return absurd(event);
  }
}

/** The whole projection as a value: the vocabulary and every fact, in the order asserted. */
export interface Projection {
  readonly vocabulary: Vocabulary;
  readonly facts: readonly Fact[];
}

/** Folds a log into a projection, starting from the repository's vocabulary. */
export function foldEvents(seed: Vocabulary, events: readonly FactEvent[]): Result<Projection, LogFault> {
  let vocabulary = seed;
  const order: FactId[] = [];
  const byId = new Map<FactId, Fact>();
  const lookup: FactById = {
    byId: (id): Option<Fact> => {
      const fact = byId.get(id);
      return fact === undefined ? none : some(fact);
    },
  };
  for (const event of events) {
    const change = projectEvent(vocabulary, lookup, event);
    if (!change.ok) return change;
    switch (change.value.kind) {
      case 'FactAdded':
        order.push(change.value.fact.id);
        byId.set(change.value.fact.id, change.value.fact);
        break;
      case 'FactChanged':
        byId.set(change.value.fact.id, change.value.fact);
        break;
      case 'PredicateAdded': {
        const next = registerPredicate(vocabulary, change.value.predicate);
        if (!next.ok) return err({ kind: 'DuplicatePredicate', seq: event.seq, predicate: next.error.predicate });
        vocabulary = next.value;
        break;
      }
      default:
        return absurd(change.value);
    }
  }
  const facts: Fact[] = [];
  for (const id of order) {
    const fact = byId.get(id);
    if (fact !== undefined) facts.push(fact);
  }
  return ok({ vocabulary, facts });
}
