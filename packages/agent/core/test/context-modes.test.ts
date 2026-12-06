// Memory (C6), handoff compaction (9.2), configured fact injection (F7) and vendor reasoning (9.3), in the core.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HANDOFF_INSTRUCTION, assembleRequest, hashText, textPayload, utf8Decode } from '../src/index.ts';
import type { AssistantPart, ContextItem, Effect, FsReply, InjectedData, ModelRequest } from '../src/index.ts';
import { Driver, count, lookup, parameters, path, statted, text, tokens, use } from './support.ts';

function request(driver: Driver, injected: readonly InjectedData[] = []): ModelRequest {
  const call = driver.last('CallModel');
  if (call.body.kind !== 'CallModel') throw new Error('not a model call');
  const { fromSeq, throughSeq } = call.body;
  return assembleRequest(driver.params, {
    purpose: call.body.purpose,
    model: call.body.model,
    loadedTools: driver.state.loadedTools,
    events: driver.log.filter((event) => event.seq >= fromSeq && event.seq <= throughSeq),
    injected,
  });
}

function shown(item: ContextItem | undefined): string {
  if (item === undefined) return '';
  if (item.kind === 'Data') {
    const decoded = utf8Decode(item.content.bytes);
    return `${item.label}: ${decoded.kind === 'Text' ? decoded.text : ''}`;
  }
  return item.kind === 'User' || item.kind === 'Note' ? item.text : item.kind;
}

function fsOps(effects: readonly Effect[]): string[] {
  const out: string[] = [];
  for (const effect of effects) {
    if (effect.body.kind === 'WorkspaceOp' && effect.body.op.kind === 'Fs') {
      const fs = effect.body.op.request;
      out.push(`${fs.kind} ${'path' in fs ? fs.path : ''}`);
    }
  }
  return out;
}

const written = (file: string): FsReply => ({ kind: 'Written', change: { kind: 'Added', path: path(file), hash: hashText(file) } });
const missing = (file: string): FsReply => ({ kind: 'FsFailed', error: { kind: 'NotFound', path: path(file) } });

function toolResult(driver: Driver, content: string) {
  return driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload(content) }, egress: [] });
}

/** Runs two rounds; the second reports a context over the threshold, so the next step is the summary call. */
function fillContext(driver: Driver): void {
  driver.reply([use('c1', lookup('one'))], 100);
  toolResult(driver, 'first result');
  driver.reply([use('c2', lookup('two'))], 600);
  toolResult(driver, 'second result');
}

test('C6: the memory index is read at the start of every epoch and shown as data', () => {
  const driver = new Driver({ ...parameters({ memory: { kind: 'Directory', path: path('/memory') } }), compaction: { mode: 'SummariseWithRecall', thresholdTokens: tokens(500), keepRecentRounds: count(1) } });
  const start = driver.user('go');
  assert.deepEqual(start.events.map((event) => event.kind), ['user_message', 'tool_call']);
  assert.deepEqual(fsOps(start.effects), ['Read /memory/MEMORY.md']);
  driver.fs(driver.last('WorkspaceOp').id, statted('/memory/MEMORY.md'), '- build.md: how to build');
  assert.equal(shown(request(driver).items[1]), 'Memory index (/memory/MEMORY.md); the notes it lists are in /memory: - build.md: how to build');

  fillContext(driver);
  const compacted = driver.reply([text('Goal: go.')]);
  // The new epoch reads the index again before it asks the model: what was noted since is there.
  assert.deepEqual(compacted.events.map((event) => event.kind), ['assistant_message', 'compaction', 'epoch_start', 'tool_call']);
  driver.fs(driver.last('WorkspaceOp').id, statted('/memory/MEMORY.md'), '- build.md: how to build\n- flaky.md: the flaky test');
  const items = request(driver).items.map(shown);
  assert.ok(items.some((item) => item.endsWith('- flaky.md: the flaky test')), items.join('\n'));
  assert.ok(items[0]?.startsWith('Earlier history was compacted.'));
});

test('C6: an index that is not there yet is said so, and the turn goes on', () => {
  const driver = new Driver(parameters({ memory: { kind: 'Directory', path: path('/memory') } }));
  driver.user('go');
  const out = driver.fs(driver.last('WorkspaceOp').id, missing('/memory/MEMORY.md'), 'no such file: /memory/MEMORY.md');
  assert.deepEqual(out.events.map((event) => event.kind), ['tool_result', 'model_call']);
  assert.equal(shown(request(driver).items[1]), 'The memory index /memory/MEMORY.md could not be read: no such file or directory: /memory/MEMORY.md');
});

test('9.2: a handoff writes the summary to the agent’s plan file and starts again from it alone', () => {
  const driver = new Driver({ ...parameters(), compaction: { mode: 'Handoff', thresholdTokens: tokens(500), planDirectory: path('/plans') } });
  driver.user('a long task');
  fillContext(driver);
  const summary = request(driver);
  assert.equal(summary.purpose, 'Summary');
  assert.equal(shown(summary.items.at(-1)), HANDOFF_INSTRUCTION);

  const handed = driver.reply([text('Goal: the long task. Next steps: the third lookup.')]);
  assert.deepEqual(handed.events.map((event) => event.kind), ['assistant_message', 'compaction', 'epoch_start', 'tool_call']);
  const epoch = handed.events[2];
  assert.ok(epoch?.kind === 'epoch_start' && epoch.reason === 'Handoff');
  // Nothing before the handoff is replayed, not even the latest round: the tail starts at the compaction itself.
  assert.equal(epoch.tailFrom, handed.events[1]?.seq);
  const write = driver.last('WorkspaceOp');
  assert.ok(write.body.kind === 'WorkspaceOp' && write.body.op.kind === 'Fs' && write.body.op.request.kind === 'Write');
  assert.equal(write.body.op.request.path, '/plans/main.md');
  assert.deepEqual(write.body.op.request.content, textPayload('Goal: the long task. Next steps: the third lookup.'));

  const next = driver.fs(write.id, written('/plans/main.md'));
  assert.deepEqual(next.events.map((event) => event.kind), ['tool_result', 'model_call']);
  const items = request(driver).items;
  assert.deepEqual(items.map((item) => item.kind), ['Note']);
  assert.match(shown(items[0]), /^Earlier work was handed off.*\/plans\/main\.md and reads:\n\nGoal: the long task\. Next steps: the third lookup\./s);
  assert.doesNotMatch(shown(items[0]), /recall/);
});

test('9.2: a handoff whose plan cannot be written stops the agent, loudly', () => {
  const driver = new Driver({ ...parameters(), compaction: { mode: 'Handoff', thresholdTokens: tokens(500), planDirectory: path('/plans') } });
  driver.user('a long task');
  fillContext(driver);
  driver.reply([text('Goal: the long task.')]);
  const out = driver.fs(driver.last('WorkspaceOp').id, missing('/plans'), 'no such directory: /plans');
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'Failed', detail: 'the handoff plan could not be written: no such file or directory: /plans' } });
  assert.equal(out.effects.some((effect) => effect.body.kind === 'CallModel'), false);
});

test('F7: injected results follow the conversation in a turn request, and a summary request has none', () => {
  const driver = new Driver({ ...parameters(), compaction: { mode: 'SummariseWithRecall', thresholdTokens: tokens(500), keepRecentRounds: count(1) } });
  const injected: InjectedData[] = [{ name: 'open-decisions', content: textPayload('{"rows":[]}') }];
  driver.user('go');
  const turn = request(driver, injected);
  assert.deepEqual(turn.injected, injected);
  assert.deepEqual(turn.items.map((item) => item.kind), ['User'], 'they are not among the items the prefix is made of');
  fillContext(driver);
  assert.deepEqual(request(driver, injected).injected, []);
});

test('9.3: vendor reasoning in the log is replayed only to the vendor that produced it', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const anthropic: AssistantPart = { kind: 'Reasoning', provider: 'anthropic', content: textPayload('{"type":"thinking","thinking":"","signature":"sig"}') };
  const openai: AssistantPart = { kind: 'Reasoning', provider: 'openai', content: textPayload('{"type":"reasoning","id":"rs_1"}') };
  driver.reply([anthropic, openai, use('c1', lookup('one'))]);
  toolResult(driver, 'first result');
  const asked = request(driver);
  const replayed = (sent: ModelRequest): readonly string[] =>
    sent.items.flatMap((item) => (item.kind === 'Assistant' ? item.message.parts.map((part) => (part.kind === 'Reasoning' ? `Reasoning ${part.provider}` : part.kind)) : []));
  assert.deepEqual(replayed(asked), [`Reasoning ${asked.model.provider}`, 'ToolUse']);
  const call = driver.last('CallModel');
  if (call.body.kind !== 'CallModel') throw new Error('not a model call');
  const { fromSeq, throughSeq } = call.body;
  const other = asked.model.provider === 'anthropic' ? 'openai' : 'anthropic';
  const elsewhere = assembleRequest(driver.params, {
    purpose: 'Turn',
    model: { ...call.body.model, provider: other },
    loadedTools: driver.state.loadedTools,
    events: driver.log.filter((event) => event.seq >= fromSeq && event.seq <= throughSeq),
    injected: [],
  });
  assert.deepEqual(replayed(elsewhere), [`Reasoning ${other}`, 'ToolUse']);
});
