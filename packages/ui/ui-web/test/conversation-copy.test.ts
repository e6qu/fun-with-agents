// What the conversation says about its tool calls and turns (DESIGN 32.1):
// a card's title names the call and its subject, the working line names the
// step, and a failed model call says what happened and what to do.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { applyDelta, changedLine, currentStep, emptyView, fileChanges, foldEvents, shortCommand } from '../src/pure/index.ts';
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
    '$ python3 lib/greet.py && echo done… | python3 lib/greet.py && echo done…',
    'Edit /workspace/lib/greet.py | /workspace/lib/greet.py',
    'GET https://example.com/a?b=1 | https://example.com/a?b=1',
    'Wait main.c1, main.c2 | main.c1, main.c2',
  ]);
  // A card names what it changed, unless its title already names the one file.
  const changed = view.items.flatMap((item) => (item.kind === 'Tool' ? [changedLine(item)] : []));
  assert.deepEqual(changed, ['Changed: /workspace/out.txt, /workspace/lib/a.py', '', '', '']);
  // The working line names the call that runs, the latest first.
  assert.equal(currentStep(view), 'Wait main.c1, main.c2');
});

test('32.1, C6: a memory index that does not exist yet is shown as no notes, not a failed step; any other failed read still fails', () => {
  const read = (index: number, path: string): string =>
    `"kind":"tool_call","effect":"e${index}","ref":{"kind":"System","purpose":"${index === 0 ? 'MemoryIndex' : 'ProjectInstructions'}","index":0},"invocation":{"kind":"File","tool":"read_file","op":{"kind":"Read","path":"${path}","range":{"kind":"Whole"}}}`;
  const failed = (index: number, text: string): string =>
    `"kind":"tool_result","ref":{"kind":"System","purpose":"${index === 0 ? 'MemoryIndex' : 'ProjectInstructions'}","index":0},"outcome":{"kind":"Failed","content":${payload(text)}}`;
  const view = foldEvents(
    emptyView(actor('main')),
    agentEvents([
      read(0, '/memory/MEMORY.md'),
      failed(0, 'no such file or directory: /memory/MEMORY.md'),
      read(1, '/workspace/AGENTS.md'),
      failed(1, 'no such file or directory: /workspace/AGENTS.md'),
    ]),
  );
  const cards = view.items.flatMap((item) => (item.kind === 'Tool' ? [`${item.subject}: ${item.status}, ${item.output}`] : []));
  assert.deepEqual(cards, ['/memory/MEMORY.md: Succeeded, No notes yet', '/workspace/AGENTS.md: Failed, no such file or directory: /workspace/AGENTS.md']);
});

test('32.3: what a file became is worked out from the calls that succeeded: written then edited is one new file, and a failed edit changes nothing', () => {
  const write = (path: string, content: string): string => `{"kind":"File","tool":"write_file","op":{"kind":"Write","path":"${path}","content":${payload(content)},"mode":"CreateOrOverwrite"}}`;
  const edit = (path: string, find: string, replace: string): string =>
    `{"kind":"File","tool":"edit_file","op":{"kind":"Edit","path":"${path}","find":${JSON.stringify(find)},"replace":${JSON.stringify(replace)},"occurrence":"ExactlyOne"}}`;
  // A model's calls come in its message; a call can also be seen first as it starts.
  const asked = (effect: string, calls: readonly (readonly [string, string])[]): string =>
    `"kind":"assistant_message","effect":"${effect}","message":{"parts":[${calls.map(([call, invocation]) => `{"kind":"ToolUse","call":"${call}","name":"tool","args":${payload('{}')},"invocation":${invocation}}`).join(',')}],"stop":{"kind":"ToolUse"},"usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0}}`;
  const started = (call: string, invocation: string): string => `"kind":"tool_call","effect":"e${call}","ref":{"kind":"Model","call":"${call}"},"invocation":${invocation}`;
  const failed = (call: string): string => `"kind":"tool_result","ref":{"kind":"Model","call":"${call}"},"outcome":{"kind":"Failed","content":${payload('no match')}}`;
  const events = agentEvents([
    asked('m1', [['c1', write('/workspace/hello.py', 'def greet(name):\n    return f"Hello, {name}!"\n')]]),
    succeeded('c1', [added('/workspace/hello.py')]),
    asked('m2', [
      ['c2', edit('/workspace/hello.py', 'Hello, {name}!', 'Hi, {name}!')],
      ['c3', edit('/workspace/hello.py', 'missing', 'x')],
    ]),
    started('c2', edit('/workspace/hello.py', 'Hello, {name}!', 'Hi, {name}!')),
    succeeded('c2', [modified('/workspace/hello.py')]),
    failed('c3'),
    started('c4', edit('/workspace/old.txt', 'a', 'b')),
    succeeded('c4', [modified('/workspace/old.txt')]),
  ]);
  // The results come in a second batch, as they do when a page reads a conversation in parts.
  const view = foldEvents(foldEvents(emptyView(actor('main')), events.slice(0, 2)), events.slice(2));
  assert.deepEqual(view.pendingEdits, []);
  const shown = fileChanges(view.fileEdits).map((file) => `${file.path}|${file.lines.map((line) => `${line.kind[0]}${line.text}`).join(',')}`);
  assert.deepEqual(shown, ['/workspace/hello.py|Adef greet(name):,A    return f"Hi, {name}!"', '/workspace/old.txt|Ra,Ab']);
});

test('32.3: edits to a file whose content is not known are shown one after another, and "$&" in a replacement stays as written', () => {
  const shown = fileChanges([
    { kind: 'Edit', path: 'a.txt', find: 'one', replace: 'two', all: false },
    { kind: 'Edit', path: 'a.txt', find: 'three', replace: 'four', all: false },
    { kind: 'Write', path: 'b.txt', content: 'x x\n' },
    { kind: 'Edit', path: 'b.txt', find: 'x', replace: '$&y', all: true },
  ]).map((file) => `${file.path}|${file.lines.map((line) => `${line.kind[0]}${line.text}`).join(',')}`);
  assert.deepEqual(shown, ['a.txt|Rone,Atwo,Rthree,Afour', 'b.txt|A$&y $&y']);
});

test('32.1: the working line says the agent waits for the model, or writes, when no call runs; and nothing once stopped', () => {
  const events = agentEvents(['"kind":"user_message","text":"Hi.","images":[],"priority":"Next"', call('c1', '{"kind":"Exec","tool":"shell","program":{"kind":"Shell","command":"ls"}}'), succeeded('c1', []), '"kind":"stopped","reason":{"kind":"Completed"}']);
  const waiting = foldEvents(emptyView(actor('main')), events.slice(0, 3));
  assert.equal(waiting.activity, 'Working');
  assert.equal(currentStep(waiting), 'Thinking');
  assert.equal(currentStep(applyDelta(waiting, 'Hel')), 'Writing');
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
        text: 'Provider error (HTTP 529) ×3',
        more: 'overloaded',
        retry: true,
      },
      'Stopped: provider error',
    ],
  );
  assert.equal(view.stopped, 'Stopped: provider error');
  // Another failure keeps its own words and offers no retry.
  const other = foldEvents(emptyView(actor('main')), agentEvents(['"kind":"user_message","text":"Hi.","images":[],"priority":"Next"', '"kind":"stopped","reason":{"kind":"Failed","detail":"the budget ran out"}']));
  assert.equal(other.stopped, 'Stopped: the budget ran out');
});
