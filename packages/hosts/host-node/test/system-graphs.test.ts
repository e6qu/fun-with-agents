import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { Count, hashText } from '@fwa/core';
import type { DirectoryEvent } from '@fwa/core';
import { wire } from '@fwa/codec';
import { nodeKey } from '@fwa/facts';
import type { Fact, SystemGraph } from '@fwa/facts';
import { systemGraphs } from '@fwa/runtime';
import { selfRecordCodec, coreFaultRecord } from '@fwa/self';
import type { BugRecord, RecordOrigin, SelfManifest, Sourced } from '@fwa/self';
import { openSqliteStore } from '../src/index.ts';
import { tempDirectory } from './support.ts';

/** The same record with every field marked as taken from untrusted content. */
function untrusted(record: BugRecord): BugRecord {
  const mark = <T>(field: Sourced<T>, origin: RecordOrigin = 'from_untrusted_content'): Sourced<T> => ({ value: field.value, origin });
  return {
    ...record,
    summary: mark(record.summary),
    expected: mark(record.expected),
    actual: mark(record.actual),
    severity: mark(record.severity),
    component: mark(record.component),
    reproduction: mark(record.reproduction),
  };
}
import {
  actor,
  bug,
  caller,
  conversation,
  draft,
  factId,
  limits,
  millis,
  must,
  mustFail,
  n,
  noCursor,
  openMemory,
  pattern,
  pred,
  reason,
  seq,
  tempDatabase,
  v,
} from '../../../agent/facts/test/support.ts';

const identity = { name: 'fwa', version: '0.1.0', commit: 'abc123', host: 'node' };

const manifest: SelfManifest = {
  identity,
  packages: [{ name: '@fwa/core', version: '0.1.0' }],
  executors: [{ name: 'quickjs', version: '0.31.0', sha256: 'ff' }],
  tools: [],
  pythonPackages: ['micropip'],
  schemas: [],
  eventSchemaVersion: wire.EVENT_SCHEMA_VERSION,
  budgets: [],
  documents: [{ name: 'DESIGN.md', hash: hashText('design') }],
  source: { hash: hashText(''), files: [{ path: 'packages/agent/core/src/index.ts', hash: hashText('x') }] },
};

const line = (fact: Fact): string => `${fact.id} ${nodeKey(fact.triple.subject)} ${fact.triple.predicate} ${nodeKey(fact.triple.object)}`;

/** Every fact of a graph, by its own predicates in the order it declares them. */
const all = (graph: SystemGraph): readonly string[] => graph.predicates.flatMap((predicate) => [...graph.index.byPredicate(predicate.name, 'Current')].map(line));

test('F8: conversation links, the self-manifest and bug records are read as facts, follow what is recorded, and are never written', () => {
  const store = openSqliteStore(join(tempDirectory('system-graphs'), 'session.sqlite'));
  const database = tempDatabase();
  try {
    const directory = actor('directory');
    const record = (event: DirectoryEvent): void => {
      store.appendEvents(directory, [{ seq: event.seq, at: event.at, kind: event.kind, version: wire.EVENT_SCHEMA_VERSION, body: wire.directoryEvent.encode(event) }]);
    };
    record({
      kind: 'conversation_recorded',
      seq: seq(0),
      at: millis(100),
      entry: { id: actor('main'), conversation: 'Agent', role: 'lead', state: 'Started', createdAt: millis(100), updatedAt: millis(100) },
    });
    record({ kind: 'link_recorded', seq: seq(1), at: millis(200), entry: { link: 'spawned', source: actor('main'), target: actor('main.1'), event: { actor: actor('main'), seq: seq(7) }, detail: '' } });
    const firstBug = selfRecordCodec.encode(coreFaultRecord(identity, actor('main.1'), millis(900), 4, '{"kind":"Tick"}', 'step threw: boom'));
    store.setValue('bugs', firstBug);

    const tenSeconds = must(Count.parse(10_000));
    const graphs = systemGraphs({ store, directory, manifest, openedAt: millis(50), workflowDeadlines: { workspaceOp: tenSeconds, delivery: tenSeconds } });
    // Opening succeeds: no system predicate has the name of a predicate of the seed vocabulary.
    const memory = openMemory(database.open(), limits(8, 8, 100), graphs);
    const graph = (name: string): SystemGraph => {
      const found = graphs.find((candidate) => candidate.name === name);
      if (found === undefined) throw new Error(`there is no system graph ${name}`);
      return found;
    };
    assert.deepEqual(graphs.map((each) => each.name), ['conversations', 'workflows', 'self', 'bugs']);

    assert.deepEqual(all(graph('conversations')), ['directory#1.0 Conversation:main spawned Conversation:main.1']);
    // The link is the directory's fact, and the one event it corresponds to is its evidence (D29).
    assert.deepEqual([...graph('conversations').index.byPredicate(pred('spawned'), 'Current')], [
      {
        id: factId('directory#1.0'),
        triple: { subject: conversation('main'), predicate: 'spawned', object: conversation('main.1') },
        provenance: { agent: directory, conversation: directory, event: seq(1), at: millis(200) },
        origin: { kind: 'agent_observed' },
        status: { kind: 'verified', evidence: { actor: actor('main'), seq: seq(7) } },
        validity: { kind: 'Since', at: millis(200) },
      },
    ]);
    assert.deepEqual(all(graph('workflows')), []);
    assert.deepEqual(all(graph('self')), [
      'self#0.0 Concept:fwa 0.1.0 build_commit Literal:Text:abc123',
      'self#0.1 Concept:fwa 0.1.0 build_host Literal:Text:node',
      'self#0.2 Concept:fwa 0.1.0 has_package Literal:Text:@fwa/core 0.1.0',
      'self#0.3 Concept:fwa 0.1.0 has_executor Literal:Text:quickjs 0.31.0',
      'self#0.4 Concept:fwa 0.1.0 has_python_package Literal:Text:micropip',
      'self#0.5 Concept:fwa 0.1.0 has_document File:/self/docs/DESIGN.md',
      'self#0.6 Concept:fwa 0.1.0 has_source File:/self/src/packages/agent/core/src/index.ts',
    ]);
    assert.deepEqual(all(graph('bugs')), [
      'bugs#0.0 BugRecord:core-main.1-4 bug_summary Literal:Text:The core faulted while handling a message: step threw: boom',
      'bugs#0.1 BugRecord:core-main.1-4 bug_expected Literal:Text:step returns events and effects for every message',
      'bugs#0.2 BugRecord:core-main.1-4 bug_actual Literal:Text:step threw: boom',
      'bugs#0.3 BugRecord:core-main.1-4 bug_severity Literal:Text:high',
      'bugs#0.4 BugRecord:core-main.1-4 bug_component Literal:Text:core',
      'bugs#0.5 BugRecord:core-main.1-4 bug_found_in Conversation:main.1',
    ]);

    // The query tools read them joined with each other and with the project's own facts.
    must(memory.assert({ facts: [draft(conversation('main.1'), 'relates_to', bug('core-main.1-4'))] }, caller(1, 1000)));
    const blamed = must(
      memory.query({
        patterns: [pattern(v('parent'), 'spawned', v('child')), pattern(v('bug'), 'bug_found_in', v('child')), pattern(v('child'), 'relates_to', v('bug'))],
        include: 'Current',
        cursor: noCursor,
      }),
    );
    assert.deepEqual(blamed.rows.map((row) => row.facts.map((fact) => fact.id)), [['directory#1.0', 'bugs#0.5', 'main#1.0']]);

    // What is recorded later is there at the next read: nothing was copied.
    record({ kind: 'link_recorded', seq: seq(2), at: millis(300), entry: { link: 'mail', source: actor('main.1'), target: actor('main'), event: { actor: actor('main.1'), seq: seq(3) }, detail: '' } });
    const secondBug = selfRecordCodec.encode(untrusted(coreFaultRecord(identity, actor('main'), millis(950), 9, '{}', 'x'.repeat(5000))));
    store.setValue('bugs', `${firstBug}\n${secondBug}`);
    assert.deepEqual(all(graph('conversations')), ['directory#1.0 Conversation:main spawned Conversation:main.1', 'directory#2.0 Conversation:main.1 mail Conversation:main']);
    const mailed = must(memory.query({ patterns: [pattern(v('from'), 'mail', n(conversation('main')))], include: 'Current', cursor: noCursor }));
    assert.deepEqual(mailed.rows.map((row) => row.facts.map((fact) => fact.id)), [['directory#2.0']]);
    const second = [...graph('bugs').index.bySubject(bug('core-main-9'), { kind: 'AnyPredicate' }, 'Current')];
    assert.deepEqual(second.map((fact) => fact.id), ['bugs#1.0', 'bugs#1.1', 'bugs#1.2', 'bugs#1.3', 'bugs#1.4', 'bugs#1.5']);
    // A record keeps its origin (F10), and text longer than a literal holds is cut, not refused.
    assert.deepEqual(second.map((fact) => fact.origin.kind), Array(6).fill('from_untrusted_content'));
    // Each field has its own origin (18.1): a record a user reported, with one field quoted from a web page.
    const mixed = coreFaultRecord(identity, actor('main'), millis(960), 11, '{}', 'y');
    const thirdBug = selfRecordCodec.encode({ ...mixed, summary: { value: 'it broke', origin: 'user_reported' }, actual: { value: 'quoted', origin: 'from_untrusted_content' } });
    store.setValue('bugs', `${firstBug}\n${secondBug}\n${thirdBug}`);
    const third = [...graph('bugs').index.bySubject(bug('core-main-11'), { kind: 'AnyPredicate' }, 'Current')];
    assert.deepEqual(third.map((fact) => fact.origin.kind), ['user_stated', 'agent_observed', 'from_untrusted_content', 'agent_observed', 'agent_observed', 'agent_observed']);
    const actual = second[2]!.triple.object;
    assert.ok(actual.kind === 'Literal' && actual.value.kind === 'Text');
    assert.equal(actual.value.text, `${'x'.repeat(4095)}…`);

    // Read-only: an agent cannot assert with a system predicate or retract a system fact.
    assert.deepEqual(mustFail(memory.assert({ facts: [draft(conversation('main'), 'spawned', conversation('main.9'))] }, caller(2, 1100))), {
      kind: 'ReadOnlyPredicate',
      predicate: 'spawned',
      graph: 'conversations',
    });
    assert.deepEqual(mustFail(memory.assert({ facts: [draft(bug('made-up'), 'bug_severity', conversation('main'))] }, caller(3, 1100))), {
      kind: 'ReadOnlyPredicate',
      predicate: 'bug_severity',
      graph: 'bugs',
    });
    const theirs: readonly (readonly [string, string])[] = [['directory#1.0', 'conversations'], ['self#0.0', 'self'], ['bugs#0.0', 'bugs']];
    for (const [id, name] of theirs) {
      assert.deepEqual(mustFail(memory.retract({ fact: factId(id), reason: reason('not so') }, caller(4, 1200))), { kind: 'ReadOnlyFact', fact: id, graph: name });
    }
    assert.deepEqual(all(graph('conversations')).length, 2);
  } finally {
    database.remove();
  }
});
