import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolSource, WorkspacePath, textPayload, unknownShape } from '@fwa/core';
import type { ToolDescriptor } from '@fwa/core';
import { matchDeferredTools, toolName, toolSearch } from '../src/index.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}

function descriptor(name: string, source: string, description: string, loading: ToolDescriptor['loading']): ToolDescriptor {
  return { name: toolName(name), source: must(ToolSource.parse(source)), description, input: unknownShape, output: unknownShape, access: 'ReadOnly', polling: { kind: 'NotPolling' }, loading };
}

const MANIFEST = [
  descriptor('read_file', 'builtin', 'Read a file. Mentions the issue tracker.', 'Upfront'),
  descriptor('issue_list', 'tracker', 'Lists open issues.', 'Deferred'),
  descriptor('issue_get', 'tracker', 'Reads one issue by number.', 'Deferred'),
  descriptor('page_fetch', 'wiki', 'Fetches a wiki page.', 'Deferred'),
];
const context = { workingDirectory: must(WorkspacePath.parse('/workspace')), memory: { kind: 'NoMemory' } } as const;

test('T4: a search finds deferred tools whose name, source or description holds every word', () => {
  assert.deepEqual(matchDeferredTools(MANIFEST, 'issue'), ['issue_get', 'issue_list']);
  assert.deepEqual(matchDeferredTools(MANIFEST, 'Tracker'), ['issue_get', 'issue_list'], 'by source, whatever the case');
  assert.deepEqual(matchDeferredTools(MANIFEST, 'issue number'), ['issue_get'], 'every word must occur');
  assert.deepEqual(matchDeferredTools(MANIFEST, 'wiki, page!'), ['page_fetch'], 'punctuation separates words');
  assert.deepEqual(matchDeferredTools(MANIFEST, 'read file'), [], 'a tool loaded up front is never a match');
  assert.deepEqual(matchDeferredTools(MANIFEST, 'calendar'), []);
});

test('tool_search parses into a LoadTools invocation naming the matches', () => {
  const tool = toolSearch(MANIFEST);
  assert.equal(tool.descriptor.loading, 'Upfront');
  assert.equal(tool.descriptor.access, 'ReadOnly');
  const args = textPayload('{"query":"issues"}');
  assert.deepEqual(tool.parse(args, context), { kind: 'LoadTools', tool: toolName('tool_search'), query: 'issues', tools: [toolName('issue_list')] });
  assert.deepEqual(tool.parse(textPayload('{"query":"nothing here"}'), context), { kind: 'LoadTools', tool: toolName('tool_search'), query: 'nothing here', tools: [] });
});

test('tool_search: a query with no words, or arguments of the wrong shape, are invalid with the reason', () => {
  const tool = toolSearch(MANIFEST);
  const blank = tool.parse(textPayload('{"query":" ?! "}'), context);
  assert.ok(blank.kind === 'Invalid' && blank.problem === 'query: give at least one word');
  const wrong = tool.parse(textPayload('{"q":"issue"}'), context);
  assert.ok(wrong.kind === 'Invalid' && /\$\.query/.test(wrong.problem), JSON.stringify(wrong));
});
