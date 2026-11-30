import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CalendarDate,
  checkTriple,
  ConceptLabel,
  FactId,
  listPredicates,
  lookupPredicate,
  makePredicate,
  NODE_KINDS,
  nodeKey,
  parseSearchText,
  parseTriple,
  PredicateName,
  QueryCursor,
  registerPredicate,
  sameNode,
  seedVocabulary,
} from '../src/index.ts';
import type { GraphNode } from '../src/index.ts';
import {
  actor,
  agentNode,
  booleanLiteral,
  bug,
  concept,
  conversation,
  dateLiteral,
  decision,
  describe,
  eventNode,
  file,
  must,
  mustFail,
  numberLiteral,
  pred,
  seq,
  symbol,
  task,
  text,
  workflowNode,
} from './support.ts';

test('the seed vocabulary holds the predicates of design 22.3, in order, then the indexers\' own (22.7)', () => {
  assert.deepEqual(
    listPredicates(seedVocabulary).map((predicate) => predicate.name),
    ['part_of', 'depends_on', 'imports', 'defines', 'calls', 'references', 'tests', 'supersedes', 'caused_by', 'blocks', 'decided_in', 'relates_to', 'labelled', 'indexed_by'],
  );
  for (const predicate of listPredicates(seedVocabulary)) {
    for (const kind of [...predicate.subjects, ...predicate.objects]) assert.ok(NODE_KINDS.includes(kind));
    assert.notEqual(predicate.description, '');
  }
  const cardinality = (name: string): string => {
    const found = lookupPredicate(seedVocabulary, pred(name));
    assert.equal(found.kind, 'Some');
    return found.kind === 'Some' ? found.value.cardinality : '';
  };
  assert.equal(cardinality('labelled'), 'OneToOne');
  assert.equal(cardinality('decided_in'), 'OneToOne');
  assert.equal(cardinality('imports'), 'Many');
});

test('a triple that conforms to the vocabulary parses', () => {
  const triple = must(checkTriple(seedVocabulary, file('/src/a.ts'), pred('imports'), file('/src/b.ts')));
  assert.deepEqual(triple, { subject: file('/src/a.ts'), predicate: pred('imports'), object: file('/src/b.ts') });
  assert.equal(parseTriple, checkTriple);
});

test('an unregistered predicate is a typed parse error', () => {
  const error = mustFail(checkTriple(seedVocabulary, file('/src/a.ts'), pred('frobnicates'), file('/src/b.ts')));
  assert.deepEqual(error, { kind: 'UnknownPredicate', predicate: 'frobnicates' });
});

test('a predicate with the wrong node kinds is a typed parse error naming what is allowed', () => {
  const subject = mustFail(checkTriple(seedVocabulary, concept('auth'), pred('imports'), file('/src/b.ts')));
  assert.deepEqual(subject, { kind: 'SubjectKindNotAllowed', predicate: 'imports', found: 'Concept', allowed: ['File'] });
  const object = mustFail(checkTriple(seedVocabulary, file('/src/a.ts'), pred('defines'), file('/src/b.ts')));
  assert.deepEqual(object, { kind: 'ObjectKindNotAllowed', predicate: 'defines', found: 'File', allowed: ['Symbol'] });
  const literalSubject = mustFail(checkTriple(seedVocabulary, text('x'), pred('relates_to'), concept('auth')));
  assert.equal(literalSubject.kind, 'SubjectKindNotAllowed');
});

test('a malformed predicate name is not a predicate name at all', () => {
  for (const name of ['', 'Imports', 'has space', '1st', 'a-b', 'x'.repeat(65)]) {
    assert.equal(PredicateName.parse(name).ok, false, name);
  }
});

test('registering adds a predicate, and a name that exists is an error', () => {
  const owns = makePredicate(pred('owned_by'), describe('The object agent is responsible for the subject.'), ['Task', 'File', 'Task'], ['Agent'], 'OneToOne');
  assert.deepEqual(owns.subjects, ['File', 'Task'], 'kinds are held once each, in canonical order');
  const extended = must(registerPredicate(seedVocabulary, owns));
  assert.deepEqual(lookupPredicate(extended, pred('owned_by')), { kind: 'Some', value: owns });
  assert.equal(lookupPredicate(seedVocabulary, pred('owned_by')).kind, 'None', 'the vocabulary it was added to is unchanged');
  assert.equal(listPredicates(extended).length, listPredicates(seedVocabulary).length + 1);
  must(checkTriple(extended, task('T-1'), pred('owned_by'), agentNode('main.1')));

  assert.deepEqual(mustFail(registerPredicate(extended, owns)), { kind: 'PredicateExists', predicate: 'owned_by' });
  const clash = makePredicate(pred('imports'), describe('Something else.'), ['Concept'], ['Concept'], 'Many');
  assert.deepEqual(mustFail(registerPredicate(seedVocabulary, clash)), { kind: 'PredicateExists', predicate: 'imports' });
});

test('every node kind has a key, and different nodes have different keys', () => {
  const nodes: readonly GraphNode[] = [
    concept('auth'),
    concept('Auth'),
    file('/src/auth'),
    file('/src/a.ts'),
    symbol('login', 'content one'),
    symbol('login', 'content two'),
    conversation('main'),
    conversation('main.1'),
    eventNode('main', 1),
    eventNode('main', 11),
    eventNode('main.1', 1),
    agentNode('main'),
    workflowNode('main'),
    task('T-1'),
    decision('T-1'),
    bug('T-1'),
    text('1'),
    text('true'),
    text('2024-02-29'),
    text(''),
    numberLiteral(1),
    numberLiteral(1.5),
    dateLiteral('2024-02-29'),
    booleanLiteral(true),
    booleanLiteral(false),
  ];
  const keys = nodes.map(nodeKey);
  assert.equal(new Set(keys).size, nodes.length);
  assert.deepEqual([...new Set(nodes.map((node) => node.kind))], [...NODE_KINDS]);
  assert.equal(nodeKey(file('/src/a.ts')), 'File:/src/a.ts');
  assert.ok(sameNode(symbol('login', 'content one'), symbol('login', 'content one')));
  assert.ok(!sameNode(symbol('login', 'content one'), symbol('login', 'content two')));
  assert.ok(sameNode(numberLiteral(0), numberLiteral(-0)));
});

test('refined values are made only by their parsers', () => {
  assert.equal(CalendarDate.parse('2024-02-29').ok, true);
  for (const date of ['2023-02-29', '2024-13-01', '2024-00-10', '2024-04-31', '24-01-01', '2024-1-1', '2024-01-01T00:00:00Z']) {
    assert.equal(CalendarDate.parse(date).ok, false, date);
  }
  for (const label of ['', ' auth', 'auth ', 'two\nlines', 'x'.repeat(201)]) {
    assert.equal(ConceptLabel.parse(label).ok, false, JSON.stringify(label));
  }
  assert.equal(FactId.derive(actor('main.1'), seq(42), 3), 'main.1#42.3');
  assert.equal(FactId.derive(actor('main.1'), seq(42), 3), FactId.derive(actor('main.1'), seq(42), 3));
  for (const id of ['main', 'main#1', 'main#1.', 'main#01.0', '#1.0', 'main#1.0 ', 'ma in#1.0']) {
    assert.equal(FactId.parse(id).ok, false, id);
  }
  assert.equal(QueryCursor.offset(QueryCursor.at(40)), 40);
  assert.equal(QueryCursor.parse('40').ok, false);
});

test('search text becomes lower-case words, and text without a word is an error', () => {
  assert.deepEqual(must(parseSearchText('  Auth-Flow, auth  2FA ')), ['auth', 'flow', '2fa']);
  assert.equal(parseSearchText(' -- ').ok, false);
  assert.equal(parseSearchText('x'.repeat(65)).ok, false);
});
