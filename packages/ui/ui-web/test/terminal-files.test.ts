// The terminal and the file tree of the web client (design 5.1 `ui-web`), as
// the pure functions the page draws them from.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId } from '@fwa/core';
import { SHOWN_FILE_BYTES, describeRunEnd, describeSize, emptyView, entryName, groupRuns, nextPiece, outputTail, runLabel, runOfCall, showFile, splitRunOutput, terminalRuns, toolLineFacts } from '../src/pure/index.ts';
import type { ChatItem, ToolCard } from '../src/pure/index.ts';

function actor(text: string): ActorId {
  if (!ActorId.is(text)) throw new Error(`not an actor id: ${text}`);
  return text;
}

function card(seq: number, status: ToolCard['status'], detail: ToolCard['detail'], output: string): ToolCard {
  return { kind: 'Tool', seq, key: `k${seq}`, origin: 'Model', tool: 'shell', call: 'Exec', title: '', verb: '', agent: '', subject: '', detail, status, output, changed: [] };
}

test('5.1: the terminal is every program run of the conversation, in order, with its output and how it ended', () => {
  const items: ChatItem[] = [
    { kind: 'User', seq: 0, text: 'go', priority: 'Next', images: 0 },
    card(1, 'Succeeded', { kind: 'Terminal', language: 'Shell', source: 'echo hi' }, 'stdout:\nhi\n'),
    card(2, 'Succeeded', { kind: 'Plain', text: '' }, 'listed'),
    card(3, 'Failed', { kind: 'Terminal', language: 'Python', source: 'raise SystemExit(3)' }, 'exit code 3'),
    card(4, 'Running', { kind: 'Terminal', language: 'JavaScript', source: 'while (true) {}' }, ''),
    card(5, 'Denied', { kind: 'Terminal', language: 'Shell', source: 'rm -rf /' }, 'denied'),
    card(6, 'OutcomeUnknown', { kind: 'Terminal', language: 'Shell', source: 'sleep 1' }, ''),
  ];
  const runs = terminalRuns({ ...emptyView(actor('main')), items });
  assert.deepEqual(
    runs.map((run) => `${run.seq} ${run.language} ${run.source} → ${describeRunEnd(run.end, run.output)}`),
    [
      '1 Shell echo hi → exit 0',
      '3 Python raise SystemExit(3) → exit 3',
      '4 JavaScript while (true) {} → running',
      '5 Shell rm -rf / → denied',
      '6 Shell sleep 1 → interrupted',
    ],
  );
  assert.equal(runs[0]?.output, 'stdout:\nhi\n');
  assert.deepEqual(terminalRuns(emptyView(actor('main'))), []);
});

test('5.1: a file is read in pieces up to what is shown, and shown as text only when it is text', () => {
  assert.equal(entryName('/'), '/');
  assert.equal(entryName('/workspace/src/a.ts'), 'a.ts');
  assert.deepEqual(nextPiece(0, 10), { kind: 'Some', offset: 0, length: 10 });
  assert.deepEqual(nextPiece(10, 10), { kind: 'None' });
  assert.deepEqual(nextPiece(65_536, 5 * SHOWN_FILE_BYTES), { kind: 'Some', offset: 65_536, length: SHOWN_FILE_BYTES - 65_536 });
  assert.deepEqual(nextPiece(SHOWN_FILE_BYTES, 5 * SHOWN_FILE_BYTES), { kind: 'None' });

  const text = new TextEncoder().encode('añb✓');
  assert.deepEqual(showFile(text, text.length), { kind: 'Text', text: 'añb✓', size: 7, partial: false });
  // Cut inside the last character: that character is left out, and the file says it is shown in part.
  assert.deepEqual(showFile(text.subarray(0, 5), 100), { kind: 'Text', text: 'añb', size: 100, partial: true });
  assert.deepEqual(showFile(Uint8Array.of(0xff, 0xfe, 0x00), 3), { kind: 'Binary', size: 3 });
  assert.deepEqual(showFile(Uint8Array.of(0x61, 0x00, 0x62), 3), { kind: 'Binary', size: 3 });
  assert.equal(describeSize(11), '11 bytes');
  assert.equal(describeSize(2048), '2 KB');
  assert.equal(describeSize(3_000_000), '3 MB');
});

test('32.5: how a failed run ended is read from the first line of its output', () => {
  assert.equal(describeRunEnd({ kind: 'Failed' }, 'exit code 1\nstdout:\n'), 'exit 1');
  assert.equal(describeRunEnd({ kind: 'Failed' }, 'the process was ended: it exceeded its time limit of 30 s'), 'limit: time');
  assert.equal(describeRunEnd({ kind: 'Failed' }, 'the process was killed: out of memory'), 'killed');
  assert.equal(describeRunEnd({ kind: 'Failed' }, ''), 'failed');
});

test('32.5: a run shows what it wrote and its error stream apart, without the words that say how it ended', () => {
  assert.deepEqual(splitRunOutput('exit code 1\nstdout:\nok 1\nnot ok 2\nstderr:\n1 failed\n'), { out: 'ok 1\nnot ok 2', err: '1 failed\n' });
  assert.deepEqual(splitRunOutput('stdout:\nhello\n'), { out: 'hello\n', err: '' });
  assert.deepEqual(splitRunOutput('exit code 2\nstderr:\nno such file'), { out: '', err: 'no such file' });
  assert.deepEqual(splitRunOutput('(no output)'), { out: '', err: '' });
  assert.deepEqual(splitRunOutput('exit code 3'), { out: '', err: '' });
  assert.deepEqual(splitRunOutput('returned: 4\nstdout:\nfour'), { out: 'returned: 4\nfour', err: '' });
  assert.deepEqual(splitRunOutput('the process was ended: it exceeded its time limit\nstdout:\npartial'), { out: 'partial', err: '' });
  // Output in another form is kept whole.
  assert.deepEqual(splitRunOutput('plain text\nstderr:\nnot a label here'), { out: 'plain text\nstderr:\nnot a label here', err: '' });
});

test('32.5: runs group by command line, newest first, with a short label, and a call finds its run', () => {
  assert.equal(runLabel({ language: 'Shell', source: 'npx vitest run --repeat 20' }), 'vitest run --repeat 20');
  assert.equal(runLabel({ language: 'Shell', source: 'npm run test -- --grep retry' }), 'test --grep retry');
  assert.equal(runLabel({ language: 'Shell', source: 'pnpm exec tsc --noEmit --project packages/a/tsconfig.json' }), 'tsc --noEmit --project…');
  assert.equal(runLabel({ language: 'Python', source: 'print(fib(10))\nprint(2)' }), 'python: print(fib(10))');
  assert.equal(runLabel({ language: 'JavaScript', source: '1 + 1' }), 'js: 1 + 1');
  const items: ChatItem[] = [
    card(1, 'Failed', { kind: 'Terminal', language: 'Shell', source: 'npm test' }, 'exit code 1'),
    card(2, 'Succeeded', { kind: 'Terminal', language: 'Shell', source: 'ls' }, ''),
    card(3, 'Succeeded', { kind: 'Terminal', language: 'Shell', source: 'npm test ' }, ''),
  ];
  const groups = groupRuns(terminalRuns({ ...emptyView(actor('main')), items }));
  assert.deepEqual(groups.map((group) => [group.label, group.runs.map((run) => run.key)]), [
    ['ls', ['k2']],
    ['npm test', ['k1', 'k3']],
  ], 'a command run again stacks in its tab; the tab first run most recently comes first');
  assert.deepEqual(runOfCall(groups, 'k3') === undefined ? undefined : [runOfCall(groups, 'k3')?.group.label, runOfCall(groups, 'k3')?.index], ['npm test', 1]);
  assert.equal(runOfCall(groups, 'k9'), undefined);
});

test('32.4: a tool call is one line: verb, object, the end, and links to its run, its diff or its agent', () => {
  const shell = { ...card(1, 'Failed', { kind: 'Terminal', language: 'Shell', source: 'npm test' }, 'exit code 1\n'), verb: '$', title: '$ npm test', subject: 'npm test' };
  assert.deepEqual(toolLineFacts(shell), { verb: '$', object: 'npm test', result: { tone: 'fail', text: 'exit 1' }, run: true, diff: undefined, agent: '', verboseOnly: false });
  const edit = {
    ...card(2, 'Succeeded', { kind: 'Diff', path: '/workspace/a.ts', lines: [{ kind: 'Same', text: 'a' }, { kind: 'Removed', text: 'b' }, { kind: 'Added', text: 'c' }, { kind: 'Added', text: 'd' }] }, ''),
    verb: 'Edit',
    title: 'Edit /workspace/a.ts',
    subject: '/workspace/a.ts',
  } satisfies ToolCard;
  const facts = toolLineFacts(edit);
  assert.deepEqual([facts.object, facts.result, facts.diff, facts.run], ['/workspace/a.ts', { tone: 'ok', text: '' }, { path: '/workspace/a.ts', added: 2, removed: 1 }, false]);
  const delegate = { ...card(3, 'Running', { kind: 'Plain', text: '' }, ''), verb: 'Delegate →', title: 'Delegate → docs', subject: 'docs', agent: 'main.1' };
  assert.deepEqual([toolLineFacts(delegate).agent, toolLineFacts(delegate).result.tone], ['main.1', 'run']);
  const plan = { ...card(4, 'Succeeded', { kind: 'Todo', items: [] }, ''), verb: 'Plan', title: 'Plan 0 items' };
  assert.equal(toolLineFacts(plan).verboseOnly, true, 'plan updates show only in the verbose density');
  assert.deepEqual(toolLineFacts({ ...shell, status: 'Denied' }).result, { tone: 'fail', text: 'denied' });
  assert.deepEqual(toolLineFacts({ ...shell, status: 'OutcomeUnknown' }).result, { tone: 'muted', text: 'interrupted' });
  assert.equal(outputTail('a\nb\nc\nd\n', 3), 'b\nc\nd');
});
