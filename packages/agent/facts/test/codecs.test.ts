import assert from 'node:assert/strict';
import { test } from 'node:test';
import { none, some } from '@fwa/core';
import type { TypeShape } from '@fwa/core';
import { parseJson, toJsonSchema } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import {
  assertInputCodec,
  assertOutputCodec,
  factCodec,
  factErrorCodec,
  factEventCodec,
  indexedFactsCodec,
  listPredicates,
  logFaultCodec,
  makePredicate,
  mapInputCodec,
  mapOutputCodec,
  neighboursInputCodec,
  neighboursOutputCodec,
  nodeCodec,
  parseSearchText,
  pathInputCodec,
  pathOutputCodec,
  predicateCodec,
  queryInputCodec,
  queryOutputCodec,
  registerInputCodec,
  registerOutputCodec,
  retractInputCodec,
  retractOutputCodec,
  searchInputCodec,
  searchOutputCodec,
  seedVocabulary,
  verifyInputCodec,
  verifyOutputCodec,
  vocabularyInputCodec,
  vocabularyOutputCodec,
} from '../src/index.ts';
import type {
  AssertInput,
  AssertOutput,
  Fact,
  FactError,
  FactEvent,
  GraphNode,
  IndexedFacts,
  LogFault,
  MapInput,
  MapNode,
  MapOutput,
  NeighboursInput,
  NeighboursOutput,
  PathInput,
  PathOutput,
  QueryInput,
  QueryOutput,
  RegisterInput,
  RetractInput,
  SearchInput,
  SearchOutput,
  VerifyInput,
  VocabularyEntry,
  VocabularyOutput,
} from '../src/index.ts';
import {
  actor,
  agentNode,
  booleanLiteral,
  bug,
  concept,
  contentHash,
  conversation,
  cursor,
  dateLiteral,
  decision,
  describe,
  draft,
  draftAt,
  eventNode,
  eventRef,
  factId,
  file,
  graphName,
  indexerName,
  indexerVersion,
  millis,
  n,
  numberLiteral,
  pattern,
  positive,
  pred,
  reason,
  seq,
  symbol,
  task,
  text,
  v,
  variable,
  workflowNode,
} from './support.ts';

function roundTrips<T>(name: string, codec: Codec<T>, values: readonly T[]): void {
  for (const value of values) {
    const encoded = codec.encode(value);
    const parsed = parseJson(codec, encoded);
    assert.ok(parsed.ok, `${name}: ${encoded} did not parse: ${parsed.ok ? '' : `${parsed.error.path} expected ${parsed.error.expected}`}`);
    assert.deepEqual(parsed.value, value, name);
    assert.equal(codec.encode(parsed.value), encoded, name);
  }
}

function rejects<T>(name: string, codec: Codec<T>, cases: readonly (readonly [string, string])[]): void {
  for (const [input, path] of cases) {
    const parsed = parseJson(codec, input);
    assert.equal(parsed.ok, false, `${name}: ${input} should not parse`);
    if (!parsed.ok) assert.equal(parsed.error.path, path, `${name}: ${input} expected ${parsed.error.expected}, found ${parsed.error.found}`);
  }
}

const nodes: readonly GraphNode[] = [
  concept('auth flow'),
  file('/src/a.ts'),
  symbol('Session.refresh', 'content'),
  conversation('main.1'),
  eventNode('main.1', 42),
  agentNode('main'),
  workflowNode('wf.build'),
  task('T-1'),
  decision('D-7'),
  bug('BUG-2024:3'),
  text('a "quoted" label\nwith two lines'),
  text(''),
  numberLiteral(-12.5),
  numberLiteral(0),
  dateLiteral('2024-02-29'),
  booleanLiteral(false),
];

function fact(id: string, subject: GraphNode, predicate: string, object: GraphNode, extra: Partial<Pick<Fact, 'origin' | 'status' | 'validity'>> = {}): Fact {
  return {
    id: factId(id),
    triple: { subject, predicate: pred(predicate), object },
    provenance: { agent: actor('main'), conversation: actor('main.1'), event: seq(4), at: millis(1700000000000) },
    origin: { kind: 'agent_observed' },
    status: { kind: 'asserted' },
    validity: { kind: 'Since', at: millis(1700000000000) },
    ...extra,
  };
}

const facts: readonly Fact[] = [
  fact('main.1#4.0', file('/src/a.ts'), 'imports', file('/src/b.ts')),
  fact('main.1#4.1', file('/src/a.ts'), 'imports', concept('react'), { origin: { kind: 'user_stated' }, status: { kind: 'verified', evidence: eventRef('main', 9) } }),
  fact('main.1#4.2', concept('auth'), 'labelled', text('Auth'), {
    origin: { kind: 'from_untrusted_content' },
    status: { kind: 'retracted', event: eventRef('main.2', 3), reason: reason('it was "wrong"') },
    validity: { kind: 'Superseded', by: factId('main.1#9.0'), at: millis(1700000001000) },
  }),
  fact('main.1#4.3', file('/src/a.ts'), 'defines', symbol('login', 'content'), {
    origin: { kind: 'derived_by_indexer', indexer: indexerName('typescript'), version: indexerVersion('5.9.2') },
    validity: { kind: 'AtContent', hash: contentHash('content') },
  }),
];

const [plain, verified, untrusted, indexed] = facts;
if (plain === undefined || verified === undefined || untrusted === undefined || indexed === undefined) throw new Error('fixture facts are missing');

test('nodes read as pleasant JSON and round-trip', () => {
  roundTrips('node', nodeCodec, nodes);
  assert.equal(nodeCodec.encode(file('/src/a.ts')), '{"kind":"File","path":"/src/a.ts"}');
  assert.equal(nodeCodec.encode(text('hello')), '{"kind":"Literal","value":{"kind":"Text","text":"hello"}}');
  assert.equal(nodeCodec.encode(eventNode('main', 3)), '{"kind":"Event","actor":"main","seq":3}');
  rejects('node', nodeCodec, [
    ['{"kind":"Folder","path":"/src"}', '$.kind'],
    ['{"kind":"File","path":"src/a.ts"}', '$.path'],
    ['{"kind":"File","path":"/src/../a.ts"}', '$.path'],
    ['{"kind":"File"}', '$.path'],
    ['{"kind":"File","path":"/a","label":"x"}', '$.label'],
    ['{"kind":"Symbol","name":"f","contentHash":"abc"}', '$.contentHash'],
    ['{"kind":"Event","actor":"main","seq":-1}', '$.seq'],
    ['{"kind":"Event","actor":"main","seq":1.5}', '$.seq'],
    ['{"kind":"Concept","label":""}', '$.label'],
    ['{"kind":"Literal","value":{"kind":"Date","date":"2023-02-29"}}', '$.value.date'],
    ['{"kind":"Literal","value":{"kind":"Number","value":"3"}}', '$.value.value'],
    ['{"kind":"Literal","value":{"kind":"Colour","value":"red"}}', '$.value.kind'],
    ['{"kind":"Literal","value":"hello"}', '$.value'],
    ['"File:/src/a.ts"', '$'],
    ['[]', '$'],
  ]);
});

test('facts, predicates, events and errors round-trip', () => {
  roundTrips('fact', factCodec, facts);
  roundTrips('predicate', predicateCodec, listPredicates(seedVocabulary));
  const unordered = parseJson(
    predicateCodec,
    '{"name":"owned_by","description":"Who owns it.","subjects":["Task","File","Task"],"objects":["Agent"],"cardinality":"OneToOne"}',
  );
  assert.ok(unordered.ok);
  assert.deepEqual(unordered.value.subjects, ['File', 'Task'], 'kinds are held once each, in canonical order');
  rejects('predicate', predicateCodec, [
    ['{"name":"Owned-By","description":"x","subjects":["Task"],"objects":["Agent"],"cardinality":"Many"}', '$.name'],
    ['{"name":"owned_by","description":"x","subjects":[],"objects":["Agent"],"cardinality":"Many"}', '$.subjects'],
    ['{"name":"owned_by","description":"x","subjects":["Task"],"objects":["Person"],"cardinality":"Many"}', '$.objects[0]'],
    ['{"name":"owned_by","description":"x","subjects":["Task"],"objects":["Agent"],"cardinality":"OneToMany"}', '$.cardinality'],
    ['{"name":"owned_by","description":"","subjects":["Task"],"objects":["Agent"],"cardinality":"Many"}', '$.description'],
  ]);

  const author = { agent: actor('main'), conversation: actor('main.1'), event: seq(4) };
  const events: readonly FactEvent[] = [
    { kind: 'fact_asserted', seq: seq(0), at: millis(10), id: plain.id, triple: plain.triple, author, origin: { kind: 'agent_observed' }, basis: { kind: 'Timed' } },
    {
      kind: 'fact_asserted',
      seq: seq(1),
      at: millis(11),
      id: indexed.id,
      triple: indexed.triple,
      author,
      origin: indexed.origin,
      basis: { kind: 'AtContent', hash: contentHash('content') },
    },
    { kind: 'fact_verified', seq: seq(2), at: millis(12), fact: plain.id, evidence: eventRef('main', 9), author },
    { kind: 'fact_superseded', seq: seq(3), at: millis(13), fact: plain.id, supersededBy: indexed.id },
    { kind: 'fact_retracted', seq: seq(4), at: millis(14), fact: plain.id, reason: reason('no longer true'), author },
    {
      kind: 'predicate_registered',
      seq: seq(5),
      at: millis(15),
      predicate: makePredicate(pred('owned_by'), describe('Who owns it.'), ['Task'], ['Agent', 'Concept'], 'OneToOne'),
      author,
    },
  ];
  roundTrips('event', factEventCodec, events);
  assert.deepEqual(new Set(events.map((event) => event.kind)).size, 5);
  rejects('event', factEventCodec, [
    ['{"kind":"fact_deleted","seq":1,"at":1,"fact":"main#1.0"}', '$.kind'],
    ['{"kind":"fact_retracted","seq":1,"at":1,"fact":"main#1.0","reason":"  ","author":{"agent":"a","conversation":"a","event":1}}', '$.reason'],
    ['{"kind":"fact_superseded","seq":1,"at":1,"fact":"main#1.0","supersededBy":"nope"}', '$.supersededBy'],
    ['{"kind":"fact_verified","seq":1,"at":1,"fact":"main#1.0","evidence":{"actor":"main"},"author":{"agent":"a","conversation":"a","event":1}}', '$.evidence.seq'],
  ]);

  const errors: readonly FactError[] = [
    { kind: 'UnknownPredicate', predicate: pred('frobnicates') },
    { kind: 'SubjectKindNotAllowed', predicate: pred('imports'), found: 'Concept', allowed: ['File'] },
    { kind: 'ObjectKindNotAllowed', predicate: pred('defines'), found: 'File', allowed: ['Symbol'] },
    { kind: 'InvalidFact', index: 2, cause: { kind: 'UnknownPredicate', predicate: pred('frobnicates') } },
    { kind: 'IndexerFactWithoutContent', index: 0 },
    { kind: 'OneToOneConflict', index: 1, predicate: pred('labelled'), existing: plain.id },
    { kind: 'PredicateExists', predicate: pred('imports') },
    { kind: 'UnknownFact', fact: plain.id },
    { kind: 'AlreadyRetracted', fact: plain.id },
    { kind: 'AlreadyVerified', fact: plain.id },
    { kind: 'NotCurrent', fact: plain.id, because: 'Superseded' },
    { kind: 'TooManyPatterns', limit: positive(4), found: 9 },
    { kind: 'DepthOverLimit', limit: positive(4), found: positive(9) },
    { kind: 'InvalidPattern', index: 0, cause: { kind: 'ObjectKindNotAllowed', predicate: pred('defines'), found: 'File', allowed: ['Symbol'] } },
    { kind: 'WriteDenied', agent: actor('main.reader') },
    { kind: 'ReadOnlyFact', fact: plain.id, graph: graphName('conversations') },
    { kind: 'ReadOnlyPredicate', predicate: pred('spawned'), graph: graphName('conversations') },
  ];
  roundTrips('error', factErrorCodec, errors);
  const faults: readonly LogFault[] = [
    { kind: 'DuplicateFact', seq: seq(3), fact: plain.id },
    { kind: 'MissingFact', seq: seq(3), fact: plain.id },
    { kind: 'DuplicatePredicate', seq: seq(3), predicate: pred('imports') },
    { kind: 'UnreadableEvent', seq: seq(3), path: '$.fact', expected: 'a fact id', found: 'text "x"' },
    { kind: 'OutOfOrder', seq: seq(5), expected: seq(3) },
  ];
  roundTrips('log fault', logFaultCodec, faults);
});

test('facts.assert: input and output', () => {
  const inputs: readonly AssertInput[] = [
    { facts: [draft(file('/src/a.ts'), 'imports', file('/src/b.ts'))] },
    {
      facts: [
        draft(concept('auth'), 'labelled', text('Auth'), 'user_stated'),
        draft(concept('auth'), 'relates_to', concept('from a web page'), 'from_untrusted_content'),
        draftAt(file('/src/a.ts'), 'defines', symbol('login', 'content'), 'content'),
      ],
    },
  ];
  roundTrips('facts.assert input', assertInputCodec, inputs);

  // What a model writes.
  const typed = parseJson(
    assertInputCodec,
    '{"facts":[{"subject":{"kind":"File","path":"/src/a.ts"},"predicate":"imports","object":{"kind":"File","path":"/src/b.ts"},"origin":"agent_observed"}]}',
  );
  assert.ok(typed.ok);
  assert.deepEqual(typed.value, inputs[0]);
  assert.deepEqual(typed.value.facts[0].atContent, none);

  rejects('facts.assert input', assertInputCodec, [
    ['{"facts":[]}', '$.facts'],
    ['{}', '$.facts'],
    ['{"facts":[{"subject":{"kind":"File","path":"/a"},"predicate":"imports","object":{"kind":"File","path":"/b"}}]}', '$.facts[0].origin'],
    ['{"facts":[{"subject":{"kind":"File","path":"/a"},"predicate":"imports","object":{"kind":"File","path":"/b"},"origin":"derived_by_indexer"}]}', '$.facts[0].origin'],
    ['{"facts":[{"subject":{"kind":"File","path":"/a"},"predicate":"Imports!","object":{"kind":"File","path":"/b"},"origin":"user_stated"}]}', '$.facts[0].predicate'],
    ['{"facts":[{"subject":{"kind":"File","path":"/a"},"predicate":"imports","object":{"kind":"File","path":"b"},"origin":"user_stated"}]}', '$.facts[0].object.path'],
    ['{"facts":[{"subject":"/a","predicate":"imports","object":{"kind":"File","path":"/b"},"origin":"user_stated"}]}', '$.facts[0].subject'],
    [
      '{"facts":[{"subject":{"kind":"File","path":"/a"},"predicate":"imports","object":{"kind":"File","path":"/b"},"origin":"user_stated","atContent":"not a hash"}]}',
      '$.facts[0].atContent',
    ],
    ['{"facts":[{"subject":{"kind":"File","path":"/a"},"predicate":"imports","object":{"kind":"File","path":"/b"},"origin":"user_stated","verified":true}]}', '$.facts[0].verified'],
    ['{"facts":[],"extra":1}', '$.facts'],
    ['not json', '$'],
  ]);

  const outputs: readonly AssertOutput[] = [
    { results: [] },
    {
      results: [
        { kind: 'Added', fact: plain, superseded: [] },
        { kind: 'Added', fact: verified, superseded: [factId('main#1.0'), factId('main#1.1')] },
        { kind: 'AlreadyKnown', fact: untrusted },
        { kind: 'AlreadyKnown', fact: indexed },
      ],
    },
  ];
  roundTrips('facts.assert output', assertOutputCodec, outputs);
  assert.match(assertOutputCodec.encode({ results: [{ kind: 'AlreadyKnown', fact: untrusted }] }), /"origin":\{"kind":"from_untrusted_content"\}/);
  rejects('facts.assert output', assertOutputCodec, [
    ['{"results":[{"kind":"Added","fact":{}}]}', '$.results[0].fact.id'],
    ['{"results":[{"kind":"Replaced"}]}', '$.results[0].kind'],
  ]);
});

test('indexer output is parsed like any other input', () => {
  const values: readonly IndexedFacts[] = [
    {
      indexer: indexerName('typescript'),
      version: indexerVersion('5.9.2'),
      contentHash: contentHash('content'),
      triples: [
        { subject: file('/src/a.ts'), predicate: pred('defines'), object: symbol('login', 'content') },
        { subject: symbol('login', 'content'), predicate: pred('calls'), object: symbol('connect', 'other') },
      ],
    },
  ];
  roundTrips('indexed facts', indexedFactsCodec, values);
  rejects('indexed facts', indexedFactsCodec, [
    ['{"indexer":"typescript","version":"1","contentHash":"zz","triples":[]}', '$.contentHash'],
    [`{"indexer":"typescript","version":"1","contentHash":"${contentHash('c')}","triples":[]}`, '$.triples'],
    [`{"indexer":"TypeScript!","version":"1","contentHash":"${contentHash('c')}","triples":[]}`, '$.indexer'],
    [
      `{"indexer":"typescript","version":"1","contentHash":"${contentHash('c')}","triples":[{"subject":{"kind":"File","path":"/a"},"predicate":"defines","object":{"kind":"Symbol","name":""}}]}`,
      '$.triples[0].object.name',
    ],
  ]);
});

test('facts.retract and facts.verify: input and output', () => {
  const retracts: readonly RetractInput[] = [{ fact: factId('main#3.0'), reason: reason('the file was deleted') }];
  roundTrips('facts.retract input', retractInputCodec, retracts);
  rejects('facts.retract input', retractInputCodec, [
    ['{"fact":"main#3.0"}', '$.reason'],
    ['{"fact":"main#3.0","reason":""}', '$.reason'],
    ['{"fact":"3","reason":"x"}', '$.fact'],
    ['{"fact":"main#3.0","reason":"x","force":true}', '$.force'],
  ]);
  roundTrips('facts.retract output', retractOutputCodec, [{ fact: untrusted }, { fact: plain }]);
  rejects('facts.retract output', retractOutputCodec, [['{"fact":null}', '$.fact']]);

  const verifies: readonly VerifyInput[] = [{ fact: factId('main#3.0'), evidence: eventRef('main.1', 17) }];
  roundTrips('facts.verify input', verifyInputCodec, verifies);
  assert.equal(verifyInputCodec.encode({ fact: factId('main#3.0'), evidence: eventRef('main.1', 17) }), '{"fact":"main#3.0","evidence":{"actor":"main.1","seq":17}}');
  rejects('facts.verify input', verifyInputCodec, [
    ['{"fact":"main#3.0"}', '$.evidence'],
    ['{"fact":"main#3.0","evidence":{"actor":"main.1"}}', '$.evidence.seq'],
    ['{"fact":"main#3.0","evidence":{"actor":"not an actor","seq":1}}', '$.evidence.actor'],
    ['{"fact":"main#3.0","evidence":"main.1#17"}', '$.evidence'],
  ]);
  roundTrips('facts.verify output', verifyOutputCodec, [{ fact: verified }]);
  rejects('facts.verify output', verifyOutputCodec, [['{}', '$.fact']]);
});

test('facts.query: input and output', () => {
  const inputs: readonly QueryInput[] = [
    { patterns: [pattern(v('f'), 'imports', v('g'))], include: 'Current', cursor: none },
    {
      patterns: [pattern(v('f'), 'imports', n(file('/src/b.ts'))), pattern(n(concept('auth')), 'labelled', v('label_1')), pattern(v('f'), 'defines', v('s'))],
      include: 'All',
      cursor: some(cursor('r40')),
    },
    { patterns: [pattern(n(file('/a')), 'imports', n(file('/b')))], include: 'WithRetracted', cursor: none },
    { patterns: [pattern(v('x'), 'relates_to', v('x'))], include: 'WithSuperseded', cursor: none },
  ];
  roundTrips('facts.query input', queryInputCodec, inputs);

  const typed = parseJson(
    queryInputCodec,
    '{"patterns":[{"subject":"?f","predicate":"imports","object":{"kind":"File","path":"/src/b.ts"}}],"include":"Current"}',
  );
  assert.ok(typed.ok);
  assert.deepEqual(typed.value, { patterns: [pattern(v('f'), 'imports', n(file('/src/b.ts')))], include: 'Current', cursor: none });

  rejects('facts.query input', queryInputCodec, [
    ['{"patterns":[],"include":"Current"}', '$.patterns'],
    ['{"patterns":[{"subject":"?f","predicate":"imports","object":"?g"}]}', '$.include'],
    ['{"patterns":[{"subject":"?f","predicate":"imports","object":"?g"}],"include":"Everything"}', '$.include'],
    ['{"patterns":[{"subject":"?f","predicate":"imports","object":"?g"}],"include":true}', '$.include'],
    ['{"patterns":[{"subject":"f","predicate":"imports","object":"?g"}],"include":"Current"}', '$.patterns[0].subject'],
    ['{"patterns":[{"subject":"?f","predicate":"imports","object":"?"}],"include":"Current"}', '$.patterns[0].object'],
    ['{"patterns":[{"subject":"?f","predicate":"imports","object":"?Big"}],"include":"Current"}', '$.patterns[0].object'],
    ['{"patterns":[{"subject":"?f","predicate":"?p","object":"?g"}],"include":"Current"}', '$.patterns[0].predicate'],
    ['{"patterns":[{"subject":"?f","predicate":"imports","object":{"kind":"File"}}],"include":"Current"}', '$.patterns[0].object.path'],
    ['{"patterns":[{"subject":"?f","predicate":"imports","object":"?g"}],"include":"Current","cursor":"page 2"}', '$.cursor'],
    ['{"patterns":[{"subject":"?f","predicate":"imports","object":"?g"}],"include":"Current","limit":5}', '$.limit'],
    ['{"patterns":[{"subject":"?f","predicate":"imports"}],"include":"Current"}', '$.patterns[0].object'],
  ]);

  const outputs: readonly QueryOutput[] = [
    { kind: 'Complete', rows: [] },
    {
      kind: 'Complete',
      rows: [
        { bindings: [{ variable: variable('f'), node: file('/src/a.ts') }, { variable: variable('label_1'), node: text('Auth') }], facts: [plain, untrusted] },
        { bindings: [], facts: [indexed] },
      ],
    },
    { kind: 'Truncated', rows: [{ bindings: [{ variable: variable('f'), node: file('/src/a.ts') }], facts: [verified] }], cursor: cursor('r1') },
  ];
  roundTrips('facts.query output', queryOutputCodec, outputs);
  const [, withBindings] = outputs;
  assert.ok(withBindings !== undefined);
  assert.match(queryOutputCodec.encode(withBindings), /"bindings":\[\{"variable":"\?f","node":\{"kind":"File","path":"\/src\/a.ts"\}\}/);
  rejects('facts.query output', queryOutputCodec, [
    ['{"kind":"Truncated","rows":[]}', '$.cursor'],
    ['{"kind":"Complete","rows":[{"bindings":[{"variable":"f","node":{"kind":"File","path":"/a"}}],"facts":[]}]}', '$.rows[0].bindings[0].variable'],
    ['{"kind":"Complete","rows":[],"cursor":"r1"}', '$.cursor'],
    ['{"kind":"Partial","rows":[]}', '$.kind'],
  ]);
});

test('facts.neighbours and facts.path: input and output', () => {
  const inputs: readonly NeighboursInput[] = [
    { node: file('/src/a.ts'), depth: positive(1), include: 'Current', cursor: none },
    { node: concept('auth'), depth: positive(3), include: 'All', cursor: some(cursor('r25')) },
  ];
  roundTrips('facts.neighbours input', neighboursInputCodec, inputs);
  rejects('facts.neighbours input', neighboursInputCodec, [
    ['{"node":{"kind":"File","path":"/a"},"depth":0,"include":"Current"}', '$.depth'],
    ['{"node":{"kind":"File","path":"/a"},"depth":1.5,"include":"Current"}', '$.depth'],
    ['{"node":{"kind":"File","path":"/a"},"include":"Current"}', '$.depth'],
    ['{"node":"/a","depth":1,"include":"Current"}', '$.node'],
    ['{"node":{"kind":"File","path":"/a"},"depth":1}', '$.include'],
  ]);
  const outputs: readonly NeighboursOutput[] = [
    { kind: 'Complete', facts: [] },
    { kind: 'Complete', facts },
    { kind: 'Truncated', facts: [untrusted], cursor: cursor('r1') },
  ];
  roundTrips('facts.neighbours output', neighboursOutputCodec, outputs);
  rejects('facts.neighbours output', neighboursOutputCodec, [['{"kind":"Truncated","facts":[],"cursor":7}', '$.cursor']]);

  const paths: readonly PathInput[] = [
    { from: file('/src/a.ts'), to: concept('auth'), predicates: [pred('imports'), pred('part_of')], include: 'Current' },
    { from: task('T-1'), to: decision('D-1'), predicates: [pred('blocks')], include: 'WithSuperseded' },
  ];
  roundTrips('facts.path input', pathInputCodec, paths);
  rejects('facts.path input', pathInputCodec, [
    ['{"from":{"kind":"File","path":"/a"},"to":{"kind":"File","path":"/b"},"predicates":[],"include":"Current"}', '$.predicates'],
    ['{"from":{"kind":"File","path":"/a"},"to":{"kind":"File","path":"/b"},"predicates":["imports","Bad Name"],"include":"Current"}', '$.predicates[1]'],
    ['{"from":{"kind":"File","path":"/a"},"predicates":["imports"],"include":"Current"}', '$.to'],
    ['{"from":{"kind":"File","path":"/a"},"to":{"kind":"File","path":"/b"},"predicates":"imports","include":"Current"}', '$.predicates'],
  ]);
  const found: readonly PathOutput[] = [
    { kind: 'Found', steps: [] },
    { kind: 'Found', steps: [{ fact: plain, direction: 'Outgoing' }, { fact: untrusted, direction: 'Incoming' }] },
    { kind: 'NoConnection' },
    { kind: 'NotWithinDepth', depth: positive(4) },
  ];
  roundTrips('facts.path output', pathOutputCodec, found);
  rejects('facts.path output', pathOutputCodec, [
    ['{"kind":"Found","steps":[{"fact":{},"direction":"Outgoing"}]}', '$.steps[0].fact.id'],
    ['{"kind":"NotWithinDepth"}', '$.depth'],
    ['{"kind":"NoConnection","steps":[]}', '$.steps'],
  ]);
});

test('facts.map: input and output', () => {
  const inputs: readonly MapInput[] = [
    { root: concept('auth'), predicates: [pred('part_of'), pred('imports')], depth: positive(2), include: 'Current' },
    { root: file('/src/a.ts'), predicates: [pred('defines')], depth: positive(1), include: 'All' },
  ];
  roundTrips('facts.map input', mapInputCodec, inputs);
  rejects('facts.map input', mapInputCodec, [
    ['{"root":{"kind":"Concept","label":"auth"},"predicates":["part_of"],"depth":-1,"include":"Current"}', '$.depth'],
    ['{"root":{"kind":"Concept","label":"auth"},"predicates":[],"depth":1,"include":"Current"}', '$.predicates'],
    ['{"root":{"kind":"Concept"},"predicates":["part_of"],"depth":1,"include":"Current"}', '$.root.label'],
    ['{"predicates":["part_of"],"depth":1,"include":"Current"}', '$.root'],
  ]);

  const leaf: MapNode = {
    node: file('/src/db.ts'),
    label: '/src/db.ts',
    via: { kind: 'Edge', predicate: pred('imports'), direction: 'Outgoing', fact: factId('main#1.2') },
    flag: 'NotFlagged',
    children: [],
  };
  const root: MapNode = {
    node: concept('auth'),
    label: 'Authentication "module"',
    via: { kind: 'Root' },
    flag: 'NotFlagged',
    children: [
      {
        node: file('/src/auth.ts'),
        label: '/src/auth.ts',
        via: { kind: 'Edge', predicate: pred('part_of'), direction: 'Incoming', fact: factId('main#1.7') },
        flag: 'FromUntrustedContent',
        children: [leaf],
      },
    ],
  };
  const outputs: readonly MapOutput[] = [
    { kind: 'Complete', root },
    { kind: 'Truncated', root: { ...root, children: [] } },
  ];
  roundTrips('facts.map output', mapOutputCodec, outputs);
  assert.match(mapOutputCodec.encode({ kind: 'Complete', root }), /"flag":"FromUntrustedContent"/);
  rejects('facts.map output', mapOutputCodec, [
    ['{"kind":"Complete","root":{"node":{"kind":"Concept","label":"a"},"label":"a","via":{"kind":"Root"},"flag":"NotFlagged"}}', '$.root.children'],
    [
      '{"kind":"Complete","root":{"node":{"kind":"Concept","label":"a"},"label":"a","via":{"kind":"Root"},"flag":"NotFlagged","children":[{"node":{"kind":"File","path":"/a"},"label":"/a","via":{"kind":"Edge","predicate":"imports","direction":"Sideways","fact":"main#1.0"},"flag":"NotFlagged","children":[]}]}}',
      '$.root.children[0].via.direction',
    ],
    ['{"kind":"Complete","root":{"node":{"kind":"Concept","label":"a"},"label":"a","via":{"kind":"Root"},"flag":"Trusted","children":[]}}', '$.root.flag'],
  ]);
});

test('facts.search: input and output', () => {
  const terms = parseSearchText('Auth module');
  assert.ok(terms.ok);
  const inputs: readonly SearchInput[] = [
    { text: terms.value, include: 'Current', cursor: none },
    { text: terms.value, include: 'WithRetracted', cursor: some(cursor('r10')) },
  ];
  roundTrips('facts.search input', searchInputCodec, inputs);
  const typed = parseJson(searchInputCodec, '{"text":"  Auth, MODULE auth ","include":"Current"}');
  assert.ok(typed.ok);
  assert.deepEqual(typed.value, inputs[0]);
  rejects('facts.search input', searchInputCodec, [
    ['{"text":"","include":"Current"}', '$.text'],
    ['{"text":"?!","include":"Current"}', '$.text'],
    ['{"text":["auth"],"include":"Current"}', '$.text'],
    ['{"include":"Current"}', '$.text'],
    ['{"text":"auth"}', '$.include'],
  ]);
  const outputs: readonly SearchOutput[] = [
    { kind: 'Complete', hits: [] },
    { kind: 'Complete', hits: [{ fact: untrusted, matched: 'Both' }, { fact: plain, matched: 'Subject' }] },
    { kind: 'Truncated', hits: [{ fact: verified, matched: 'Object' }], cursor: cursor('r1') },
  ];
  roundTrips('facts.search output', searchOutputCodec, outputs);
  rejects('facts.search output', searchOutputCodec, [
    ['{"kind":"Complete","hits":[{"fact":{},"matched":"Both"}]}', '$.hits[0].fact.id'],
    ['{"kind":"Truncated","hits":[]}', '$.cursor'],
  ]);
});

test('facts.vocabulary and facts.register: input and output', () => {
  roundTrips('facts.vocabulary input', vocabularyInputCodec, [{}]);
  assert.equal(vocabularyInputCodec.encode({}), '{}');
  rejects('facts.vocabulary input', vocabularyInputCodec, [
    ['{"filter":"x"}', '$.filter'],
    ['[]', '$'],
    ['null', '$'],
  ]);
  const owned = makePredicate(pred('owned_by'), describe('The object is responsible for the subject.'), ['Task', 'File'], ['Agent'], 'OneToOne');
  const outputs: readonly VocabularyOutput[] = [
    { predicates: [] },
    { predicates: [...listPredicates(seedVocabulary).map((predicate): VocabularyEntry => ({ predicate, access: 'Writable' })), { predicate: owned, access: 'ReadOnly' }] },
  ];
  roundTrips('facts.vocabulary output', vocabularyOutputCodec, outputs);
  rejects('facts.vocabulary output', vocabularyOutputCodec, [
    ['{"predicates":[{"predicate":{"name":"x"},"access":"Writable"}]}', '$.predicates[0].predicate.description'],
    ['{}', '$.predicates'],
  ]);

  const inputs: readonly RegisterInput[] = [{ predicate: owned }];
  roundTrips('facts.register input', registerInputCodec, inputs);
  const typed = parseJson(
    registerInputCodec,
    '{"predicate":{"name":"owned_by","description":"The object is responsible for the subject.","subjects":["Task","File"],"objects":["Agent"],"cardinality":"OneToOne"}}',
  );
  assert.ok(typed.ok);
  assert.deepEqual(typed.value, { predicate: owned });
  rejects('facts.register input', registerInputCodec, [
    ['{"predicate":{"name":"owned_by","description":"x","subjects":["Task"],"objects":["Agent"]}}', '$.predicate.cardinality'],
    ['{"predicate":{"name":"owned by","description":"x","subjects":["Task"],"objects":["Agent"],"cardinality":"Many"}}', '$.predicate.name'],
    ['{"predicate":{"name":"owned_by","description":"x","subjects":["Task"],"objects":["Literal","Number"],"cardinality":"Many"}}', '$.predicate.objects[1]'],
    ['{"name":"owned_by"}', '$.predicate'],
  ]);
  roundTrips('facts.register output', registerOutputCodec, [{ predicate: owned }]);
  rejects('facts.register output', registerOutputCodec, [['{"predicate":"owned_by"}', '$.predicate']]);
});

test('every tool input describes itself as a JSON Schema', () => {
  const inputs: readonly (readonly [string, { readonly shape: TypeShape }])[] = [
    ['facts.assert', assertInputCodec],
    ['facts.retract', retractInputCodec],
    ['facts.verify', verifyInputCodec],
    ['facts.query', queryInputCodec],
    ['facts.neighbours', neighboursInputCodec],
    ['facts.path', pathInputCodec],
    ['facts.map', mapInputCodec],
    ['facts.search', searchInputCodec],
    ['facts.vocabulary', vocabularyInputCodec],
    ['facts.register', registerInputCodec],
  ];
  for (const [name, codec] of inputs) {
    const schema = toJsonSchema(codec.shape);
    assert.doesNotThrow(() => JSON.parse(schema), name);
    assert.match(schema, /^\{"type":"object"/, name);
  }
  assert.match(toJsonSchema(queryInputCodec.shape), /"include":\{"description":"[^"]+","type":"string","enum":\["Current","WithSuperseded","WithRetracted","All"\]\}/);
});
