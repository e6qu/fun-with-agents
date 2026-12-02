import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrayFactIndex, assertCommand, decide, indexedCommand, makePredicate, seedVocabulary } from '../src/index.ts';
import type { AssertOutcome, Fact, FactEvent, Reply } from '../src/index.ts';
import {
  concept,
  contentHash,
  conversation,
  decision,
  describe,
  draft,
  draftAt,
  eventRef,
  factId,
  file,
  indexerName,
  indexerVersion,
  must,
  mustFail,
  nonEmptyOf,
  pred,
  PureMemory,
  reason,
  symbol,
  task,
  text,
} from './support.ts';

function outcomes(reply: Reply): readonly AssertOutcome[] {
  assert.equal(reply.kind, 'Asserted');
  return reply.kind === 'Asserted' ? reply.outcomes : [];
}

function only<T>(items: readonly T[]): T {
  const [first] = items;
  assert.equal(items.length, 1);
  if (first === undefined) throw new Error('expected exactly one item');
  return first;
}

function kinds(events: readonly FactEvent[]): readonly string[] {
  return events.map((event) => event.kind);
}

function byId(facts: readonly Fact[], id: string): Fact {
  return only(facts.filter((fact) => fact.id === id));
}

test('asserting adds a fact that records who, from where, when, its origin and its status', () => {
  const memory = new PureMemory();
  const reply = must(
    memory.run(assertCommand({ facts: [draft(file('/src/a.ts'), 'imports', file('/src/b.ts'), 'user_stated')] }, memory.stamp(7, 1000, 'main.2'))),
  );
  const outcome = only(outcomes(reply));
  assert.deepEqual(outcome, {
    kind: 'Added',
    superseded: [],
    fact: {
      id: 'main.2#7.0',
      triple: { subject: file('/src/a.ts'), predicate: 'imports', object: file('/src/b.ts') },
      provenance: { agent: 'main', conversation: 'main.2', event: 7, at: 1000 },
      origin: { kind: 'user_stated' },
      status: { kind: 'asserted' },
      validity: { kind: 'Since', at: 1000 },
    },
  });
  assert.deepEqual(memory.log, [
    {
      kind: 'fact_asserted',
      seq: 0,
      at: 1000,
      id: 'main.2#7.0',
      triple: { subject: file('/src/a.ts'), predicate: 'imports', object: file('/src/b.ts') },
      author: { agent: 'main', conversation: 'main.2', event: 7 },
      origin: { kind: 'user_stated' },
      basis: { kind: 'Timed' },
    },
  ]);
  assert.deepEqual(memory.facts(), [outcome.fact]);
});

test('asserting a fact that is already known returns the existing fact and records nothing', () => {
  const memory = new PureMemory();
  const facts = nonEmptyOf([draft(file('/src/a.ts'), 'imports', file('/src/b.ts'))]);
  const first = only(outcomes(must(memory.run(assertCommand({ facts }, memory.stamp(1, 1000))))));
  const again = only(outcomes(must(memory.run(assertCommand({ facts }, memory.stamp(9, 5000, 'main.3'))))));
  assert.equal(again.kind, 'AlreadyKnown');
  assert.deepEqual(again.fact, first.fact);
  assert.equal(memory.log.length, 1);
});

test('the same fact twice in one call is added once', () => {
  const memory = new PureMemory();
  const same = draft(concept('auth'), 'relates_to', concept('sessions'));
  const reply = outcomes(must(memory.run(assertCommand({ facts: [same, draft(file('/a'), 'imports', file('/b')), same] }, memory.stamp(1, 10)))));
  assert.deepEqual(
    reply.map((outcome) => [outcome.kind, outcome.fact.id]),
    [
      ['Added', 'main#1.0'],
      ['Added', 'main#1.1'],
      ['AlreadyKnown', 'main#1.0'],
    ],
  );
  assert.deepEqual(kinds(memory.log), ['fact_asserted', 'fact_asserted']);
});

test('one fact that is not a triple refuses the whole assertion', () => {
  const memory = new PureMemory();
  const unknown = mustFail(
    memory.run(assertCommand({ facts: [draft(file('/a'), 'imports', file('/b')), draft(file('/a'), 'frobnicates', file('/b'))] }, memory.stamp(1, 10))),
  );
  assert.deepEqual(unknown, { kind: 'InvalidFact', index: 1, cause: { kind: 'UnknownPredicate', predicate: 'frobnicates' } });
  const wrongKind = mustFail(memory.run(assertCommand({ facts: [draft(concept('auth'), 'calls', symbol('login', 'x'))] }, memory.stamp(1, 10))));
  assert.deepEqual(wrongKind, {
    kind: 'InvalidFact',
    index: 0,
    cause: { kind: 'SubjectKindNotAllowed', predicate: 'calls', found: 'Concept', allowed: ['Symbol'] },
  });
  assert.equal(memory.log.length, 0);
});

test('a new fact on a one-to-one predicate supersedes the current one', () => {
  const memory = new PureMemory();
  const first = only(outcomes(must(memory.run(assertCommand({ facts: [draft(concept('auth'), 'labelled', text('Auth'))] }, memory.stamp(1, 100))))));
  const second = only(
    outcomes(must(memory.run(assertCommand({ facts: [draft(concept('auth'), 'labelled', text('Authentication'))] }, memory.stamp(2, 200))))),
  );
  assert.equal(second.kind, 'Added');
  assert.deepEqual(second.kind === 'Added' ? second.superseded : [], [first.fact.id]);
  assert.equal(second.fact.id, 'main#2.0');
  assert.deepEqual(kinds(memory.log), ['fact_asserted', 'fact_asserted', 'fact_superseded']);
  assert.deepEqual(memory.log[2], { kind: 'fact_superseded', seq: 2, at: 200, fact: 'main#1.0', supersededBy: 'main#2.0' });

  const facts = memory.facts();
  assert.equal(facts.length, 2, 'the superseded fact is still there');
  assert.deepEqual(byId(facts, 'main#1.0').validity, { kind: 'Superseded', by: 'main#2.0', at: 200 });
  assert.deepEqual(byId(facts, 'main#1.0').status, { kind: 'asserted' });
  assert.deepEqual(byId(facts, 'main#2.0').validity, { kind: 'Since', at: 200 });

  // Going back to the first label is a new fact that supersedes the second.
  const third = only(outcomes(must(memory.run(assertCommand({ facts: [draft(concept('auth'), 'labelled', text('Auth'))] }, memory.stamp(3, 300))))));
  assert.deepEqual([third.kind, third.fact.id], ['Added', 'main#3.0']);
  assert.deepEqual(third.kind === 'Added' ? third.superseded : [], ['main#2.0']);
  assert.deepEqual(
    memory.facts().map((fact) => fact.validity.kind),
    ['Superseded', 'Superseded', 'Since'],
  );
});

test('two facts on a one-to-one predicate in one call leave the later one current', () => {
  const memory = new PureMemory();
  const reply = outcomes(
    must(
      memory.run(
        assertCommand(
          { facts: [draft(decision('D-1'), 'decided_in', conversation('main')), draft(decision('D-1'), 'decided_in', conversation('main.1'))] },
          memory.stamp(1, 100),
        ),
      ),
    ),
  );
  assert.deepEqual(
    reply.map((outcome) => [outcome.kind, outcome.fact.id, outcome.fact.validity.kind]),
    [
      ['Added', 'main#1.0', 'Superseded'],
      ['Added', 'main#1.1', 'Since'],
    ],
  );
  assert.deepEqual(kinds(memory.log), ['fact_asserted', 'fact_asserted', 'fact_superseded']);
  assert.deepEqual(
    memory.log.map((event) => event.seq),
    [0, 1, 2],
  );
});

test('a many predicate keeps every object, and a one-to-one predicate is per subject', () => {
  const memory = new PureMemory();
  must(
    memory.run(
      assertCommand(
        {
          facts: [
            draft(file('/a'), 'imports', file('/b')),
            draft(file('/a'), 'imports', file('/c')),
            draft(concept('one'), 'labelled', text('Same label')),
            draft(concept('two'), 'labelled', text('Same label')),
          ],
        },
        memory.stamp(1, 100),
      ),
    ),
  );
  assert.deepEqual(kinds(memory.log), ['fact_asserted', 'fact_asserted', 'fact_asserted', 'fact_asserted']);
  assert.ok(memory.facts().every((fact) => fact.validity.kind === 'Since'));
});

test('retracting records the event and the reason, and deletes nothing', () => {
  const memory = new PureMemory();
  must(memory.run(assertCommand({ facts: [draft(file('/a'), 'imports', file('/b'))] }, memory.stamp(1, 100))));
  const before = only(memory.facts());
  const reply = must(memory.run({ kind: 'Retract', stamp: memory.stamp(5, 500, 'main.1'), fact: before.id, reason: reason('the import was removed') }));
  const retracted: Fact = { ...before, status: { kind: 'retracted', event: eventRef('main.1', 5), reason: reason('the import was removed') } };
  assert.deepEqual(reply, { kind: 'Retracted', fact: retracted });
  assert.deepEqual(memory.log[1], {
    kind: 'fact_retracted',
    seq: 1,
    at: 500,
    fact: 'main#1.0',
    reason: 'the import was removed',
    author: { agent: 'main', conversation: 'main.1', event: 5 },
  });
  assert.deepEqual(memory.facts(), [retracted], 'the fact is still in the store');

  const twice = mustFail(memory.run({ kind: 'Retract', stamp: memory.stamp(6, 600), fact: before.id, reason: reason('again') }));
  assert.deepEqual(twice, { kind: 'AlreadyRetracted', fact: 'main#1.0' });
  const unknown = mustFail(memory.run({ kind: 'Retract', stamp: memory.stamp(6, 600), fact: factId('main#99.0'), reason: reason('x') }));
  assert.deepEqual(unknown, { kind: 'UnknownFact', fact: 'main#99.0' });
  assert.equal(memory.log.length, 2);

  // Asserted again, it is a new fact; the retracted one stays as it was.
  const again = only(outcomes(must(memory.run(assertCommand({ facts: [draft(file('/a'), 'imports', file('/b'))] }, memory.stamp(7, 700))))));
  assert.deepEqual([again.kind, again.fact.id], ['Added', 'main#7.0']);
  assert.deepEqual(
    memory.facts().map((fact) => fact.status.kind),
    ['retracted', 'asserted'],
  );
});

test('verifying records the evidence event, and only a current, unverified fact can be verified', () => {
  const memory = new PureMemory();
  must(
    memory.run(
      assertCommand({ facts: [draft(file('/a'), 'imports', file('/b')), draft(concept('auth'), 'labelled', text('Auth'))] }, memory.stamp(1, 100)),
    ),
  );
  const reply = must(memory.run({ kind: 'Verify', stamp: memory.stamp(2, 200), fact: factId('main#1.0'), evidence: eventRef('main.4', 12) }));
  assert.equal(reply.kind, 'Verified');
  assert.deepEqual(byId(memory.facts(), 'main#1.0').status, { kind: 'verified', evidence: { actor: 'main.4', seq: 12 } });
  assert.deepEqual(memory.log[2], {
    kind: 'fact_verified',
    seq: 2,
    at: 200,
    fact: 'main#1.0',
    evidence: { actor: 'main.4', seq: 12 },
    author: { agent: 'main', conversation: 'main', event: 2 },
  });

  const twice = mustFail(memory.run({ kind: 'Verify', stamp: memory.stamp(3, 300), fact: factId('main#1.0'), evidence: eventRef('main', 3) }));
  assert.deepEqual(twice, { kind: 'AlreadyVerified', fact: 'main#1.0' });
  const unknown = mustFail(memory.run({ kind: 'Verify', stamp: memory.stamp(3, 300), fact: factId('main#8.0'), evidence: eventRef('main', 3) }));
  assert.deepEqual(unknown, { kind: 'UnknownFact', fact: 'main#8.0' });

  must(memory.run(assertCommand({ facts: [draft(concept('auth'), 'labelled', text('Authentication'))] }, memory.stamp(4, 400))));
  const superseded = mustFail(memory.run({ kind: 'Verify', stamp: memory.stamp(5, 500), fact: factId('main#1.1'), evidence: eventRef('main', 5) }));
  assert.deepEqual(superseded, { kind: 'NotCurrent', fact: 'main#1.1', because: 'Superseded' });

  must(memory.run({ kind: 'Retract', stamp: memory.stamp(6, 600), fact: factId('main#1.0'), reason: reason('wrong') }));
  const retracted = mustFail(memory.run({ kind: 'Verify', stamp: memory.stamp(7, 700), fact: factId('main#1.0'), evidence: eventRef('main', 7) }));
  assert.deepEqual(retracted, { kind: 'NotCurrent', fact: 'main#1.0', because: 'Retracted' });
});

test('registering a predicate is an event, and facts can use it afterwards', () => {
  const memory = new PureMemory();
  const before = mustFail(memory.run(assertCommand({ facts: [draft(task('T-1'), 'owned_by', concept('platform team'))] }, memory.stamp(1, 100))));
  assert.equal(before.kind, 'InvalidFact');

  const owned = makePredicate(pred('owned_by'), describe('The object is responsible for the subject.'), ['Task'], ['Concept', 'Agent'], 'OneToOne');
  const reply = must(memory.run({ kind: 'Register', stamp: memory.stamp(2, 200), predicate: owned }));
  assert.deepEqual(reply, { kind: 'Registered', predicate: owned });
  assert.deepEqual(memory.log, [
    { kind: 'predicate_registered', seq: 0, at: 200, predicate: owned, author: { agent: 'main', conversation: 'main', event: 2 } },
  ]);
  must(memory.run(assertCommand({ facts: [draft(task('T-1'), 'owned_by', concept('platform team'))] }, memory.stamp(3, 300))));

  assert.deepEqual(mustFail(memory.run({ kind: 'Register', stamp: memory.stamp(4, 400), predicate: owned })), {
    kind: 'PredicateExists',
    predicate: 'owned_by',
  });
  const seedClash = makePredicate(pred('imports'), describe('Another meaning.'), ['Concept'], ['Concept'], 'Many');
  assert.deepEqual(mustFail(memory.run({ kind: 'Register', stamp: memory.stamp(4, 400), predicate: seedClash })), {
    kind: 'PredicateExists',
    predicate: 'imports',
  });
  assert.equal(memory.log.length, 2);
});

test('fact ids come from the conversation, its event and an ordinal, and never collide', () => {
  const memory = new PureMemory();
  // Code mode can make several calls from one event of the caller: the ordinal carries on.
  for (let call = 0; call < 5; call++) {
    must(
      memory.run(
        assertCommand(
          { facts: [draft(file(`/f${call}`), 'imports', file('/shared')), draft(file(`/f${call}`), 'imports', file('/other'))] },
          memory.stamp(3, 100 + call),
        ),
      ),
    );
  }
  must(memory.run(assertCommand({ facts: [draft(file('/z'), 'imports', file('/shared'))] }, memory.stamp(3, 100, 'main.1'))));
  const ids = memory.facts().map((fact) => fact.id);
  assert.deepEqual(ids, [...Array.from({ length: 10 }, (_, ordinal) => `main#3.${ordinal}`), 'main.1#3.0']);
});

test('indexer facts carry the indexer, its version and the content hash, and old content keeps its facts', () => {
  const memory = new PureMemory();
  const index = (content: string, event: number) =>
    indexedCommand(
      {
        indexer: indexerName('typescript'),
        version: indexerVersion('5.9.2'),
        contentHash: contentHash(content),
        triples: [{ subject: file('/src/a.ts'), predicate: pred('defines'), object: symbol('login', content) }],
      },
      memory.stamp(event, event * 100),
    );
  const first = only(outcomes(must(memory.run(index('version one', 1)))));
  assert.deepEqual(first.fact.origin, { kind: 'derived_by_indexer', indexer: 'typescript', version: '5.9.2' });
  assert.deepEqual(first.fact.validity, { kind: 'AtContent', hash: contentHash('version one') });

  assert.equal(only(outcomes(must(memory.run(index('version one', 2))))).kind, 'AlreadyKnown', 'the same content is indexed once');
  assert.equal(only(outcomes(must(memory.run(index('version two', 3))))).kind, 'Added', 'new content is indexed again');
  assert.deepEqual(
    memory.facts().map((fact) => fact.validity),
    [
      { kind: 'AtContent', hash: contentHash('version one') },
      { kind: 'AtContent', hash: contentHash('version two') },
    ],
    'facts for the old hash stay, attached to the old content',
  );

  // The same triple asserted by an agent, to hold from now, is a different fact from the one valid at a content.
  const timed = only(
    outcomes(must(memory.run(assertCommand({ facts: [draft(file('/src/a.ts'), 'defines', symbol('login', 'version one'))] }, memory.stamp(4, 400))))),
  );
  assert.equal(timed.kind, 'Added');
  const sameContent = only(
    outcomes(
      must(memory.run(assertCommand({ facts: [draftAt(file('/src/a.ts'), 'defines', symbol('login', 'version one'), 'version one')] }, memory.stamp(5, 500)))),
    ),
  );
  assert.deepEqual([sameContent.kind, sameContent.fact.id], ['AlreadyKnown', first.fact.id]);
});

test('an indexer fact without a content, and two objects for one subject at one content, are refused', () => {
  const { vocabulary, facts } = new PureMemory().projection();
  const memory = new PureMemory();
  const withoutContent = mustFail(
    decide(
      vocabulary,
      {
        kind: 'Assert',
        stamp: memory.stamp(1, 100),
        facts: [
          {
            subject: file('/a'),
            predicate: pred('imports'),
            object: file('/b'),
            origin: { kind: 'derived_by_indexer', indexer: indexerName('typescript'), version: indexerVersion('1') },
            basis: { kind: 'Timed' },
          },
        ],
      },
      arrayFactIndex(facts),
    ),
  );
  assert.deepEqual(withoutContent, { kind: 'IndexerFactWithoutContent', index: 0 });

  must(memory.run(assertCommand({ facts: [draftAt(file('/a'), 'labelled', text('one'), 'content')] }, memory.stamp(1, 100))));
  const conflict = mustFail(memory.run(assertCommand({ facts: [draftAt(file('/a'), 'labelled', text('two'), 'content')] }, memory.stamp(2, 200))));
  assert.deepEqual(conflict, { kind: 'OneToOneConflict', index: 0, predicate: 'labelled', existing: 'main#1.0' });
  must(memory.run(assertCommand({ facts: [draftAt(file('/a'), 'labelled', text('two'), 'other content')] }, memory.stamp(3, 300))));
  assert.equal(memory.facts().length, 2);
});

test('deciding is deterministic and leaves its inputs alone', () => {
  const memory = new PureMemory();
  must(memory.run(assertCommand({ facts: [draft(concept('auth'), 'labelled', text('Auth'))] }, memory.stamp(1, 100))));
  const { vocabulary, facts } = memory.projection();
  const snapshot = JSON.stringify(facts);
  const command = assertCommand(
    { facts: [draft(concept('auth'), 'labelled', text('Authentication')), draft(concept('auth'), 'relates_to', concept('sessions'))] },
    memory.stamp(2, 200),
  );
  const one = decide(vocabulary, command, arrayFactIndex(facts));
  const two = decide(vocabulary, command, arrayFactIndex(facts));
  assert.deepEqual(one, two);
  assert.equal(JSON.stringify(facts), snapshot);
  assert.equal(vocabulary, seedVocabulary);
});

test('after any history every asserted fact is still in the store', () => {
  const memory = new PureMemory();
  must(
    memory.run(
      assertCommand(
        { facts: [draft(concept('auth'), 'labelled', text('one')), draft(file('/a'), 'imports', file('/b')), draft(file('/b'), 'imports', file('/c'))] },
        memory.stamp(1, 100),
      ),
    ),
  );
  must(memory.run(assertCommand({ facts: [draft(concept('auth'), 'labelled', text('two'))] }, memory.stamp(2, 200))));
  must(memory.run({ kind: 'Retract', stamp: memory.stamp(3, 300), fact: factId('main#1.1'), reason: reason('gone') }));
  must(memory.run({ kind: 'Verify', stamp: memory.stamp(4, 400), fact: factId('main#1.2'), evidence: eventRef('main', 4) }));
  must(memory.run({ kind: 'Retract', stamp: memory.stamp(5, 500), fact: factId('main#1.0'), reason: reason('was wrong all along') }));
  const asserted = memory.log.filter((event) => event.kind === 'fact_asserted').length;
  assert.equal(asserted, 4);
  assert.deepEqual(
    memory.facts().map((fact) => [fact.id, fact.status.kind, fact.validity.kind]),
    [
      ['main#1.0', 'retracted', 'Superseded'],
      ['main#1.1', 'retracted', 'Since'],
      ['main#1.2', 'verified', 'Since'],
      ['main#2.0', 'asserted', 'Since'],
    ],
  );
});
