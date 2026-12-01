// The registered predicate vocabulary (D30, 22.3). A predicate states which
// node kinds it may connect; a triple outside the vocabulary does not parse.

import { err, isNonEmpty, none, ok, some } from '@fwa/core';
import type { NonEmptyArray, Option, Result } from '@fwa/core';
import { PredicateDescription, PredicateName } from './brands.ts';
import { NODE_KINDS } from './node.ts';
import type { NodeKind } from './node.ts';

/**
 * `OneToOne`: a subject has at most one current fact with this predicate, so a
 * new one supersedes the current one. `Many`: any number.
 */
export type Cardinality = 'OneToOne' | 'Many';

export interface Predicate {
  readonly name: PredicateName;
  readonly description: PredicateDescription;
  /** Node kinds allowed as subject, each once, in canonical order. */
  readonly subjects: NonEmptyArray<NodeKind>;
  /** Node kinds allowed as object, each once, in canonical order. */
  readonly objects: NonEmptyArray<NodeKind>;
  readonly cardinality: Cardinality;
}

/** Each kind once, in the order of `NODE_KINDS`. */
export function canonicalKinds(kinds: NonEmptyArray<NodeKind>): NonEmptyArray<NodeKind> {
  const ordered = NODE_KINDS.filter((kind) => kinds.includes(kind));
  return isNonEmpty(ordered) ? ordered : kinds;
}

export function makePredicate(
  name: PredicateName,
  description: PredicateDescription,
  subjects: NonEmptyArray<NodeKind>,
  objects: NonEmptyArray<NodeKind>,
  cardinality: Cardinality,
): Predicate {
  return { name, description, subjects: canonicalKinds(subjects), objects: canonicalKinds(objects), cardinality };
}

/** The predicates known to a project, in the order they were registered. */
export interface Vocabulary {
  readonly predicates: ReadonlyMap<PredicateName, Predicate>;
}

export const emptyVocabulary: Vocabulary = { predicates: new Map() };

export function lookupPredicate(vocabulary: Vocabulary, name: PredicateName): Option<Predicate> {
  const found = vocabulary.predicates.get(name);
  return found === undefined ? none : some(found);
}

export function listPredicates(vocabulary: Vocabulary): readonly Predicate[] {
  return [...vocabulary.predicates.values()];
}

export interface PredicateExists {
  readonly kind: 'PredicateExists';
  readonly predicate: PredicateName;
}

/** Adds a predicate. A name that is already registered is an error: a predicate never changes. */
export function registerPredicate(vocabulary: Vocabulary, predicate: Predicate): Result<Vocabulary, PredicateExists> {
  if (vocabulary.predicates.has(predicate.name)) return err({ kind: 'PredicateExists', predicate: predicate.name });
  const predicates = new Map(vocabulary.predicates);
  predicates.set(predicate.name, makePredicate(predicate.name, predicate.description, predicate.subjects, predicate.objects, predicate.cardinality));
  return ok({ predicates });
}

// --- seed vocabulary ----------------------------------------------------------

function seed(
  name: string,
  description: string,
  subjects: NonEmptyArray<NodeKind>,
  objects: NonEmptyArray<NodeKind>,
  cardinality: Cardinality,
): Predicate {
  if (!PredicateName.is(name)) throw new Error(`seed predicate has a malformed name: ${name}`);
  if (!PredicateDescription.is(description)) throw new Error(`seed predicate ${name} has a malformed description`);
  return makePredicate(name, description, subjects, objects, cardinality);
}

/** Everything that is not a literal value. */
const THINGS: NonEmptyArray<NodeKind> = [
  'Concept',
  'File',
  'Symbol',
  'Conversation',
  'Event',
  'Agent',
  'WorkflowNode',
  'Task',
  'Decision',
  'BugRecord',
];

const SEED: readonly Predicate[] = [
  seed(
    'part_of',
    'The subject is a part of the object: a symbol of a file, a file of a module, a subtask of a task.',
    ['Concept', 'File', 'Symbol', 'Event', 'WorkflowNode', 'Task'],
    ['Concept', 'File', 'Symbol', 'Conversation', 'Agent', 'Task'],
    'Many',
  ),
  seed(
    'depends_on',
    'The subject needs the object in order to work or to be done.',
    ['Concept', 'File', 'Symbol', 'Task', 'Decision'],
    ['Concept', 'File', 'Symbol', 'Task', 'Decision'],
    'Many',
  ),
  seed('imports', 'The subject file imports the object: a file, or a module named by a concept.', ['File'], ['File', 'Concept'], 'Many'),
  seed('defines', 'The subject file defines the object symbol.', ['File'], ['Symbol'], 'Many'),
  seed('calls', 'The subject symbol calls the object symbol.', ['Symbol'], ['Symbol'], 'Many'),
  seed(
    'references',
    'The subject mentions or uses the object without calling it.',
    ['File', 'Symbol'],
    ['File', 'Symbol', 'Concept'],
    'Many',
  ),
  seed('tests', 'The subject is a test of the object.', ['File', 'Symbol'], ['File', 'Symbol', 'Concept'], 'Many'),
  seed(
    'supersedes',
    'The subject replaces the object, which no longer applies.',
    ['Concept', 'Task', 'Decision'],
    ['Concept', 'Task', 'Decision'],
    'Many',
  ),
  seed(
    'caused_by',
    'The subject happened because of the object.',
    ['Concept', 'Event', 'Task', 'BugRecord'],
    ['Concept', 'File', 'Symbol', 'Event', 'Task', 'Decision', 'BugRecord'],
    'Many',
  ),
  seed(
    'blocks',
    'The object cannot proceed until the subject is resolved.',
    ['Concept', 'Task', 'Decision', 'BugRecord'],
    ['Concept', 'Task', 'Decision'],
    'Many',
  ),
  seed('decided_in', 'The subject decision was made in the object conversation or event.', ['Decision'], ['Conversation', 'Event'], 'OneToOne'),
  seed('relates_to', 'The subject and the object are connected in a way no other predicate states.', THINGS, THINGS, 'Many'),
  seed('labelled', 'The object literal is the label of the subject. A node has one label at a time.', THINGS, ['Literal'], 'OneToOne'),
  // Not in the list of 22.3: the code indexers' own record of what they have read (22.7, D34).
  seed(
    'indexed_by',
    'The subject file was read by the object, a code indexer named with its version. The fact holds for the content that was read.',
    ['File'],
    ['Concept'],
    'Many',
  ),
];

function seedVocabularyOf(predicates: readonly Predicate[]): Vocabulary {
  let vocabulary = emptyVocabulary;
  for (const predicate of predicates) {
    const next = registerPredicate(vocabulary, predicate);
    if (!next.ok) throw new Error(`seed predicate registered twice: ${predicate.name}`);
    vocabulary = next.value;
  }
  return vocabulary;
}

/** The vocabulary every project starts with (22.3). */
export const seedVocabulary: Vocabulary = seedVocabularyOf(SEED);

function seedName(name: string): PredicateName {
  if (PredicateName.is(name)) return name;
  throw new Error(`malformed predicate name: ${name}`);
}

/** The predicate that gives a node its label in the map view (22.5). */
export const LABELLED: PredicateName = seedName('labelled');
