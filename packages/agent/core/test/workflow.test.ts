import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NodeId, fold, haltedWorkflowGrowth, makeWorkflow, workflowHalt, parseWorkflow, textPayload } from '../src/index.ts';
import type { Brief, Effect, MailBody, Workflow, WorkflowEvent, WorkflowMessage, WorkflowNode, WorkflowSpec, WorkflowState } from '../src/index.ts';
import { actorId, count, layer, millis, must, path, roleName, tokens, usd } from './support.ts';

const node = (text: string): NodeId => must(NodeId.parse(text));

function brief(overrides: Partial<Brief> = {}): Brief {
  return {
    role: { role: roleName('implementer'), withoutTools: [], extraInstructions: '' },
    objective: 'Do the step.',
    context: [{ kind: 'Note', text: 'A step of a workflow.' }],
    boundaries: { kind: 'ReadOnly' },
    output: { kind: 'String' },
    acceptance: [{ kind: 'ModelJudged', name: 'ok', criterion: 'It is done.' }],
    stepCap: count(5),
    budget: { tokens: tokens(1000), spend: usd(1000), wallMs: count(60_000) },
    ...overrides,
  };
}

function step(id: string, overrides: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id: node(id), brief: brief(), inputs: [], base: { kind: 'Start' }, retries: count(0), ...overrides };
}

/** plan -> (build-a, build-b in parallel) -> check */
function threeStage(overrides: Partial<WorkflowSpec> = {}): WorkflowSpec {
  return {
    plan: false,
    nodes: [
      step('plan'),
      step('build-a', { inputs: ['plan'], brief: brief({ boundaries: { kind: 'WriteScope', paths: [path('/workspace/a')] } }) }),
      step('build-b', { inputs: ['plan'], brief: brief({ boundaries: { kind: 'WriteScope', paths: [path('/workspace/b')] } }) }),
      step('check', { inputs: ['a', 'b'], base: { kind: 'Node', node: node('build-a') } }),
    ],
    edges: [
      { from: node('plan'), to: node('build-a'), input: 'plan' },
      { from: node('plan'), to: node('build-b'), input: 'plan' },
      { from: node('build-a'), to: node('check'), input: 'a' },
      { from: node('build-b'), to: node('check'), input: 'b' },
    ],
    inputs: [],
    results: [node('check')],
    onFailure: 'cancel_running',
    concurrency: count(2),
    budget: { tokens: tokens(10_000), spend: usd(10_000), wallMs: count(600_000) },
    ...overrides,
  };
}

test('MA7: a workflow that is not a valid graph cannot be constructed', () => {
  assert.ok(parseWorkflow(threeStage()).ok);
  const base = threeStage();
  const cases: readonly (readonly [string, WorkflowSpec])[] = [
    ['Cycle', { ...base, edges: [...base.edges, { from: node('check'), to: node('plan'), input: 'again' }], nodes: [step('plan', { inputs: ['again'] }), base.nodes[1]!, base.nodes[2]!, base.nodes[3]!] }],
    ['DanglingEdge', { ...base, edges: [...base.edges, { from: node('ghost'), to: node('check'), input: 'a' }] }],
    ['UnfedInput', { ...base, edges: base.edges.slice(0, 3) }],
    ['DuplicateNode', { ...base, nodes: [...base.nodes, step('plan')] }],
    ['InputFedTwice', { ...base, inputs: [{ node: node('check'), input: 'a', content: textPayload('x') }] }],
    ['UndeclaredInput', { ...base, inputs: [{ node: node('plan'), input: 'surprise', content: textPayload('x') }] }],
    ['UnknownNode', { ...base, results: [node('nowhere')] }],
    ['BudgetOverAllocated', { ...base, budget: { tokens: tokens(3999), spend: usd(10_000), wallMs: count(1) } }],
    ['NoConcurrency', { ...base, concurrency: count(0) }],
  ];
  for (const [kind, spec] of cases) {
    const parsed = parseWorkflow(spec);
    assert.equal(parsed.ok ? 'ok' : parsed.error.kind, kind);
  }
});

test('MA14: two nodes that can run at the same time may not have overlapping write scopes', () => {
  const overlapping = threeStage();
  const nodes = [...overlapping.nodes];
  nodes[2] = step('build-b', { inputs: ['plan'], brief: brief({ boundaries: { kind: 'WriteScope', paths: [path('/workspace/a/sub')] } }) });
  const [first, ...rest] = nodes;
  const parsed = parseWorkflow({ ...overlapping, nodes: [first!, ...rest] });
  assert.deepEqual(parsed.ok ? 'ok' : parsed.error, { kind: 'OverlappingWriteScopes', first: 'build-a', second: 'build-b', path: '/workspace/a/sub' });
  // The same scopes on nodes where one is upstream of the other are fine: they never run together.
  const sequential = threeStage();
  const seq = [...sequential.nodes];
  seq[3] = step('check', { inputs: ['a', 'b'], base: { kind: 'Node', node: node('build-a') }, brief: brief({ boundaries: { kind: 'WriteScope', paths: [path('/workspace/a')] } }) });
  const [head, ...tail] = seq;
  assert.ok(parseWorkflow({ ...sequential, nodes: [head!, ...tail] }).ok);
});

class Run {
  readonly actor;
  state: WorkflowState;
  readonly log: WorkflowEvent[] = [];
  readonly effects: Effect[] = [];
  private now = 1000;

  constructor(spec: WorkflowSpec) {
    const workflow = parseWorkflow(spec);
    if (!workflow.ok) throw new Error(`invalid workflow: ${workflow.error.kind}`);
    this.actor = makeWorkflow({ self: actorId('main.w1'), spawner: actorId('main'), workflow: workflow.value, start: layer('S0'), depth: 1, deadlines: { workspaceOp: count(1000), delivery: count(1000) } });
    this.state = this.actor.initial;
  }

  send(message: WorkflowMessage): Effect[] {
    const decision = this.actor.step(this.state, message);
    for (const event of decision.events) {
      this.state = this.actor.apply(this.state, event);
      this.log.push(event);
    }
    this.effects.push(...decision.effects);
    return [...decision.effects];
  }

  at() {
    return millis((this.now += 10));
  }

  start(): Effect[] {
    return this.send({ kind: 'Resumed', at: this.at(), unanswered: [] });
  }

  /** Answers every outstanding fork, as the workspace would. Returns the agents started. */
  forkAll(effects: readonly Effect[]): string[] {
    const started: string[] = [];
    for (const effect of effects) {
      if (effect.body.kind !== 'WorkspaceOp' || effect.body.op.kind !== 'Fs' || effect.body.op.request.kind !== 'Fork') continue;
      const out = this.send({ kind: 'LayerForked', at: this.at(), effect: effect.id, reply: { kind: 'Forked', opened: layer(`L-${effect.body.op.request.label}`) } });
      for (const next of out) if (next.body.kind === 'SpawnAgent') started.push(next.body.child);
    }
    return started;
  }

  report(agent: string, outcome: 'ok' | 'fail'): Effect[] {
    return this.send({
      kind: 'NodeReported',
      at: this.at(),
      from: actorId(agent),
      result: {
        child: actorId(agent),
        outcome: outcome === 'ok' ? { kind: 'Succeeded', output: textPayload(`output of ${agent}`), provenance: { kind: 'Unverified' } } : { kind: 'Failed', reason: 'it broke' },
        layer: layer(`L-${agent}`),
        base: layer('S0'),
        tokens: 100,
        spend: 10,
      },
    });
  }

  states(): string {
    return this.state.nodes.map((n) => `${n.id}:${n.state.kind}`).join(' ');
  }
}

test('20.3: nodes start when their upstream nodes succeed, in id order, up to the concurrency limit', () => {
  const run = new Run(threeStage());
  const first = run.start();
  assert.equal(run.states(), 'plan:Preparing build-a:Blocked build-b:Blocked check:Blocked');
  assert.deepEqual(run.forkAll(first), ['main.w1.plan']);

  const afterPlan = run.report('main.w1.plan', 'ok');
  assert.equal(run.states(), 'plan:Succeeded build-a:Preparing build-b:Preparing check:Blocked', 'the middle stage runs in parallel');
  const builders = run.forkAll(afterPlan);
  assert.deepEqual(builders, ['main.w1.build-a', 'main.w1.build-b']);
  // Each node was given the upstream output on its declared input, and nothing else (MA8).
  const spawned = run.effects.filter((e) => e.body.kind === 'SpawnAgent');
  const forA = spawned[1];
  assert.ok(forA?.body.kind === 'SpawnAgent' && forA.body.what.kind === 'Agent');
  assert.deepEqual(forA.body.what.inputs, [{ name: 'plan', from: 'plan', content: textPayload('output of main.w1.plan') }]);

  run.report('main.w1.build-b', 'ok');
  assert.equal(run.states(), 'plan:Succeeded build-a:Running build-b:Succeeded check:Blocked', 'check waits for both');
  const afterA = run.report('main.w1.build-a', 'ok');
  // D27: check forks from exactly one base, build-a's sealed layer; build-b's output arrives as a payload.
  const fork = afterA.find((e) => e.body.kind === 'WorkspaceOp');
  assert.ok(fork?.body.kind === 'WorkspaceOp' && fork.body.op.kind === 'Fs' && fork.body.op.request.kind === 'Fork');
  assert.equal(fork.body.op.request.base, 'L-main.w1.build-a');
  run.forkAll(afterA);

  const end = run.report('main.w1.check', 'ok');
  assert.equal(run.state.status, 'Finished');
  const mail = end.find((e) => e.body.kind === 'SendMail');
  assert.ok(mail?.body.kind === 'SendMail' && mail.body.to === 'main' && mail.body.body.kind === 'WorkflowResult');
  const result = mail.body.body.result;
  assert.equal(result.succeeded, true);
  assert.deepEqual(result.results.map((r) => r.node), ['check'], 'only the declared results are returned');
  assert.equal(result.tokens, 400);
  // The links: every node belongs to the workflow, and every edge that delivered data is recorded (21.2).
  const links = run.effects.flatMap((e) => (e.body.kind === 'RecordLink' && e.body.record.kind === 'Link' ? [`${e.body.record.link}:${e.body.record.source}>${e.body.record.target}`] : []));
  assert.ok(links.includes('node_of:main.w1.plan>main.w1'));
  assert.ok(links.includes('data:main.w1.plan>main.w1.build-a'));
  assert.ok(links.includes('data:main.w1.build-b>main.w1.check'));
  assert.ok(links.includes('workspace_base:main.w1.check>main.w1.build-a'));
});

test('a concurrency limit of one runs the parallel stage one node at a time', () => {
  const run = new Run(threeStage({ concurrency: count(1) }));
  run.forkAll(run.start());
  const afterPlan = run.report('main.w1.plan', 'ok');
  assert.equal(run.states(), 'plan:Succeeded build-a:Preparing build-b:Ready check:Blocked');
  run.forkAll(afterPlan);
  run.report('main.w1.build-a', 'ok');
  assert.equal(run.states(), 'plan:Succeeded build-a:Succeeded build-b:Preparing check:Blocked');
});

test('MA10: a node failure fails the workflow; running nodes are cancelled or finish, as declared', () => {
  const cancelling = new Run(threeStage({ onFailure: 'cancel_running' }));
  cancelling.forkAll(cancelling.start());
  cancelling.forkAll(cancelling.report('main.w1.plan', 'ok'));
  const out = cancelling.report('main.w1.build-a', 'fail');
  assert.equal(cancelling.states(), 'plan:Succeeded build-a:Failed build-b:Cancelled check:Skipped');
  assert.ok(out.some((e) => e.body.kind === 'SendMail' && e.body.to === 'main.w1.build-b' && e.body.body.kind === 'Cancel'));
  assert.equal(cancelling.state.status, 'Finished');
  const mail = out.find((e) => e.body.kind === 'SendMail' && e.body.body.kind === 'WorkflowResult');
  assert.ok(mail?.body.kind === 'SendMail' && mail.body.body.kind === 'WorkflowResult' && !mail.body.body.result.succeeded);
  // 9.1: the cancelled run's report is not taken, so its whole share counts as used, beside what the others reported.
  assert.deepEqual([mail.body.body.result.tokens, mail.body.body.result.spend], [100 + 100 + 1000, 10 + 10 + 1000]);

  const finishing = new Run(threeStage({ onFailure: 'finish_running' }));
  finishing.forkAll(finishing.start());
  finishing.forkAll(finishing.report('main.w1.plan', 'ok'));
  finishing.report('main.w1.build-a', 'fail');
  assert.equal(finishing.states(), 'plan:Succeeded build-a:Failed build-b:Running check:Skipped');
  assert.equal(finishing.state.status, 'Running', 'the workflow waits for the node that is finishing');
  finishing.report('main.w1.build-b', 'ok');
  assert.equal(finishing.state.status, 'Finished');
});

test('MA10: under finish_running a node that fails after the workflow has failed is not retried', () => {
  const spec = threeStage({ onFailure: 'finish_running' });
  const nodes = spec.nodes.map((each) => (each.id === 'build-b' ? { ...each, retries: count(1) } : each));
  const [first, ...rest] = nodes;
  const run = new Run({ ...spec, nodes: [first!, ...rest] });
  run.forkAll(run.start());
  run.forkAll(run.report('main.w1.plan', 'ok'));
  run.report('main.w1.build-a', 'fail');
  const out = run.report('main.w1.build-b', 'fail');
  assert.ok(!out.some((e) => e.body.kind === 'WorkspaceOp'), 'no new fork after the workflow failed');
  assert.equal(run.states(), 'plan:Succeeded build-a:Failed build-b:Failed check:Skipped');
  assert.equal(run.state.status, 'Finished');

  // A node whose layer is still being forked has not started, so it does not start.
  const preparing = new Run(threeStage({ onFailure: 'finish_running' }));
  preparing.forkAll(preparing.start());
  const forks = preparing.report('main.w1.plan', 'ok');
  const isForkOf = (effect: Effect, label: string): boolean => effect.body.kind === 'WorkspaceOp' && effect.body.op.kind === 'Fs' && effect.body.op.request.kind === 'Fork' && effect.body.op.request.label === label;
  preparing.forkAll(forks.filter((effect) => isForkOf(effect, 'main.w1.build-a')));
  preparing.report('main.w1.build-a', 'fail');
  assert.equal(preparing.states(), 'plan:Succeeded build-a:Failed build-b:Cancelled check:Skipped');
  assert.deepEqual(preparing.forkAll(forks.filter((effect) => isForkOf(effect, 'main.w1.build-b'))), [], 'the late fork reply starts nothing');
  assert.equal(preparing.state.status, 'Finished');
});

test('MA15: a retry repeats the identical node; after that it has failed', () => {
  const spec = threeStage();
  const [plan, ...rest] = spec.nodes;
  const run = new Run({ ...spec, nodes: [{ ...plan!, retries: count(1) }, ...rest] });
  run.forkAll(run.start());
  const again = run.report('main.w1.plan', 'fail');
  assert.equal(run.state.nodes[0]?.state.kind, 'Preparing', 'the node is run again');
  assert.deepEqual(run.forkAll(again), ['main.w1.plan-r1']);
  run.report('main.w1.plan-r1', 'fail');
  assert.equal(run.states(), 'plan:Failed build-a:Skipped build-b:Skipped check:Skipped');
});

test('the workflow actor is deterministic and its state is the fold of its log', () => {
  const run = new Run(threeStage());
  run.forkAll(run.start());
  run.forkAll(run.report('main.w1.plan', 'ok'));
  run.report('main.w1.build-b', 'ok');
  assert.deepEqual(fold(run.actor.apply, run.actor.initial, run.log), run.state);
  // Recovery: an unanswered fork is asked for again under the same key.
  const other = new Run(threeStage());
  const forks = other.start();
  const revived = other.send({ kind: 'Resumed', at: other.at(), unanswered: forks.filter((e) => e.mode === 'Awaited').map((e) => e.id) });
  assert.deepEqual(revived.map((e) => e.id), forks.filter((e) => e.mode === 'Awaited').map((e) => e.id));
});

function parsedWorkflow(spec: WorkflowSpec): Workflow {
  const parsed = parseWorkflow(spec);
  if (!parsed.ok) throw new Error(`invalid workflow: ${parsed.error.kind}`);
  return parsed.value;
}

test('MA10, K6: a halted workflow cancels its running nodes and tells its spawner what became of every node that had not ended', () => {
  const reason = { kind: 'CoreFault', detail: 'the core threw' } as const;
  for (const plan of [false, true]) {
    const spec = parsedWorkflow(threeStage({ plan }));
    const parameters = { self: actorId('main.w1'), spawner: actorId('main'), workflow: spec, start: layer('S0'), depth: 1, deadlines: { workspaceOp: count(1000), delivery: count(1000) } };
    const run = new Run(threeStage({ plan }));
    run.forkAll(run.start());
    run.report('main.w1.plan', 'ok');
    assert.deepEqual(run.forkAll(run.effects.filter((effect) => effect.body.kind === 'WorkspaceOp')).sort(), ['main.w1.build-a', 'main.w1.build-b']);
    const halt = workflowHalt(parameters, run.state, 40, millis(5), reason, []);
    assert.deepEqual(halt.events.map((event) => `${event.kind}:${event.seq}`), ['workflow_halted:40']);
    assert.ok(halt.effects.every((effect) => effect.mode === 'Detached' && effect.id.startsWith('main.w1#40:')), 'every report is a detached effect of the halt');
    const sent = (kind: string): MailBody[] => halt.effects.flatMap((effect) => (effect.body.kind === 'SendMail' && effect.body.body.kind === kind ? [effect.body.body] : []));
    const to = (kind: string): string[] => halt.effects.flatMap((effect) => (effect.body.kind === 'SendMail' && effect.body.body.kind === kind ? [effect.body.to] : []));
    assert.deepEqual(halt.effects[0]?.body, { kind: 'RecordLink', record: { kind: 'State', id: 'main.w1', state: 'CoreFault', at: 5 } }, 'the directory records the end');
    assert.deepEqual(to('Cancel').sort(), ['main.w1.build-a', 'main.w1.build-b'], `plan ${plan}`);
    const reports = { mail: [...sent('PlanTask'), ...sent('WorkflowResult')] };
    assert.ok([...to('PlanTask'), ...to('WorkflowResult')].every((recipient) => recipient === 'main'), 'reports go to the spawner');
    const why = 'the workflow was halted: the core threw';
    if (plan) {
      // Each task that had not ended is reported to the planner; a running one counts its whole share.
      assert.deepEqual(
        reports.mail.map((body) => (body.kind === 'PlanTask' ? `${body.report.task}:${body.report.end}:${body.report.detail}:${body.report.tokens}` : body.kind)),
        [`build-a:Failed:${why}:1000`, `build-b:Failed:${why}:1000`, `check:Failed:${why}:0`],
      );
    } else {
      assert.equal(reports.mail.length, 1);
      const body = reports.mail[0]!;
      assert.ok(body.kind === 'WorkflowResult');
      assert.equal(body.result.succeeded, false);
      assert.deepEqual(body.result.nodes.map((entry) => `${entry.node}:${entry.state}:${entry.detail}`), ['plan:Succeeded:', `build-a:Failed:${why}`, `build-b:Failed:${why}`, `check:Failed:${why}`]);
      assert.equal(body.result.tokens, run.state.tokens + 2000);
    }
  }
});

test('MA10, 20.8: a workflow halted after it sent its result sends nothing more; tasks added to a halted plan are reported failed', () => {
  const spec = parsedWorkflow(threeStage());
  const parameters = { self: actorId('main.w1'), spawner: actorId('main'), workflow: spec, start: layer('S0'), depth: 1, deadlines: { workspaceOp: count(1000), delivery: count(1000) } };
  const finished: WorkflowState = { ...makeWorkflow(parameters).initial, status: 'Finished' };
  assert.deepEqual(
    workflowHalt(parameters, finished, 3, millis(5), { kind: 'RecoveryFailed', detail: 'again' }, []).effects.map((effect) => effect.body.kind),
    ['RecordLink'],
  );

  const planSpec = threeStage({ plan: true });
  const plan = parsedWorkflow(planSpec);
  const planParameters = { ...parameters, workflow: plan };
  const grown = parsedWorkflow({ ...planSpec, nodes: [...planSpec.nodes, step('later', { inputs: [] })] as WorkflowSpec['nodes'] });
  const reports = haltedWorkflowGrowth(planParameters, makeWorkflow(planParameters).initial, grown);
  assert.deepEqual(
    reports.map((body) => (body.kind === 'PlanTask' ? `${body.report.task}:${body.report.end}` : body.kind)),
    ['later:Failed'],
  );
});

test('MA10: a halted workflow decides nothing more, and growing it does not start it again', () => {
  const planSpec = threeStage({ plan: true });
  const plan = parsedWorkflow(planSpec);
  const parameters = { self: actorId('main.w1'), spawner: actorId('main'), workflow: plan, start: layer('S0'), depth: 1, deadlines: { workspaceOp: count(1000), delivery: count(1000) } };
  const actor = makeWorkflow(parameters);
  const halt = workflowHalt(parameters, actor.initial, 0, millis(5), { kind: 'CoreFault', detail: 'the core threw' }, []);
  const halted = fold(actor.apply, actor.initial, halt.events);
  assert.equal(halted.status, 'Halted');
  const grown = parsedWorkflow({ ...planSpec, nodes: [...planSpec.nodes, step('later', { inputs: [] })] as WorkflowSpec['nodes'] });
  for (const message of [
    { kind: 'Resumed', at: millis(6), unanswered: [] },
    { kind: 'Grown', at: millis(6), workflow: grown },
  ] as const satisfies readonly WorkflowMessage[]) {
    assert.deepEqual(actor.step(halted, message), { events: [], effects: [] }, message.kind);
  }
  const regrown = actor.apply(halted, { kind: 'workflow_grown', seq: halted.seq, at: millis(7), workflow: grown });
  assert.equal(regrown.status, 'Halted', 'an older log that grew it after the halt does not revive it');
});

test('MA10, K7: a run the halted workflow\'s state does not record is cancelled, and its share counts as used', () => {
  const reason = { kind: 'RecoveryFailed', detail: 'the log could not be read' } as const;
  for (const plan of [false, true]) {
    const spec = parsedWorkflow(threeStage({ plan }));
    const parameters = { self: actorId('main.w1'), spawner: actorId('main'), workflow: spec, start: layer('S0'), depth: 1, deadlines: { workspaceOp: count(1000), delivery: count(1000) } };
    const run = new Run(threeStage({ plan }));
    run.forkAll(run.start());
    run.report('main.w1.plan', 'ok');
    // The state was rebuilt from before build-a started; its agent exists all the same.
    const unrecorded = [{ id: actorId('main.w1.check'), tokens: 700, spend: 3 }];
    const halt = workflowHalt(parameters, run.state, 40, millis(5), reason, unrecorded);
    const cancelled = halt.effects.flatMap((effect) => (effect.body.kind === 'SendMail' && effect.body.body.kind === 'Cancel' ? [effect.body.to] : []));
    assert.ok(cancelled.includes(actorId('main.w1.check')), `plan ${plan}: the unrecorded run is cancelled`);
    const reports = halt.effects.flatMap((effect) => (effect.body.kind === 'SendMail' ? [effect.body.body] : []));
    if (plan) {
      const check = reports.find((body) => body.kind === 'PlanTask' && body.report.task === 'check');
      assert.ok(check?.kind === 'PlanTask');
      assert.equal(check.report.tokens, 700, 'its share is reported as used');
    } else {
      const result = reports.find((body) => body.kind === 'WorkflowResult');
      assert.ok(result?.kind === 'WorkflowResult');
      // No node runs in the rebuilt state: what is used is what was reported, and the unrecorded run's share.
      assert.equal(result.result.tokens, run.state.tokens + 700);
    }
  }
});
