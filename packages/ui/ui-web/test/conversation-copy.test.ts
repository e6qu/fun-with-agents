// What the conversation says about its tool calls and turns (DESIGN 32.1):
// a card's title names the call and its subject, the working line names the
// step, and a failed model call says what happened and what to do.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { applyDelta, changedLine, currentStep, emptyView, foldEvents, shortCommand } from '../src/pure/index.ts';
import type { ChatItem } from '../src/pure/index.ts';

function actor(text: string): ActorId {
  if (!ActorId.is(text)) throw new Error(`not an actor id: ${text}`);
  return text;
}

function agentEvents(lines: readonly string[]): client.ConversationEvent[] {
  return lines.map((line, seq) => {
    const parsed = parseJson(client.conversationEvent, `{"kind":"Agent","event":{"seq":${seq},"at":${1000 + seq},${line}}}`);
    if (!parsed.ok) throw new Error(`event ${seq} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
    return parsed.value;
  });
}

const payload = (text: string): string => `{"mediaType":"text/plain","text":${JSON.stringify(text)}}`;
const hash = (char: string): string => char.repeat(64);
const succeeded = (call: string, changes: readonly string[]): string =>
  `"kind":"tool_result","ref":{"kind":"Model","call":"${call}"},"outcome":{"kind":"Succeeded","content":${payload('ok')},"offload":{"kind":"Inline"},"changes":[${changes.join(',')}],"seen":[],"images":[]}`;
const modified = (path: string): string => `{"kind":"Modified","path":"${path}","before":"${hash('a')}","after":"${hash('b')}"}`;
const added = (path: string): string => `{"kind":"Added","path":"${path}","hash":"${hash('c')}"}`;
const call = (id: string, invocation: string): string => `"kind":"tool_call","effect":"e${id}","ref":{"kind":"Model","call":"${id}"},"invocation":${invocation}`;

function tools(items: readonly ChatItem[]): string[] {
  return items.flatMap((item) => (item.kind === 'Tool' ? [`${item.title} | ${item.subject}`] : []));
}

test('32.1: a command is shown by its first line, cut at 60 characters with an ellipsis', () => {
  assert.equal(shortCommand('ls -la'), 'ls -la');
  assert.equal(shortCommand('  python3 lib/greet.py\n'), 'python3 lib/greet.py');
  assert.equal(shortCommand('cd lib\npython3 greet.py'), 'cd lib…');
  assert.equal(shortCommand(`echo ${'x'.repeat(80)}`), `echo ${'x'.repeat(55)}…`);
});

test('32.1: a tool card is titled by what it does and its subject; the snapshot that opens a turn is a divider before its message', () => {
  const events = agentEvents([
    '"kind":"user_message","text":"Fix the greeting.","images":[],"priority":"Next"',
    '"kind":"tool_call","effect":"e0","ref":{"kind":"System","purpose":"TurnSnapshot","index":0},"invocation":{"kind":"File","tool":"snapshot","op":{"kind":"Snapshot","label":"turn 1"}}',
    call('c1', '{"kind":"Exec","tool":"shell","program":{"kind":"Shell","command":"python3 lib/greet.py && echo done\\necho more"}}'),
    succeeded('c1', [added('/workspace/out.txt'), modified('/workspace/lib/a.py')]),
    call('c2', '{"kind":"File","tool":"edit_file","op":{"kind":"Edit","path":"/workspace/lib/greet.py","find":"Hi","replace":"Hello","occurrence":"ExactlyOne"}}'),
    succeeded('c2', [modified('/workspace/lib/greet.py')]),
    call('c3', '{"kind":"Fetch","tool":"fetch","method":"GET","url":{"host":"example.com","path":"/a","query":"b=1"},"headers":[],"body":{"kind":"NoBody"}}'),
    call('c4', '{"kind":"Wait","tool":"wait","target":{"kind":"Children","children":["main.c1","main.c2"]}}'),
  ]);
  const view = foldEvents(emptyView(actor('main')), events);
  const first = view.items[0];
  assert.ok(first !== undefined && first.kind === 'Turn', `the turn's divider comes first: ${JSON.stringify(first)}`);
  assert.equal(first.label, 'Turn 1');
  assert.equal(view.items[1]?.kind, 'User');
  assert.deepEqual(tools(view.items), [
    'Run python3 lib/greet.py && echo done… | python3 lib/greet.py && echo done…',
    'Edit /workspace/lib/greet.py | /workspace/lib/greet.py',
    'GET https://example.com/a?b=1 | https://example.com/a?b=1',
    'Wait for main.c1, main.c2 | main.c1, main.c2',
  ]);
  // A card names what it changed, unless its title already names the one file.
  const changed = view.items.flatMap((item) => (item.kind === 'Tool' ? [changedLine(item)] : []));
  assert.deepEqual(changed, ['Changed: /workspace/out.txt, /workspace/lib/a.py', '', '', '']);
  // The working line names the call that runs, the latest first.
  assert.equal(currentStep(view), 'Wait for main.c1, main.c2');
});

test('32.1: the working line says the agent waits for the model, or writes, when no call runs; and nothing once stopped', () => {
  const events = agentEvents(['"kind":"user_message","text":"Hi.","images":[],"priority":"Next"', call('c1', '{"kind":"Exec","tool":"shell","program":{"kind":"Shell","command":"ls"}}'), succeeded('c1', []), '"kind":"stopped","reason":{"kind":"Completed"}']);
  const waiting = foldEvents(emptyView(actor('main')), events.slice(0, 3));
  assert.equal(waiting.activity, 'Working');
  assert.equal(currentStep(waiting), 'Waiting for the model');
  assert.equal(currentStep(applyDelta(waiting, 'Hel')), 'Writing a reply');
  assert.equal(currentStep(foldEvents(waiting, events.slice(3))), '');
});

test('32.1: a model provider\'s error says what happened, that the files are kept, and to send again; the provider\'s words are behind "more"', () => {
  const events = agentEvents([
    '"kind":"user_message","text":"Hi.","images":[],"priority":"Next"',
    '"kind":"error","error":{"kind":"ModelFailed","failure":{"kind":"ProviderError","status":529,"detail":"overloaded","retried":2}}',
    '"kind":"stopped","reason":{"kind":"Failed","detail":"the model call failed: ProviderError"}',
  ]);
  const view = foldEvents(emptyView(actor('main')), events);
  assert.deepEqual(
    view.items.slice(1).map((item) => (item.kind === 'Notice' ? { tone: item.tone, text: item.text, more: item.more, retry: item.retry } : item.kind === 'Stopped' ? item.text : item.kind)),
    [
      {
        tone: 'Error',
        text: 'The model provider returned an error (HTTP 529) three times, so this turn stopped. Your files are as the last step left them. Send the message again to retry.',
        more: 'The provider said: overloaded',
        retry: true,
      },
      'Stopped: the model provider failed.',
    ],
  );
  assert.equal(view.stopped, 'Stopped: the model provider failed.');
  // Another failure keeps its own words and offers no retry.
  const other = foldEvents(emptyView(actor('main')), agentEvents(['"kind":"user_message","text":"Hi.","images":[],"priority":"Next"', '"kind":"stopped","reason":{"kind":"Failed","detail":"the budget ran out"}']));
  assert.equal(other.stopped, 'Stopped: the budget ran out');
});
