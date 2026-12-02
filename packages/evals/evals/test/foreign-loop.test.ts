// I6, section 29: the agent core runs inside a loop that is not this
// repository's. `examples/foreign-loop` drives `makeAgent` with its own effect
// performer, a scripted model and a workspace in memory, and depends on
// `@fwa/core` alone. These tests run it as its README says to.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CallId, ToolName, WorkspacePath, textPayload } from '@fwa/core';
import type { AssistantPart, BrandError, ModelRequest, Result } from '@fwa/core';
import { ForeignLoop, MemoryWorkspace, ScriptedModel, emptyStore, foreignLoopParameters } from '../../../../examples/foreign-loop/src/index.ts';
import type { Store } from '../../../../examples/foreign-loop/src/index.ts';
import { repository } from './eval-support.ts';

const EXAMPLE = join(repository, 'examples/foreign-loop');

function must<T>(parsed: Result<T, BrandError>): T {
  if (parsed.ok) return parsed.value;
  throw new Error(`${parsed.error.brand}: ${parsed.error.found}`);
}

function writeFile(call: string, path: string, text: string): AssistantPart {
  const tool = must(ToolName.parse('write_file'));
  return {
    kind: 'ToolUse',
    call: must(CallId.parse(call)),
    name: tool,
    args: textPayload(JSON.stringify({ path, content: text })),
    invocation: { kind: 'File', tool, op: { kind: 'Write', path: must(WorkspacePath.parse(path)), content: textPayload(text), mode: 'CreateOrOverwrite' } },
  };
}

function readFile(call: string, path: string): AssistantPart {
  const tool = must(ToolName.parse('read_file'));
  return {
    kind: 'ToolUse',
    call: must(CallId.parse(call)),
    name: tool,
    args: textPayload(JSON.stringify({ path })),
    invocation: { kind: 'File', tool, op: { kind: 'Read', path: must(WorkspacePath.parse(path)), range: { kind: 'Whole' } } },
  };
}

/** The text of the latest tool result the model was sent. */
function lastResult(request: ModelRequest): string {
  const item = request.items.at(-1);
  if (item?.kind !== 'ToolResults') return '';
  return new TextDecoder().decode(item.results[0].content.bytes);
}

function writeThenRead(): ScriptedModel {
  return new ScriptedModel([
    () => [writeFile('c1', '/workspace/hello.txt', 'hello from the script')],
    () => [readFile('c2', '/workspace/hello.txt')],
    (request) => [{ kind: 'Text', text: `The file says: ${lastResult(request)}` }],
  ]);
}

function start(store: Store, model: ScriptedModel, workspace: MemoryWorkspace): ForeignLoop {
  return new ForeignLoop(foreignLoopParameters('L1'), store, { model, workspace }, 1_000);
}

test('I6: a loop of its own drives makeAgent through a user turn: model calls from a script, file tools on a workspace in memory', () => {
  const store = emptyStore();
  const workspace = new MemoryWorkspace(foreignLoopParameters('L1').layer);
  const model = writeThenRead();
  const loop = start(store, model, workspace);
  loop.post({ kind: 'UserMessage', at: loop.now(), text: 'Write a greeting to hello.txt and read it back.', images: [], priority: 'Next' });
  loop.run();

  assert.equal(workspace.text('/workspace/hello.txt'), 'hello from the script');
  assert.equal(model.calls.length, 3, 'three model calls, each answered once');
  const kinds: readonly string[] = store.log.map((event) => event.kind);
  for (const kind of ['user_message', 'model_call', 'assistant_message', 'tool_call', 'tool_result']) assert.ok(kinds.includes(kind), kind);
  const said = store.log.flatMap((event) => (event.kind === 'assistant_message' ? event.message.parts : [])).flatMap((part) => (part.kind === 'Text' ? [part.text] : []));
  assert.deepEqual(said, ['The file says: hello from the script'], 'the read went through the workspace and back to the model');
  assert.equal(store.mailbox.length, 0, 'every message was taken');
  assert.deepEqual(store.outbox.filter((effect) => effect.body.kind !== 'SetTimer'), [], 'every effect but a timer is settled');
  // The log is the state: folding it again gives what the loop holds.
  const again = start({ log: [...store.log], outbox: [], mailbox: [] }, model, workspace);
  assert.deepEqual(again.state.seq, loop.state.seq);
});

test('8.5: a restart after a write was committed and never performed tells the core, which records the outcome as unknown and goes on', () => {
  const store = emptyStore();
  const workspace = new MemoryWorkspace(foreignLoopParameters('L1').layer);
  const model = new ScriptedModel([
    () => [writeFile('c1', '/workspace/a.txt', 'first')],
    (request) => [{ kind: 'Text', text: `after the restart: ${lastResult(request)}` }],
  ]);
  const first = start(store, model, workspace);
  first.post({ kind: 'UserMessage', at: first.now(), text: 'Write a.txt.', images: [], priority: 'Next' });
  // Cycles run until the write is committed; the process then stops before performing it.
  first.perform();
  for (let guard = 0; guard < 20; guard++) {
    assert.ok(first.take(), 'a message is waiting');
    if (store.outbox.some((effect) => effect.body.kind === 'WorkspaceOp')) break;
    first.perform();
  }
  const write = store.outbox.find((effect) => effect.body.kind === 'WorkspaceOp');
  assert.ok(write !== undefined, 'the write is committed');
  assert.equal(workspace.text('/workspace/a.txt'), undefined, 'and was not performed');

  // The restart: a new loop over the same store. The write's effect is listed in `Resumed` and not performed again.
  const second = start(store, model, workspace);
  second.run();
  assert.equal(workspace.text('/workspace/a.txt'), undefined, 'an unanswered effect is the core\'s to re-issue, not the shell\'s to repeat');
  const unknown = store.log.find((event) => event.kind === 'tool_outcome_unknown');
  assert.ok(unknown !== undefined, 'the call without a result is recorded as tool_outcome_unknown');
  const said = store.log.flatMap((event) => (event.kind === 'assistant_message' ? event.message.parts : [])).flatMap((part) => (part.kind === 'Text' ? [part.text] : []));
  assert.equal(said.length, 1);
  assert.match(said[0] ?? '', /^after the restart: /);
});

test('8.5: a model call committed and never answered is asked again under its own id after a restart, and the script answers it once', () => {
  const store = emptyStore();
  const workspace = new MemoryWorkspace(foreignLoopParameters('L1').layer);
  const model = new ScriptedModel([() => [{ kind: 'Text', text: 'one answer' }]]);
  const first = start(store, model, workspace);
  first.post({ kind: 'UserMessage', at: first.now(), text: 'Say something.', images: [], priority: 'Next' });
  while (!store.outbox.some((effect) => effect.body.kind === 'CallModel')) assert.ok(first.take(), 'a model call is committed');
  const asked = store.outbox.find((effect) => effect.body.kind === 'CallModel');
  assert.ok(asked !== undefined);

  start(store, model, workspace).run();
  assert.deepEqual(model.calls, [asked.id], 'the call was made once, under the id it was committed with');
  const said = store.log.flatMap((event) => (event.kind === 'assistant_message' ? event.message.parts : [])).flatMap((part) => (part.kind === 'Text' ? [part.text] : []));
  assert.deepEqual(said, ['one answer']);
  // Asked again under the same id, the script gives the same answer and does not move on.
  const request = { model: foreignLoopParameters('L1').role.model, purpose: 'Turn', tools: [], system: '', items: [], injected: [] } as const;
  const again = model.answer(asked.id, request);
  assert.equal(again.kind, 'Answered');
  assert.equal(again.kind === 'Answered' ? again.message.parts[0]?.kind : '', 'Text');
});

test('I6: the example depends on @fwa/core and on nothing else of this repository', () => {
  const manifest = JSON.parse(readFileSync(join(EXAMPLE, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies?: unknown };
  assert.deepEqual(Object.keys(manifest.dependencies), ['@fwa/core']);
  assert.equal(manifest.devDependencies, undefined);
  const sources = (directory: string): string[] =>
    readdirSync(directory).flatMap((entry) => {
      const full = join(directory, entry);
      return statSync(full).isDirectory() ? sources(full) : full.endsWith('.ts') ? [full] : [];
    });
  const files = sources(join(EXAMPLE, 'src'));
  assert.ok(files.length > 0);
  for (const file of files) {
    for (const [, target] of readFileSync(file, 'utf8').matchAll(/from '([^']+)'/g)) {
      assert.ok(target === '@fwa/core' || target?.startsWith('.'), `${file} imports ${target}`);
    }
  }
});
