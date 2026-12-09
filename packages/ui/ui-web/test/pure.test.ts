import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId, directoryActor } from '@fwa/core';
import type { DirectoryEvent, DirectoryState } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { EMPTY_GRAPH, applyDelta, describeInvocation, emptyView, foldEvents, foldFrames, foldGraph, layoutGraph, lineDiff, planRows, sseFeed, viewFrom, workspaceOf } from '../src/pure/index.ts';

function actor(text: string): ActorId {
  if (!ActorId.is(text)) throw new Error(`not an actor id: ${text}`);
  return text;
}

test('server-sent events parse the same however the text is cut', () => {
  const text = ': a comment\n\ndata: {"a":1}\n\nevent: error\r\ndata: first\r\ndata: second\r\n\r\ndata:no space\n\nid: 7\n\ndata: unfinished';
  const whole = sseFeed('', text);
  assert.deepEqual(whole.messages, [
    { event: 'message', data: '{"a":1}' },
    { event: 'error', data: 'first\nsecond' },
    { event: 'message', data: 'no space' },
  ]);
  assert.equal(whole.pending, 'data: unfinished');
  for (let cut = 1; cut < text.length; cut += 1) {
    const first = sseFeed('', text.slice(0, cut));
    const second = sseFeed(first.pending, text.slice(cut));
    assert.deepEqual([...first.messages, ...second.messages], whole.messages, `cut at ${cut}`);
    assert.equal(second.pending, whole.pending, `cut at ${cut}`);
  }
});

test('a line diff keeps what is the same and marks what changed', () => {
  const show = (before: string, after: string): string =>
    lineDiff(before, after)
      .map((line) => `${line.kind === 'Same' ? ' ' : line.kind === 'Added' ? '+' : '-'}${line.text}`)
      .join('|');
  assert.equal(show('a\nb\nc\n', 'a\nB\nc\n'), ' a|-b|+B| c');
  assert.equal(show('', 'x\ny'), '+x|+y');
  assert.equal(show('x\ny', ''), '-x|-y');
  assert.equal(show('same', 'same'), ' same');
  assert.equal(show('a\nb\nc\nd', 'a\nc\nd\ne'), ' a|-b| c| d|+e');
  assert.equal(show('one\ntwo', 'zero\none\ntwo'), '+zero| one| two');
  // Applying the diff gives the new text.
  const before = 'k\nl\nm\nn\no\np';
  const after = 'l\nx\nn\np\nq\nk';
  assert.equal(lineDiff(before, after).filter((line) => line.kind !== 'Removed').map((line) => line.text).join('\n'), after);
  assert.equal(lineDiff(before, after).filter((line) => line.kind !== 'Added').map((line) => line.text).join('\n'), before);
});

/** Agent events from `from` on, numbered in order. */
function agentEvents(lines: readonly string[], from = 0): client.ConversationEvent[] {
  return lines.map((line, index) => {
    const seq = from + index;
    const parsed = parseJson(client.conversationEvent, `{"kind":"Agent","event":{"seq":${seq},"at":${1000 + seq},${line}}}`);
    if (!parsed.ok) throw new Error(`event ${seq} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
    return parsed.value;
  });
}

const usage = '"usage":{"input":10,"output":5,"cacheRead":4,"cacheWrite":0}';
const payload = (text: string): string => `{"mediaType":"text/plain","text":${JSON.stringify(text)}}`;
const read = (path: string): string => `{"kind":"File","tool":"read_file","op":{"kind":"Read","path":"${path}","range":{"kind":"Whole"}}}`;

test('a conversation view pairs each call with its result, whatever order they finish in', () => {
  const events = agentEvents([
    '"kind":"user_message","text":"Read both.","images":[],"priority":"Next"',
    `"kind":"assistant_message","effect":"e1","message":{"parts":[{"kind":"Text","text":"Reading."},{"kind":"ToolUse","call":"c1","name":"read_file","args":${payload('{}')},"invocation":${read('/workspace/a')}},{"kind":"ToolUse","call":"c2","name":"read_file","args":${payload('{}')},"invocation":${read('/workspace/b')}}],"stop":{"kind":"ToolUse"},${usage}}`,
    `"kind":"tool_call","effect":"e2","ref":{"kind":"Model","call":"c1"},"invocation":${read('/workspace/a')}`,
    `"kind":"tool_call","effect":"e3","ref":{"kind":"Model","call":"c2"},"invocation":${read('/workspace/b')}`,
    `"kind":"tool_result","ref":{"kind":"Model","call":"c2"},"outcome":{"kind":"Failed","content":${payload('no such file')}}`,
    `"kind":"tool_result","ref":{"kind":"Model","call":"c1"},"outcome":{"kind":"Succeeded","content":${payload('alpha')},"offload":{"kind":"Inline"},"changes":[],"seen":[],"images":[]}`,
    '"kind":"stopped","reason":{"kind":"UserStopped"}',
  ]);
  const summary = (view: ReturnType<typeof emptyView>): string[] =>
    view.items.map((item) => (item.kind === 'Tool' ? `${item.title} [${item.status}] ${item.output}` : item.kind === 'Stopped' ? `${item.kind} ${item.text}` : item.kind === 'User' || item.kind === 'Assistant' ? `${item.kind}: ${item.text}` : item.kind));

  const main = actor('main');
  const partway = foldEvents(emptyView(main), events.slice(0, 3));
  assert.deepEqual(summary(partway), ['User: Read both.', 'Assistant: Reading.', 'Read /workspace/a [Running] ', 'Read /workspace/b [Proposed] ']);
  assert.equal(partway.activity, 'Working');

  // Streamed text shows until the stored message replaces it.
  const streaming = applyDelta(applyDelta(partway, 'Al'), 'most');
  assert.equal(streaming.streaming, 'Almost');

  const whole = foldEvents(streaming, events.slice(3));
  assert.deepEqual(summary(whole), ['User: Read both.', 'Assistant: Reading.', 'Read /workspace/a [Succeeded] alpha', 'Read /workspace/b [Failed] no such file', 'Stopped Stopped']);
  assert.equal(whole.activity, 'Stopped');
  assert.equal(partway.stops, 0);
  assert.equal(whole.stops, 1);
  // A turn that begins and ends in one batch is counted as well: a page that only saw it stopped before and after still sees it ended.
  const again = agentEvents(['"kind":"user_message","text":"Again.","images":[],"priority":"Next"', '"kind":"stopped","reason":{"kind":"UserStopped"}'], 7);
  const twice = foldEvents(whole, again);
  assert.equal(twice.activity, 'Stopped');
  assert.equal(twice.stops, 2);
  assert.equal(whole.streaming, '');
  assert.deepEqual(whole.tokens, { input: 10, output: 5, cacheRead: 4, cacheWrite: 0 });
  assert.equal(whole.next, 7);
  // Folding in two steps or in one gives the same view, and items that did not change are the same objects.
  assert.deepEqual(foldEvents(emptyView(main), events), { ...whole, streaming: '' });
  assert.equal(whole.items[0], partway.items[0]);

  // Events out of sequence are a fault, not something to show.
  assert.throws(() => foldEvents(partway, events.slice(4)), /expected event 3, was given event 4/);
  // A range read from the middle shows a result whose call it did not see.
  const tail = foldEvents(viewFrom(main, 4), events.slice(4));
  assert.deepEqual(summary(tail), ['Earlier call [Failed] no such file', 'Earlier call [Succeeded] alpha', 'Stopped Stopped']);
});

function record(state: DirectoryState, body: string): { readonly state: DirectoryState; readonly event: DirectoryEvent } {
  const parsed = parseJson(client.conversationEvent, `{"kind":"Directory","event":{"seq":${state.seq},"at":5,${body}}}`);
  if (!parsed.ok || parsed.value.kind !== 'Directory') throw new Error('the directory event does not parse');
  return { state: foldGraph(state, parsed.value.event), event: parsed.value.event };
}

test('the graph folds by the directory actor\'s rule and is laid out as a tree of who started whom', () => {
  const entry = (id: string, kind: string, at: number): string => `"kind":"conversation_recorded","entry":{"id":"${id}","conversation":"${kind}","role":"r","state":"Started","createdAt":${at},"updatedAt":${at}}`;
  const link = (kind: string, source: string, target: string): string => `"kind":"link_recorded","entry":{"link":"${kind}","source":"${source}","target":"${target}","event":{"actor":"main","seq":3},"detail":""}`;
  let state = EMPTY_GRAPH;
  const events: DirectoryEvent[] = [];
  for (const body of [
    entry('main', 'Agent', 1),
    entry('main.w1', 'Workflow', 2),
    link('spawned', 'main', 'main.w1'),
    entry('main.w1.b', 'Agent', 4),
    entry('main.w1.a', 'Agent', 3),
    link('node_of', 'main.w1.a', 'main.w1'),
    link('node_of', 'main.w1.b', 'main.w1'),
    link('data', 'main.w1.a', 'main.w1.b'),
    entry('main.c1', 'Agent', 5),
    link('spawned', 'main', 'main.c1'),
    link('mail', 'main.c1', 'main'),
    link('spawned', 'main', 'not-recorded'),
  ]) {
    const next = record(state, body);
    state = next.state;
    events.push(next.event);
  }
  // The client's fold is the actor's own.
  assert.deepEqual(state, events.reduce(directoryActor.apply, directoryActor.initial));
  assert.throws(() => foldGraph(state, events[0]!), /the graph is at event 12 and was given event 0/);

  const layout = layoutGraph(state);
  assert.deepEqual(layout.nodes.map((node) => `${node.id} ${node.column},${node.row}`), ['main 0,0', 'main.w1 1,1', 'main.w1.a 2,2', 'main.w1.b 2,3', 'main.c1 1,4']);
  assert.equal(layout.columns, 3);
  assert.equal(layout.rows, 5);
  // A link to a conversation the directory does not hold is not drawn.
  assert.deepEqual(layout.edges.map((edge) => `${edge.source} ${edge.link} ${edge.target}${edge.structural ? '' : ' *'}`), [
    'main spawned main.w1',
    'main.w1.a node_of main.w1',
    'main.w1.b node_of main.w1',
    'main.w1.a data main.w1.b *',
    'main spawned main.c1',
    'main.c1 mail main *',
  ]);
  assert.deepEqual(layoutGraph(EMPTY_GRAPH), { nodes: [], edges: [], columns: 0, rows: 0 });
});

test('21.4, A4: the frames of a follow fold in order; a catch-up clears the status, a fault says it, and an event out of sequence refuses them all (third review, B6)', () => {
  const main = actor('main');
  const other = actor('main.c1');
  const events = agentEvents(['"kind":"user_message","text":"One.","images":[],"priority":"Next"', '"kind":"user_message","text":"Two.","images":[],"priority":"Next"', '"kind":"stopped","reason":{"kind":"UserStopped"}']);
  const event = (index: number): client.Frame => ({ kind: 'Event', conversation: main, event: events[index]! });
  const folded = foldFrames(emptyView(main), [
    event(0),
    { kind: 'Delta', conversation: main, text: 'Thinking' },
    { kind: 'CaughtUp', conversation: main, next: 1 },
    // A frame of another conversation is not this view's, whatever it holds.
    { kind: 'Event', conversation: other, event: events[2]! },
    event(1),
  ]);
  assert.ok(folded.ok);
  assert.deepEqual(folded.value.status, { kind: 'Clear' });
  assert.equal(folded.value.view.next, 2);
  assert.deepEqual(folded.value.view, foldEvents(applyDelta(foldEvents(emptyView(main), events.slice(0, 1)), 'Thinking'), events.slice(1, 2)));

  const fault = foldFrames(folded.value.view, [{ kind: 'Fault', conversation: main, detail: 'the core failed' }]);
  assert.ok(fault.ok);
  assert.deepEqual(fault.value.status, { kind: 'Fault', detail: 'the core failed' });
  assert.deepEqual(foldFrames(folded.value.view, []), { ok: true, value: { view: folded.value.view, status: { kind: 'Unchanged' } } });

  // An event given twice is a fault: nothing of the frames is folded, so the view stays right up to where it was.
  assert.deepEqual(foldFrames(emptyView(main), [event(0), event(0), event(1)]), { ok: false, error: 'conversation main: expected event 1, was given event 0' });
  assert.deepEqual(foldFrames(folded.value.view, [event(0)]), { ok: false, error: 'conversation main: expected event 2, was given event 0' });
});

test('5.1, 21.4: the Files tab reads a workspace for every conversation but the session directory and a workflow, one the page\'s graph does not hold yet included (third review, B4)', () => {
  const directory = actor('directory');
  const entry = (id: string, kind: string): string => `"kind":"conversation_recorded","entry":{"id":"${id}","conversation":"${kind}","role":"r","state":"Started","createdAt":1,"updatedAt":1}`;
  let graph = EMPTY_GRAPH;
  for (const body of [entry('main', 'Agent'), entry('main.w1', 'Workflow'), entry('main.w1.a', 'Agent')]) graph = record(graph, body).state;
  assert.equal(workspaceOf(graph, directory, directory), 'Directory');
  assert.equal(workspaceOf(graph, directory, actor('main.w1')), 'Workflow');
  assert.equal(workspaceOf(graph, directory, actor('main')), 'Read');
  assert.equal(workspaceOf(graph, directory, actor('main.w1.a')), 'Read');
  // A child spawned a moment ago, before the graph's event for it reached the page: the server is asked.
  assert.equal(workspaceOf(graph, directory, actor('main.c9')), 'Read');
  assert.equal(workspaceOf(EMPTY_GRAPH, directory, actor('main')), 'Read');
});

test('20.8: a plan folds into the view with what was handed on and how it ended, and its graph is drawn by stage', () => {
  const brief = (role: string): string =>
    `{"role":{"role":"${role}","withoutTools":[],"extraInstructions":""},"objective":"Do it.","context":[{"kind":"Note","text":"A task."}],"boundaries":{"kind":"ReadOnly"},"output":{"kind":"String"},"acceptance":[{"kind":"ModelJudged","name":"ok","criterion":"Done."}],"stepCap":5,"budget":{"tokens":1000,"spend":1000,"wallMs":60000}}`;
  const delegated = (id: string, role: string, after: string): string =>
    `{"id":"${id}","text":"Do ${id}.","after":[${after}],"work":{"kind":"Delegated","brief":${brief(role)},"base":{"kind":"Planner"},"retries":0}}`;
  const plan = (design: string): string =>
    `{"tasks":[${delegated('survey', 'reader', '')},{"id":"design","text":"Do design.","after":["survey"],"work":{"kind":"Own","status":"${design}"}},${delegated('build', 'implementer', '"design"')},${delegated('lint', 'reviewer', '')}],"concurrency":2,"budget":{"tokens":5000,"spend":5000,"wallMs":60000}}`;
  const report = (task: string, end: string): string =>
    `{"workflow":"main.w1","report":{"task":"${task}","end":"${end}","detail":"","provenance":{"kind":"Unverified"},"tokens":10,"spend":10}}`;
  const events = agentEvents([
    `"kind":"plan_changed","plan":${plan('Pending')}`,
    '"kind":"plan_released","workflow":"main.w1","tasks":[{"task":"survey","base":{"kind":"Start"}},{"task":"lint","base":{"kind":"Start"}}],"reserved":{"tokens":2000,"spend":2000}',
    `"kind":"mail_in","from":"main.w1","body":{"kind":"PlanTask",${report('survey', 'Succeeded').slice(1, -1)}}`,
    `"kind":"mail_in","from":"main.w1","body":{"kind":"PlanTask",${report('lint', 'Failed').slice(1, -1)}}`,
    `"kind":"plan_changed","plan":${plan('Done')}`,
  ]);
  const view = foldEvents(emptyView(actor('main')), events);
  assert.ok(view.plan !== undefined);
  assert.equal(view.plan.workflow.kind, 'Some');
  assert.deepEqual(view.plan.reports.map((entry) => `${entry.task}:${entry.end}`), ['survey:Succeeded', 'lint:Failed']);
  // Stages follow the longest chain before each task; within one, the plan's order.
  assert.deepEqual(
    planRows(view.plan).map((row) => `${row.stage} ${row.id} ${row.who} ${row.said}${row.after.length === 0 ? '' : ` after ${row.after.join(',')}`}`),
    ['0 survey reader Succeeded', '0 lint reviewer Failed', '1 design yours Done after survey', '2 build implementer Waiting after design'],
  );
  // Folding in two steps gives the same plan, and the call that wrote it reads as a plan.
  assert.deepEqual(foldEvents(foldEvents(emptyView(actor('main')), events.slice(0, 2)), events.slice(2)).plan, view.plan);
  assert.equal(emptyView(actor('main')).plan, undefined);
  const written = parseJson(client.conversationEvent, `{"kind":"Agent","event":{"seq":0,"at":1,"kind":"tool_call","effect":"e1","ref":{"kind":"Model","call":"c1"},"invocation":{"kind":"Plan","tool":"plan","plan":${plan('Pending')}}}}`);
  assert.ok(written.ok && written.value.kind === 'Agent' && written.value.event.kind === 'tool_call');
  const said = describeInvocation(written.value.event.invocation);
  assert.equal(said.title, 'Plan 4 tasks');
  assert.match(said.detail.kind === 'Plain' ? said.detail.text : '', /^build \[implementer\] after design: Do build\.$/m);
});
