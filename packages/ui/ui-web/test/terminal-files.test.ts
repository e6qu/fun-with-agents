// The terminal and the file tree of the web client (design 5.1 `ui-web`), as
// the pure functions the page draws them from.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId } from '@fwa/core';
import { SHOWN_FILE_BYTES, describeRunEnd, describeSize, emptyView, entryName, nextPiece, showFile, terminalRuns } from '../src/pure/index.ts';
import type { ChatItem, ToolCard } from '../src/pure/index.ts';

function actor(text: string): ActorId {
  if (!ActorId.is(text)) throw new Error(`not an actor id: ${text}`);
  return text;
}

function card(seq: number, status: ToolCard['status'], detail: ToolCard['detail'], output: string): ToolCard {
  return { kind: 'Tool', seq, key: `k${seq}`, origin: 'Model', tool: 'shell', call: 'Exec', title: '', subject: '', detail, status, output, changed: [] };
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
    runs.map((run) => `${run.seq} ${run.language} ${run.source} → ${describeRunEnd(run.end)}`),
    [
      '1 Shell echo hi → exit 0',
      '3 Python raise SystemExit(3) → failed',
      '4 JavaScript while (true) {} → running…',
      '5 Shell rm -rf / → not run: denied by policy',
      '6 Shell sleep 1 → interrupted: whether it took effect is not known',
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
  assert.equal(describeSize(11), '11 B');
  assert.equal(describeSize(2048), '2.0 KiB');
  assert.equal(describeSize(3 * 1024 * 1024), '3.0 MiB');
});
