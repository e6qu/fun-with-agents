// The project-memory actor's decisions (D31, D32). `decide` is pure: given the
// vocabulary, a command and a read interface over the facts so far, it returns
// the events to append and the reply to give, or a typed refusal. The imperative
// shell appends the events and updates the projection in one transaction.
// Time, the next log sequence number and the caller's identity arrive as data.

import { absurd, err, EventSeq, none, ok, some } from '@fwa/core';
import type { Millis, NonEmptyArray, Option, Result } from '@fwa/core';
import { FactId } from './brands.ts';
import type { PredicateName, ReasonText } from './brands.ts';
import { assertedFact, authorEvent } from './events.ts';
import type { FactEvent } from './events.ts';
import { checkTriple, hasBasis, isCurrent, retractedFact, supersededFact, verifiedFact } from './fact.ts';
import type { Author, EventRef, Fact, FactById, FactError, Origin, ValidityBasis } from './fact.ts';
import type { FactIndex } from './fact-index.ts';
import { nodeKey } from './node.ts';
import type { GraphNode, NodeKey } from './node.ts';
import { lookupPredicate, makePredicate, registerPredicate } from './vocabulary.ts';
import type { Predicate, Vocabulary } from './vocabulary.ts';

/** Who is asking, when, and the next free sequence number in the project-memory log. */
export interface Stamp extends Author {
  readonly at: Millis;
  readonly seq: EventSeq;
}

/** A fact someone wants asserted. It is not a `Triple` until `decide` has checked it against the vocabulary. */
export interface FactProposal {
  readonly subject: GraphNode;
  readonly predicate: PredicateName;
  readonly object: GraphNode;
  readonly origin: Origin;
  readonly basis: ValidityBasis;
}

export type Command =
  | { readonly kind: 'Assert'; readonly stamp: Stamp; readonly facts: NonEmptyArray<FactProposal> }
  | { readonly kind: 'Retract'; readonly stamp: Stamp; readonly fact: FactId; readonly reason: ReasonText }
  | { readonly kind: 'Verify'; readonly stamp: Stamp; readonly fact: FactId; readonly evidence: EventRef }
  | { readonly kind: 'Register'; readonly stamp: Stamp; readonly predicate: Predicate };

export type AssertOutcome =
  /** A new fact. `superseded` lists the facts it replaced on a one-to-one predicate. */
  | { readonly kind: 'Added'; readonly fact: Fact; readonly superseded: readonly FactId[] }
  | { readonly kind: 'AlreadyKnown'; readonly fact: Fact };

export type Reply =
  /** One outcome per proposed fact, in the order proposed. */
  | { readonly kind: 'Asserted'; readonly outcomes: readonly AssertOutcome[] }
  | { readonly kind: 'Retracted'; readonly fact: Fact }
  | { readonly kind: 'Verified'; readonly fact: Fact }
  | { readonly kind: 'Registered'; readonly predicate: Predicate };

export interface Decision {
  readonly events: readonly FactEvent[];
  readonly reply: Reply;
}

function author(stamp: Stamp): Author {
  return { agent: stamp.agent, conversation: stamp.conversation, event: stamp.event };
}

function seqAfter(first: EventSeq, offset: number): EventSeq {
  const seq = first + offset;
  if (EventSeq.is(seq)) return seq;
  throw new Error('the project-memory log ran out of sequence numbers');
}

/**
 * The first ordinal not yet used by a fact asserted from this event of this
 * conversation. Ordinals are handed out without gaps, so the used ones are
 * `0..n-1` and `n` is found by doubling and then halving.
 */
function firstFreeOrdinal(facts: FactById, stamp: Stamp): number {
  const taken = (ordinal: number): boolean =>
    facts.byId(FactId.derive(stamp.conversation, stamp.event, ordinal)).kind === 'Some';
  if (!taken(0)) return 0;
  let low = 0;
  let high = 1;
  while (taken(high)) {
    low = high;
    high *= 2;
  }
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (taken(middle)) low = middle;
    else high = middle;
  }
  return high;
}

function firstWhere<T>(items: Iterable<T>, wanted: (item: T) => boolean): Option<T> {
  for (const item of items) {
    if (wanted(item)) return some(item);
  }
  return none;
}

/** A fact added earlier in the same command, with the key of its object. */
interface Pending {
  readonly fact: Fact;
  readonly object: NodeKey;
}

type OutcomeDraft =
  | { readonly kind: 'Added'; readonly id: FactId; readonly superseded: readonly FactId[] }
  | { readonly kind: 'KnownInCommand'; readonly id: FactId }
  | { readonly kind: 'KnownInStore'; readonly fact: Fact };

function decideAssert(
  vocabulary: Vocabulary,
  stamp: Stamp,
  proposals: NonEmptyArray<FactProposal>,
  index: FactIndex,
): Result<Decision, FactError> {
  const events: FactEvent[] = [];
  const pending = new Map<FactId, Pending>();
  // The facts of this command by predicate and subject, so a large batch is not compared pairwise.
  const pendingAbout = new Map<string, FactId[]>();
  const about = (predicate: PredicateName, subject: NodeKey): readonly Pending[] => {
    const found: Pending[] = [];
    for (const id of pendingAbout.get(`${predicate} ${subject}`) ?? []) {
      const entry = pending.get(id);
      if (entry !== undefined) found.push(entry);
    }
    return found;
  };
  const supersededInStore = new Set<FactId>();
  const drafts: OutcomeDraft[] = [];
  let ordinal = firstFreeOrdinal(index, stamp);
  const nextSeq = (): EventSeq => seqAfter(stamp.seq, events.length);

  for (let i = 0; i < proposals.length; i++) {
    const proposal = proposals[i];
    if (proposal === undefined) continue;
    const checked = checkTriple(vocabulary, proposal.subject, proposal.predicate, proposal.object);
    if (!checked.ok) return err({ kind: 'InvalidFact', index: i, cause: checked.error });
    const triple = checked.value;
    const predicate = lookupPredicate(vocabulary, triple.predicate);
    if (predicate.kind === 'None') return err({ kind: 'InvalidFact', index: i, cause: { kind: 'UnknownPredicate', predicate: triple.predicate } });
    const basis = proposal.basis;
    if (proposal.origin.kind === 'derived_by_indexer' && basis.kind === 'Timed') {
      return err({ kind: 'IndexerFactWithoutContent', index: i });
    }
    const subject = nodeKey(triple.subject);
    const object = nodeKey(triple.object);
    const standsOn = (fact: Fact): boolean => isCurrent(fact) && hasBasis(fact, basis);

    // The same triple on the same basis is already a current fact: nothing to add.
    const knownHere = firstWhere(about(triple.predicate, subject), (entry) => entry.object === object && standsOn(entry.fact));
    if (knownHere.kind === 'Some') {
      drafts.push({ kind: 'KnownInCommand', id: knownHere.value.fact.id });
      continue;
    }
    const knownInStore = firstWhere(index.byTriple(triple, 'Current'), (fact) => !supersededInStore.has(fact.id) && standsOn(fact));
    if (knownInStore.kind === 'Some') {
      drafts.push({ kind: 'KnownInStore', fact: knownInStore.value });
      continue;
    }

    // What a one-to-one predicate already says about this subject, on the same basis.
    const rivals: Fact[] = [];
    if (predicate.value.cardinality === 'OneToOne') {
      for (const fact of index.bySubject(triple.subject, { kind: 'Only', predicates: [triple.predicate] }, 'Current')) {
        if (!supersededInStore.has(fact.id) && standsOn(fact)) rivals.push(fact);
      }
      for (const entry of about(triple.predicate, subject)) {
        if (standsOn(entry.fact)) rivals.push(entry.fact);
      }
    }
    const [rival] = rivals;
    if (rival !== undefined && basis.kind === 'AtContent') {
      // A content is what it is: two objects for one subject at one content is a contradiction, not a change over time.
      return err({ kind: 'OneToOneConflict', index: i, predicate: triple.predicate, existing: rival.id });
    }

    const id = FactId.derive(stamp.conversation, stamp.event, ordinal);
    ordinal += 1;
    const asserted: Extract<FactEvent, { readonly kind: 'fact_asserted' }> = {
      kind: 'fact_asserted',
      seq: nextSeq(),
      at: stamp.at,
      id,
      triple,
      author: author(stamp),
      origin: proposal.origin,
      basis,
    };
    events.push(asserted);
    pending.set(id, { fact: assertedFact(asserted), object });
    const slot = `${triple.predicate} ${subject}`;
    const sharing = pendingAbout.get(slot);
    if (sharing === undefined) pendingAbout.set(slot, [id]);
    else sharing.push(id);

    const superseded: FactId[] = [];
    for (const old of rivals) {
      events.push({ kind: 'fact_superseded', seq: nextSeq(), at: stamp.at, fact: old.id, supersededBy: id });
      superseded.push(old.id);
      const inCommand = pending.get(old.id);
      if (inCommand === undefined) supersededInStore.add(old.id);
      else pending.set(old.id, { ...inCommand, fact: supersededFact(inCommand.fact, id, stamp.at) });
    }
    drafts.push({ kind: 'Added', id, superseded });
  }

  // Outcomes show each fact as the command leaves it.
  const outcomes: AssertOutcome[] = [];
  for (const draft of drafts) {
    switch (draft.kind) {
      case 'Added': {
        const entry = pending.get(draft.id);
        if (entry === undefined) throw new Error('an added fact is missing from its own command');
        outcomes.push({ kind: 'Added', fact: entry.fact, superseded: draft.superseded });
        break;
      }
      case 'KnownInCommand': {
        const entry = pending.get(draft.id);
        if (entry === undefined) throw new Error('a known fact is missing from its own command');
        outcomes.push({ kind: 'AlreadyKnown', fact: entry.fact });
        break;
      }
      case 'KnownInStore':
        outcomes.push({ kind: 'AlreadyKnown', fact: draft.fact });
        break;
      default:
        return absurd(draft);
    }
  }
  return ok({ events, reply: { kind: 'Asserted', outcomes } });
}

function decideRetract(stamp: Stamp, id: FactId, reason: ReasonText, index: FactIndex): Result<Decision, FactError> {
  const found = index.byId(id);
  if (found.kind === 'None') return err({ kind: 'UnknownFact', fact: id });
  if (found.value.status.kind === 'retracted') return err({ kind: 'AlreadyRetracted', fact: id });
  const by = author(stamp);
  return ok({
    events: [{ kind: 'fact_retracted', seq: stamp.seq, at: stamp.at, fact: id, reason, author: by }],
    reply: { kind: 'Retracted', fact: retractedFact(found.value, authorEvent(by), reason) },
  });
}

function decideVerify(stamp: Stamp, id: FactId, evidence: EventRef, index: FactIndex): Result<Decision, FactError> {
  const found = index.byId(id);
  if (found.kind === 'None') return err({ kind: 'UnknownFact', fact: id });
  const fact = found.value;
  switch (fact.status.kind) {
    case 'retracted':
      return err({ kind: 'NotCurrent', fact: id, because: 'Retracted' });
    case 'verified':
      return err({ kind: 'AlreadyVerified', fact: id });
    case 'asserted':
      break;
    default:
      return absurd(fact.status);
  }
  if (fact.validity.kind === 'Superseded') return err({ kind: 'NotCurrent', fact: id, because: 'Superseded' });
  return ok({
    events: [{ kind: 'fact_verified', seq: stamp.seq, at: stamp.at, fact: id, evidence, author: author(stamp) }],
    reply: { kind: 'Verified', fact: verifiedFact(fact, evidence) },
  });
}

function decideRegister(vocabulary: Vocabulary, stamp: Stamp, proposed: Predicate): Result<Decision, FactError> {
  const predicate = makePredicate(proposed.name, proposed.description, proposed.subjects, proposed.objects, proposed.cardinality);
  const registered = registerPredicate(vocabulary, predicate);
  if (!registered.ok) return registered;
  return ok({
    events: [{ kind: 'predicate_registered', seq: stamp.seq, at: stamp.at, predicate, author: author(stamp) }],
    reply: { kind: 'Registered', predicate },
  });
}

/**
 * Decides what a command does. Nothing is deleted or rewritten (F4): every
 * outcome is new events. An `Assert` is all or nothing: one proposal that is
 * not a triple refuses the whole command.
 */
export function decide(vocabulary: Vocabulary, command: Command, index: FactIndex): Result<Decision, FactError> {
  switch (command.kind) {
    case 'Assert':
      return decideAssert(vocabulary, command.stamp, command.facts, index);
    case 'Retract':
      return decideRetract(command.stamp, command.fact, command.reason, index);
    case 'Verify':
      return decideVerify(command.stamp, command.fact, command.evidence, index);
    case 'Register':
      return decideRegister(vocabulary, command.stamp, command.predicate);
    default:
      return absurd(command);
  }
}
