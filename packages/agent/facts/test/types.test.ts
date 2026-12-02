// Compile-time tests (design 13): each `@ts-expect-error` marks a construction
// the types forbid. If one ever type-checks, `tsc` fails on the unused marker.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FactId, FactScope, GraphNode, Origin, PredicateName, Status, Validity, WritePermission } from '../src/index.ts';
import { PredicateName as PredicateNameParser } from '../src/index.ts';
import { eventRef, factId, millis } from './support.ts';

test('illegal states do not type-check', () => {
  // @ts-expect-error a predicate name is made only by its parser
  const unparsed: PredicateName = 'imports';
  // @ts-expect-error a fact id is made only by its parser
  const madeUp: FactId = 'main#1.0';
  // @ts-expect-error a verified fact names its evidence
  const verified: Status = { kind: 'verified' };
  // @ts-expect-error a retracted fact names its reason
  const retracted: Status = { kind: 'retracted', event: eventRef('main', 1) };
  // @ts-expect-error an asserted fact has no evidence
  const asserted: Status = { kind: 'asserted', evidence: eventRef('main', 1) };
  // @ts-expect-error a superseded fact names the fact that superseded it
  const superseded: Validity = { kind: 'Superseded', at: millis(1) };
  // @ts-expect-error a code fact is valid at a content, not from a time
  const atContent: Validity = { kind: 'AtContent', at: millis(1) };
  // @ts-expect-error an indexer fact names its indexer and version
  const indexed: Origin = { kind: 'derived_by_indexer' };
  // @ts-expect-error node kinds are a closed set
  const folder: GraphNode = { kind: 'Folder', path: '/src' };
  // @ts-expect-error a file node holds a parsed workspace path
  const relative: GraphNode = { kind: 'File', path: 'src/a.ts' };
  // @ts-expect-error a literal says which type of value it is
  const untyped: GraphNode = { kind: 'Literal', value: 'hello' };
  // @ts-expect-error what a read includes is a named choice, not a flag
  const everything: FactScope = true;
  // @ts-expect-error write permission is a named choice, not a flag
  const allowed: WritePermission = true;

  // The values exist at run time only because the compiler was told to look away.
  assert.equal([unparsed, madeUp, verified, retracted, asserted, superseded, atContent, indexed, folder, relative, untyped, everything, allowed].length, 13);
  const parsed = PredicateNameParser.parse('imports');
  assert.ok(parsed.ok);
  const name: PredicateName = parsed.value;
  const id: FactId = factId('main#1.0');
  assert.deepEqual([name, id], ['imports', 'main#1.0']);
});
