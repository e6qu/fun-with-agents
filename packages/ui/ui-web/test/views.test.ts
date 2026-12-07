// The pure parts of the agents, workflows, navigation and observability views (design 32.3).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId, Count, MicroUsd, NodeId, RoleName, SpanId, TokenCount, TraceId, parseWorkflow, textPayload } from '@fwa/core';
import type { Brief, BrandError, DirectoryState, LogLevel, MetricPoint, Result, Signal, SignalAttribute, SignalComponent, SpanStatus, Workflow, WorkflowEvent, WorkflowNode } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import {
  CENTRE_VIEWS,
  EMPTY_GRAPH,
  centreId,
  centreLabel,
  centreOf,
  agentTree,
  childrenOf,
  describeMergeState,
  describeNodeState,
  emptyView,
  foldEvents,
  foldGraph,
  formatMs,
  formatRoute,
  formatRunRoute,
  jumpEntries,
  logRows,
  matchJump,
  mergeStateOf,
  metricRows,
  parentOf,
  parseRoute,
  parseUnified,
  turnsChanges,
  pathTo,
  signalTarget,
  spanRows,
  workflowDag,
} from '../src/pure/index.ts';

function must<T>(result: Result<T, BrandError>): T {
  if (!result.ok) throw new Error(`not valid: ${JSON.stringify(result.error)}`);
  return result.value;
}
const actor = (text: string): ActorId => must(ActorId.parse(text));
const node = (text: string): NodeId => must(NodeId.parse(text));

function directory(bodies: readonly string[]): DirectoryState {
  let state = EMPTY_GRAPH;
  for (const body of bodies) {
    const parsed = parseJson(client.conversationEvent, `{"kind":"Directory","event":{"seq":${state.seq},"at":5,${body}}}`);
    if (!parsed.ok || parsed.value.kind !== 'Directory') throw new Error(`the directory event does not parse: ${body}`);
    state = foldGraph(state, parsed.value.event);
  }
  return state;
}
const entry = (id: string, kind: string, at: number, state = 'Started'): string =>
  `"kind":"conversation_recorded","entry":{"id":"${id}","conversation":"${kind}","role":"r","state":"${state}","createdAt":${at},"updatedAt":${at}}`;
const link = (kind: string, source: string, target: string): string => `"kind":"link_recorded","entry":{"link":"${kind}","source":"${source}","target":"${target}","event":{"actor":"main","seq":3},"detail":""}`;

const SESSION = directory([
  entry('main', 'Agent', 1),
  entry('main.w1', 'Workflow', 2),
  link('spawned', 'main', 'main.w1'),
  entry('main.w1.plan', 'Agent', 3),
  link('node_of', 'main.w1.plan', 'main.w1'),
  entry('main.1', 'Agent', 4, 'Completed'),
  link('spawned', 'main', 'main.1'),
  entry('main.1.1', 'Agent', 5),
  link('spawned', 'main.1', 'main.1.1'),
]);

test('32.3 UI4, UI6: the agents are a tree of who started whom, and each has a trail back to the root', () => {
  const tree = agentTree(SESSION);
  const flat = (nodes: typeof tree, depth: number): string[] => nodes.flatMap((n) => [`${'  '.repeat(depth)}${n.id}`, ...flat(n.children, depth + 1)]);
  assert.deepEqual(flat(tree, 0), ['main', '  main.w1', '    main.w1.plan', '  main.1', '    main.1.1']);
  assert.deepEqual(pathTo(SESSION, actor('main.1.1')), ['main', 'main.1', 'main.1.1']);
  assert.deepEqual(pathTo(SESSION, actor('main.w1.plan')), ['main', 'main.w1', 'main.w1.plan']);
  assert.deepEqual(pathTo(SESSION, actor('main')), ['main']);
  assert.equal(parentOf(SESSION, actor('main.1')), 'main');
  assert.equal(parentOf(SESSION, actor('main')), undefined);
  assert.deepEqual(childrenOf(SESSION, actor('main')).map((child) => child.id), ['main.w1', 'main.1']);
});

test('32.3 UI6: the address names the agent and the centre tab, and reads back the same', () => {
  const chat = { kind: 'Chat' } as const;
  assert.deepEqual(parseRoute('#agent/main.w1'), { conversation: 'main.w1', centre: chat, run: undefined });
  assert.deepEqual(parseRoute(''), { conversation: undefined, centre: chat, run: undefined });
  assert.deepEqual(parseRoute('#agent/main/nonsense'), { conversation: 'main', centre: chat, run: undefined });
  assert.deepEqual(parseRoute('#agent/%E0%A4'), { conversation: undefined, centre: chat, run: undefined });
  assert.deepEqual(parseRoute('#agent/main/diff/src/retry.ts'), { conversation: 'main', centre: { kind: 'Diff', path: '/src/retry.ts' }, run: undefined });
  const centres = [chat, { kind: 'Diff', path: '/workspace/src/a b.ts' }, { kind: 'File', path: '/workspace/notes.txt' }, { kind: 'Graph' }, { kind: 'Logs' }, { kind: 'Traces' }, { kind: 'Metrics' }, { kind: 'Decisions' }] as const;
  for (const centre of centres) {
    assert.deepEqual(parseRoute(formatRoute({ conversation: 'main.w1.plan', centre })), { conversation: 'main.w1.plan', centre, run: undefined });
    assert.deepEqual(centreOf(centreId(centre)), centre, 'a tab id names its tab');
  }
  assert.equal(formatRoute({ conversation: 'main', centre: chat }), '#agent/main');
  assert.equal(formatRoute({ conversation: 'main', centre: { kind: 'Diff', path: '/workspace/src/retry.ts' } }), '#agent/main/diff/workspace/src/retry.ts');
  assert.equal(centreLabel({ kind: 'Diff', path: '/workspace/src/retry.ts' }, 'main'), 'retry.ts');
  assert.equal(centreLabel(chat, 'test-fixer'), 'test-fixer');
});

test('UI6, 32.5: the panel has an address for one run; the addresses of the earlier page still open', () => {
  assert.equal(formatRunRoute('call/7'), '#panel/run/call%2F7');
  assert.deepEqual(parseRoute(formatRunRoute('call/7')), { conversation: undefined, centre: { kind: 'Chat' }, run: 'call/7' });
  assert.deepEqual(parseRoute('#panel/run/'), { conversation: undefined, centre: { kind: 'Chat' }, run: undefined });
  for (const view of CENTRE_VIEWS) {
    assert.deepEqual(parseRoute(`#c=main&v=${view.toLowerCase()}`), { conversation: 'main', centre: { kind: view }, run: undefined }, 'an address from before the redesign');
  }
  for (const view of ['conversation', 'details', 'files', 'terminal', 'turns', 'activity', 'nonsense']) {
    assert.deepEqual(parseRoute(`#c=main.w1&v=${view}`), { conversation: 'main.w1', centre: { kind: 'Chat' }, run: undefined });
  }
  assert.deepEqual(parseRoute('#c=%E0%A4'), { conversation: undefined, centre: { kind: 'Chat' }, run: undefined });
});

test('32.3 UI6: the palette finds agents, workflows, nodes, the log, files, views and actions, names that start with the text first, in groups', () => {
  const entries = jumpEntries(SESSION, actor('directory'), { conversation: actor('main'), paths: ['/workspace/plan.md', '/workspace/notes.txt'] }, [{ id: 'panel', label: 'Toggle terminal', keys: 'Ctrl+`' }]);
  assert.deepEqual(
    entries.map((e) => `${e.group} ${e.detail} ${e.label}`),
    [
      'Agents r main',
      'Agents workflow main.w1',
      'Agents node main.w1 › plan',
      'Agents r main.1',
      'Agents r main.1.1',
      'Files file /workspace/plan.md',
      'Files file /workspace/notes.txt',
      'Views view Graph',
      'Views view Logs',
      'Views view Traces',
      'Views view Metrics',
      'Views view Decisions',
      'Views log Session log',
      'Actions  Toggle terminal',
    ],
  );
  assert.deepEqual(
    matchJump(entries, 'PLAN', 10).map((e) => e.id),
    ['node:main.w1.plan', 'file:/workspace/plan.md'],
    'grouped: agents before files',
  );
  assert.deepEqual(matchJump(entries, 'logs', 10)[0]?.target, { kind: 'Open', conversation: undefined, centre: { kind: 'Logs' } }, 'Ctrl+K, "logs", Enter opens Logs');
  assert.equal(matchJump(entries, '', 3).length, 3);
  assert.deepEqual(matchJump(entries, 'notes', 1)[0]?.target, { kind: 'Open', conversation: 'main', centre: { kind: 'File', path: '/workspace/notes.txt' } });
  assert.deepEqual(matchJump(entries, 'workflow', 1)[0]?.target, { kind: 'Open', conversation: 'main.w1', centre: { kind: 'Graph' } }, 'a workflow opens its graph');
  const action = matchJump(entries, 'terminal', 5)[0];
  assert.deepEqual([action?.keys, action?.target], ['Ctrl+`', { kind: 'Action', action: 'panel' }]);
});

function brief(objective: string): Brief {
  return {
    role: { role: must(RoleName.parse('implementer')), withoutTools: [], extraInstructions: '' },
    objective,
    context: [{ kind: 'Note', text: 'A step.' }],
    boundaries: { kind: 'ReadOnly' },
    output: { kind: 'String' },
    acceptance: [{ kind: 'ModelJudged', name: 'ok', criterion: 'It is done.' }],
    stepCap: must(Count.parse(5)),
    budget: { tokens: must(TokenCount.parse(1000)), spend: must(MicroUsd.parse(1000)), wallMs: must(Count.parse(60_000)) },
  };
}
function step(id: string, inputs: readonly string[]): WorkflowNode {
  return { id: node(id), brief: brief(`Do ${id}.`), inputs, base: { kind: 'Start' }, retries: must(Count.parse(1)) };
}
function diamond(): Workflow {
  const parsed = parseWorkflow({
    plan: false,
    nodes: [step('plan', []), step('build-a', ['plan']), step('build-b', ['plan']), step('check', ['a', 'b']), step('note', ['topic'])],
    edges: [
      { from: node('plan'), to: node('build-a'), input: 'plan' },
      { from: node('plan'), to: node('build-b'), input: 'plan' },
      { from: node('build-a'), to: node('check'), input: 'a' },
      { from: node('build-b'), to: node('check'), input: 'b' },
    ],
    inputs: [{ node: node('note'), input: 'topic', content: textPayload('cats') }],
    results: [node('check')],
    onFailure: 'cancel_running',
    concurrency: must(Count.parse(2)),
    budget: { tokens: must(TokenCount.parse(10_000)), spend: must(MicroUsd.parse(10_000)), wallMs: must(Count.parse(600_000)) },
  });
  if (!parsed.ok) throw new Error('the workflow is not valid');
  return parsed.value;
}
function workflowEvents(bodies: readonly string[]): WorkflowEvent[] {
  return bodies.map((body, seq) => {
    const parsed = parseJson(client.conversationEvent, `{"kind":"Workflow","event":{"seq":${seq},"at":${seq},${body}}}`);
    if (!parsed.ok || parsed.value.kind !== 'Workflow') throw new Error(`the workflow event does not parse: ${body}`);
    return parsed.value.event;
  });
}
const out = (text: string): string => `{"mediaType":"text/plain","text":${JSON.stringify(text)}}`;

test('32.3 UI5: a workflow is laid out in layers by its longest paths, the same each time, and its nodes fold by the workflow\'s own rule', () => {
  const workflow = diamond();
  const before = workflowDag(workflow, []);
  assert.deepEqual(before.nodes.map((n) => `${n.id} ${n.column},${n.row} ${n.state.kind}`), ['plan 0,0 Ready', 'build-a 1,0 Blocked', 'build-b 1,1 Blocked', 'check 2,0 Blocked', 'note 0,1 Ready']);
  assert.equal(before.columns, 3);
  assert.equal(before.rows, 2);
  assert.deepEqual(workflowDag(workflow, []), before);
  assert.deepEqual(before.supplied, [{ node: 'note', input: 'topic', text: 'cats' }]);
  assert.equal(describeNodeState(before.nodes[3]!.state).detail, 'waiting');

  const events = workflowEvents([
    '"kind":"workflow_started"',
    '"kind":"node_preparing","node":"plan","effect":"e1"',
    '"kind":"node_started","node":"plan","agent":"main.w1.plan","layer":"l1"',
    '"kind":"node_failed","node":"plan","reason":"tests failed","final":false,"tokens":5,"spend":7',
    '"kind":"node_preparing","node":"plan","effect":"e2"',
    '"kind":"node_started","node":"plan","agent":"main.w1.plan-r1","layer":"l2"',
    `"kind":"node_succeeded","node":"plan","output":${out('the plan')},"layer":"l2","provenance":{"kind":"Verified","checks":["ok"]},"tokens":10,"spend":20`,
    '"kind":"node_preparing","node":"build-a","effect":"e3"',
  ]);
  const during = workflowDag(workflow, events);
  assert.equal(during.status, 'Running');
  const plan = during.nodes[0]!;
  assert.deepEqual([plan.state.kind, plan.attempts, plan.agents], ['Succeeded', 2, ['main.w1.plan', 'main.w1.plan-r1']]);
  assert.equal(describeNodeState(plan.state).detail, 'verified');
  assert.deepEqual(during.nodes.map((n) => n.state.kind), ['Succeeded', 'Preparing', 'Ready', 'Blocked', 'Ready']);
  assert.deepEqual(during.edges.map((e) => `${e.id} ${e.payload.kind === 'Carried' ? e.payload.text : '…'}`), ['plan->build-a:plan the plan', 'plan->build-b:plan the plan', 'build-a->check:a …', 'build-b->check:b …']);
  assert.equal(during.tokens, 15);
  // The positions do not move as the states change.
  assert.deepEqual(during.nodes.map((n) => [n.column, n.row]), before.nodes.map((n) => [n.column, n.row]));
});

function agentEvents(lines: readonly string[], from = 0): client.ConversationEvent[] {
  return lines.map((line, seq) => {
    const parsed = parseJson(client.conversationEvent, `{"kind":"Agent","event":{"seq":${from + seq},"at":${1000 + seq},${line}}}`);
    if (!parsed.ok) throw new Error(`event ${seq} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
    return parsed.value;
  });
}
const usage = '"usage":{"input":10,"output":5,"cacheRead":0,"cacheWrite":0}';
const judgeRef = '{"kind":"System","purpose":"AcceptanceCheck","index":0}';
const mergeRef = '{"kind":"Model","call":"c9"}';
const result = (child: string, outcome: string): string =>
  `"kind":"mail_in","from":"${child}","body":{"kind":"TaskResult","result":{"child":"${child}","outcome":${outcome},"layer":"l5","base":"l0","tokens":3,"spend":4}}`;

test('32.3 UI4: an agent\'s view holds its judges, its children\'s reports, its merges, its reply and how it stopped', () => {
  const events = agentEvents([
    `"kind":"assistant_message","effect":"e1","message":{"parts":[{"kind":"Text","text":"Done: 42"}],"stop":{"kind":"EndTurn"},${usage}}`,
    `"kind":"tool_call","effect":"e2","ref":${judgeRef},"invocation":{"kind":"Judge","tool":"acceptance_judge","name":"ok","criterion":"It is done."}`,
    `"kind":"judge_message","effect":"e2","message":{"parts":[{"kind":"Text","text":"PASS: it is"}],"stop":{"kind":"EndTurn"},${usage}}`,
    `"kind":"tool_result","ref":${judgeRef},"outcome":{"kind":"Succeeded","content":${out('it is')},"offload":{"kind":"Inline"},"changes":[],"seen":[],"images":[]}`,
    result('main.1', `{"kind":"Succeeded","output":${out('child done')},"provenance":{"kind":"Unverified"}}`),
    result('main.2', '{"kind":"Failed","reason":"no luck"}'),
    `"kind":"tool_call","effect":"e3","ref":${mergeRef},"invocation":{"kind":"File","tool":"merge_child","op":{"kind":"MergeChild","child":"main.1"}}`,
    '"kind":"stopped","reason":{"kind":"Completed"}',
  ]);
  const midway = foldEvents(emptyView(actor('main')), events);
  assert.deepEqual(midway.judgments.map((j) => `${j.name} ${j.status} ${j.verdict}`), ['ok Succeeded PASS: it is']);
  assert.deepEqual(midway.reports.map((r) => `${r.child} ${r.succeeded} ${r.text}`), ['main.1 true child done', 'main.2 false no luck']);
  assert.equal(midway.reply, 'Done: 42');
  assert.equal(midway.stopped, 'Done');
  assert.equal(describeMergeState(mergeStateOf(midway, actor('main.1'))), 'Merging');
  assert.deepEqual(mergeStateOf(midway, actor('main.2')), { kind: 'Reported', succeeded: false });
  assert.deepEqual(mergeStateOf(midway, actor('main.3')), { kind: 'NotReported' });
  const merged = foldEvents(midway, [
    ...agentEvents([`"kind":"tool_result","ref":${mergeRef},"outcome":{"kind":"Failed","content":${out("conflict in a.txt")}}`], 8),
  ]);
  assert.deepEqual(mergeStateOf(merged, actor('main.1')), { kind: 'MergeFailed', detail: 'conflict in a.txt' });
  // A merge's call is shown as a card with its title, not refused.
  assert.ok(merged.items.some((item) => item.kind === 'Tool' && item.title === 'Merge main.1' && item.status === 'Failed'));
});

test('32.3: a unified diff reads back into files and lines, a binary file named', () => {
  const files = parseUnified(
    [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-old',
      '+new',
      '\\ No newline at end of file',
      'diff --git a/img.png b/img.png',
      'Binary files a/img.png and /dev/null differ',
      'diff --git a/gone.txt b/gone.txt',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      '',
    ].join('\n'),
  );
  assert.deepEqual(
    files.map((f) => `${f.path}|${f.note}|${f.lines.map((l) => `${l.kind[0]}${l.text}`).join(',')}`),
    ['a.txt||S@@ -1,2 +1,2 @@,Skeep,Rold,Anew', 'img.png|A binary file: its change is not shown.|', 'gone.txt||S@@ -1 +0,0 @@,Rbye'],
  );
  assert.deepEqual(parseUnified(''), []);
  // A removed "-- " line and an added "++ " line inside a hunk are lines of the file, not the next file's header;
  // once the hunk's counts are read, a "--- "/"+++ " pair starts the next file.
  const dashes = parseUnified(['--- a/q.sql', '+++ b/q.sql', '@@ -1,2 +1,2 @@', '--- old note', '+++ new note', ' select 1;', '--- a/r.txt', '+++ b/r.txt', '@@ -1 +1 @@', '-r', '+s'].join('\n'));
  assert.deepEqual(
    dashes.map((f) => `${f.path}|${f.lines.map((l) => `${l.kind[0]}${l.text}`).join(',')}`),
    ['q.sql|S@@ -1,2 +1,2 @@,R-- old note,A++ new note,Sselect 1;', 'r.txt|S@@ -1 +1 @@,Rr,As'],
  );
});

test('32.3: main\'s changes are its turns\' net diffs: a file written then edited in one turn is one change, and a file changed in two turns shows each under its turn', () => {
  const file = (path: string, hunk: string, ...lines: string[]): string => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, hunk, ...lines].join('\n');
  const files = turnsChanges([
    { turn: 2, diff: file('hello.py', '@@ -3 +3 @@', '-    return 1', '+    return 2') },
    { turn: 1, diff: [file('hello.py', '@@ -0,0 +1,2 @@', '+def f():', '+    return 1'), file('notes.md', '@@ -0,0 +1 @@', '+hi')].join('\n') },
  ]);
  assert.deepEqual(
    files.map((f) => `${f.path}|${f.lines.map((l) => `${l.kind[0]}${l.text}`).join(',')}`),
    ['hello.py|STurn 1,S@@ -0,0 +1,2 @@,Adef f():,A    return 1,STurn 2,S@@ -3 +3 @@,R    return 1,A    return 2', 'notes.md|S@@ -0,0 +1 @@,Ahi'],
  );
  assert.deepEqual(turnsChanges([]), []);
});

function hex<T>(is: (text: string) => text is T & string, text: string): T & string {
  if (!is(text)) throw new Error(`not a hex id: ${text}`);
  return text;
}
const traceId = hex(TraceId.is, '0123456789abcdef0123456789abcdef');
const span = (name: string, id: string, parent: string | undefined, startMs: number, endMs: number, status: SpanStatus, attributes: readonly SignalAttribute[]): Signal => ({
  kind: 'Span',
  component: 'session',
  name,
  spanKind: 'Internal',
  context: { traceId, spanId: hex(SpanId.is, id), sampled: true },
  parent: parent === undefined ? { kind: 'None' } : { kind: 'Some', value: hex(SpanId.is, parent) },
  startMs,
  endMs,
  status,
  attributes,
});
const log = (component: SignalComponent, timeMs: number, level: LogLevel, message: string, attributes: readonly SignalAttribute[]): Signal => ({ kind: 'Log', component, timeMs, level, message, attributes, trace: { kind: 'None' } });
const metric = (name: string, unit: string, attributes: readonly SignalAttribute[], point: MetricPoint): Signal => ({ kind: 'Metric', component: 'provider', name, unit, timeMs: 5, attributes, point });

test('32.3 UI7: logs filter by level, component and correlation id; spans make a tree with their timing as text; metrics sum into rows', () => {
  const list: readonly Signal[] = [
    log('session', 10, 'info', 'turn started', [['gen_ai.agent.id', 'main'], ['fwa.turn', 1], ['x', true]]),
    log('provider', 11, 'debug', 'request', [['session.id', 's1']]),
    log('session', 12, 'error', 'tool failed', [['gen_ai.agent.id', 'main.1'], ['gen_ai.tool.call.id', 'c7']]),
    span('child', 'bbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaa', 120, 150, { kind: 'Error', message: 'boom' }, []),
    span('turn', 'aaaaaaaaaaaaaaaa', undefined, 100, 1600, { kind: 'Ok' }, [['gen_ai.agent.id', 'main']]),
    metric('gen_ai.client.token.usage', '{token}', [['kind', 'input']], { kind: 'Counter', value: 4 }),
    metric('gen_ai.client.token.usage', '{token}', [['kind', 'input']], { kind: 'Counter', value: 6 }),
    metric('latency', 's', [], { kind: 'Histogram', value: 1, bounds: [1] }),
    metric('latency', 's', [], { kind: 'Histogram', value: 2, bounds: [1] }),
  ];
  const none = { level: undefined, component: undefined, correlation: '' };
  assert.deepEqual(logRows(list, none).map((r) => r.message), ['turn started', 'request', 'tool failed']);
  assert.deepEqual(logRows(list, { ...none, level: 'info' }).map((r) => r.message), ['turn started', 'tool failed']);
  assert.deepEqual(logRows(list, { ...none, component: 'provider' }).map((r) => r.message), ['request']);
  assert.deepEqual(logRows(list, { ...none, correlation: 'c7' }).map((r) => r.message), ['tool failed']);
  const first = logRows(list, none)[0]!;
  assert.deepEqual(first.correlations, [{ name: 'agent', value: 'main' }, { name: 'turn', value: '1' }]);
  assert.deepEqual(first.attributes, ['x=true']);
  assert.deepEqual(signalTarget(first.correlations), { kind: 'Agent', agent: 'main' });
  assert.deepEqual(signalTarget(logRows(list, none)[1]!.correlations), { kind: 'Session' });

  const spans = spanRows(list);
  assert.deepEqual(spans.map((s) => `${'-'.repeat(s.depth)}${s.name} +${formatMs(s.offsetMs)} ${formatMs(s.durationMs)} ${s.status}`), ['turn +0 ms 1.5 s ok', '-child +20 ms 30 ms error: boom']);
  assert.equal(spans[0]!.traceMs, 1500);

  assert.deepEqual(metricRows(list).map((m) => `${m.name} [${m.attributes}] ${m.said}`), ['gen_ai.client.token.usage [kind=input] 10 tokens in all', 'latency [] 2 observations, mean 1.5 s, sum 3 s']);
});
