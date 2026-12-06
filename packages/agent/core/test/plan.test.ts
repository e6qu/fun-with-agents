// Plans (20.8, D61): the rules a plan written again must keep, which delegated
// tasks are handed on when, and the plan's workflow, which grows, reports each
// task as it ends, and lets a failure stop only what waits for it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NodeId, checkPlan, fold, growWorkflow, makeWorkflow, none, planWorkflow, releasable, renderPlan, some, textPayload } from '../src/index.ts';
import type { Brief, Effect, Result, Plan, PlanRecord, PlanTask, ReleasedTask, Workflow, WorkflowMessage, WorkflowState } from '../src/index.ts';
import { actorId, count, layer, millis, must, path, roleName, tokens, usd } from './support.ts';

const id = (text: string): NodeId => must(NodeId.parse(text));

function built(result: Result<Workflow, string>): Workflow {
  if (result.ok) return result.value;
  throw new Error(`the plan's workflow was not built: ${result.error}`);
}

function brief(overrides: Partial<Brief> = {}): Brief {
  return {
    role: { role: roleName('implementer'), withoutTools: [], extraInstructions: '' },
    objective: 'Do the task.',
    context: [{ kind: 'Note', text: 'A task of a plan.' }],
    boundaries: { kind: 'ReadOnly' },
    output: { kind: 'String' },
    acceptance: [{ kind: 'ModelJudged', name: 'ok', criterion: 'It is done.' }],
    stepCap: count(5),
    budget: { tokens: tokens(1000), spend: usd(1000), wallMs: count(60_000) },
    ...overrides,
  };
}

function own(name: string, status: 'Pending' | 'InProgress' | 'Done', after: readonly string[] = []): PlanTask {
  return { id: id(name), text: `Do ${name}.`, after: after.map(id), work: { kind: 'Own', status } };
}

function delegated(name: string, after: readonly string[] = [], overrides: Partial<Brief> = {}, base?: string): PlanTask {
  return { id: id(name), text: `Hand on ${name}.`, after: after.map(id), work: { kind: 'Delegated', brief: brief(overrides), base: base === undefined ? { kind: 'Planner' } : { kind: 'Task', task: id(base) }, retries: count(0), cancelled: false } };
}

function plan(tasks: readonly PlanTask[], budget = 10_000): Plan {
  const [first, ...rest] = tasks;
  if (first === undefined) throw new Error('a plan has a task');
  return { tasks: [first, ...rest], concurrency: count(2), budget: { tokens: tokens(budget), spend: usd(budget), wallMs: count(600_000) } };
}

function record(written: Plan, released: readonly string[] = [], reports: PlanRecord['reports'] = []): PlanRecord {
  return { plan: written, workflow: released.length === 0 ? none : some(actorId('main.w1')), released: released.map((task): ReleasedTask => ({ task: id(task), base: { kind: 'Start' } })), reports };
}

function refusal(previous: PlanRecord | undefined, next: Plan): string {
  const checked = checkPlan(previous === undefined ? none : some(previous), next);
  return checked.ok ? 'ok' : checked.error;
}

test('20.8: a plan that is not a graph of known tasks, or that delegated tasks cannot keep to, is refused with the reason', () => {
  assert.equal(refusal(undefined, plan([own('design', 'Pending'), delegated('build', ['design'])])), 'ok');
  assert.match(refusal(undefined, plan([own('a', 'Pending', ['b']), own('b', 'Pending', ['a'])])), /cycle through a, b/);
  assert.match(refusal(undefined, plan([own('a', 'Pending', ['ghost'])])), /waits for "ghost", which is not in the plan/);
  assert.match(refusal(undefined, plan([own('a', 'Pending'), own('a', 'Done')])), /listed twice/);
  assert.match(refusal(undefined, plan([own('a', 'Pending'), delegated('b', [], {}, 'a')])), /must be a delegated task it waits for/);
  assert.match(refusal(undefined, plan([delegated('a'), delegated('b')], 1999)), /2000 tokens in all, more than the plan's 1999/);
  // An own task is started or done only once what it waits for is.
  assert.match(refusal(undefined, plan([own('design', 'Pending'), own('build', 'Done', ['design'])])), /"build" cannot be done before "design"/);
  assert.match(refusal(undefined, plan([delegated('read'), own('write', 'InProgress', ['read'])])), /"write" cannot be started before "read"/);
  assert.equal(refusal(record(plan([delegated('read')]), ['read'], [{ task: id('read'), end: 'Succeeded', detail: '', output: some(textPayload('x')), provenance: { kind: 'Unverified' }, layer: none, tokens: 1, spend: 1 }]), plan([delegated('read'), own('write', 'Done', ['read'])])), 'ok');
});

test('MA14 in a plan: two delegated tasks may share a write scope only when one waits for the other, through any task', () => {
  const writes = (where: string): Partial<Brief> => ({ boundaries: { kind: 'WriteScope', paths: [path(where)] } });
  assert.match(refusal(undefined, plan([delegated('a', [], writes('/workspace/src')), delegated('b', [], writes('/workspace/src/lib'))])), /"a" and "b" can run at the same time and both may write \/workspace\/src\/lib/);
  // Ordered through an own task: b waits for review, which waits for a.
  assert.equal(refusal(undefined, plan([delegated('a', [], writes('/workspace/src')), own('review', 'Pending', ['a']), delegated('b', ['review'], writes('/workspace/src'))])), 'ok');
});

test('20.8: what was handed on or done stays as it was; the rest of the plan can change, and the budget can only grow', () => {
  const first = plan([own('design', 'Done'), delegated('build', ['design']), own('check', 'Pending', ['build'])]);
  const handed = record(first, ['build']);
  assert.equal(refusal(handed, plan([own('design', 'Done'), delegated('build', ['design']), own('check', 'Pending', ['build']), delegated('docs', ['design'])], 20_000)), 'ok', 'a task is added and the budget grows');
  assert.match(refusal(handed, plan([own('design', 'Done'), own('check', 'Pending')])), /"build" has been handed on and cannot be removed/);
  assert.match(refusal(handed, plan([own('design', 'Done'), delegated('build', ['design'], { objective: 'Something else.' })])), /"build" has been handed on and cannot change/);
  assert.match(refusal(handed, plan([own('design', 'Pending'), delegated('build', ['design'])])), /"design" is done and stays done/);
  assert.match(refusal(handed, plan([own('design', 'Done'), delegated('build', ['design'])], 5000)), /budget can grow but not shrink/);
  assert.equal(refusal(handed, plan([own('design', 'Done'), delegated('build', ['design'])])), 'ok', 'a task not yet started is removed');
});

test('20.8: a delegated task is handed on once every own task it waits for is done, with the delegated ones it waits for', () => {
  const tasks = [own('design', 'Pending'), delegated('build', ['design']), delegated('test', ['build']), delegated('lint'), own('ship', 'Pending', ['test'])];
  assert.deepEqual(releasable(record(plan(tasks))), ['lint']);
  const designed = plan([own('design', 'Done'), ...tasks.slice(1)]);
  assert.deepEqual(releasable(record(designed, ['lint'])), ['build', 'test'], 'build, then test, which waits only for build');
  // Each delegated task it waits for feeds an input named after it; an own one feeds nothing.
  const spec = built(planWorkflow(designed, [{ task: id('lint'), base: { kind: 'Start' } }, { task: id('build'), base: { kind: 'Start' } }, { task: id('test'), base: { kind: 'Node', node: id('build') } }]));
  assert.equal(spec.plan, true);
  assert.deepEqual(spec.nodes.map((node) => `${node.id}<${node.inputs.join(',')}`), ['lint<', 'build<', 'test<build']);
  assert.deepEqual(spec.edges, [{ from: 'build', to: 'test', input: 'build' }]);
  assert.match(renderPlan(record(designed, ['lint'])), /^Plan \(1 of 5 done\):\n- design \[yours, done\]: Do design\.\n- build \[implementer, waiting\] after design/);
});

// --- the plan's workflow ------------------------------------------------------------------------------

class PlanRun {
  readonly actor;
  state: WorkflowState;
  readonly log: Parameters<ReturnType<typeof makeWorkflow>['apply']>[1][] = [];
  private now = 1000;

  constructor(workflow: Workflow) {
    this.actor = makeWorkflow({ self: actorId('main.w1'), spawner: actorId('main'), workflow, start: layer('S0'), depth: 1, deadlines: { workspaceOp: count(1000), delivery: count(1000) } });
    this.state = this.actor.initial;
  }

  send(message: WorkflowMessage): Effect[] {
    const decision = this.actor.step(this.state, message);
    for (const event of decision.events) {
      this.state = this.actor.apply(this.state, event);
      this.log.push(event);
    }
    return [...decision.effects];
  }

  at() {
    return millis((this.now += 10));
  }

  forkAll(effects: readonly Effect[]): readonly Effect[] {
    const out: Effect[] = [];
    for (const effect of effects) {
      if (effect.body.kind !== 'WorkspaceOp' || effect.body.op.kind !== 'Fs' || effect.body.op.request.kind !== 'Fork') continue;
      out.push(...this.send({ kind: 'LayerForked', at: this.at(), effect: effect.id, reply: { kind: 'Forked', opened: layer(`L-${effect.body.op.request.label}`) } }));
    }
    return out;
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
    return this.state.nodes.map((node) => `${node.id}:${node.state.kind}`).join(' ');
  }
}

function reports(effects: readonly Effect[]): string[] {
  return effects.flatMap((effect) => (effect.body.kind === 'SendMail' && effect.body.body.kind === 'PlanTask' ? [`${effect.body.to}<${effect.body.body.report.task}:${effect.body.body.report.end}`] : []));
}

test('20.8: a plan\'s workflow reports each task as it ends, and a failure skips only what waits for it', () => {
  const written = plan([delegated('a'), delegated('b'), delegated('c', ['a'])]);
  const run = new PlanRun(built(planWorkflow(written, ['a', 'b', 'c'].map((task) => ({ task: id(task), base: { kind: 'Start' } })))));
  run.forkAll(run.send({ kind: 'Resumed', at: run.at(), unanswered: [] }));
  assert.equal(run.states(), 'a:Running b:Running c:Blocked');
  const failed = run.report('main.w1.a', 'fail');
  assert.deepEqual(reports(failed), ['main<a:Failed', 'main<c:Skipped'], 'the planner hears of each, as it ends');
  assert.equal(run.states(), 'a:Failed b:Running c:Skipped', 'b runs on: the failure is a\'s alone');
  const done = run.report('main.w1.b', 'ok');
  assert.deepEqual(reports(done), ['main<b:Succeeded']);
  const mail = done.find((effect) => effect.body.kind === 'SendMail');
  assert.ok(mail?.body.kind === 'SendMail' && mail.body.body.kind === 'PlanTask');
  assert.deepEqual([mail.body.body.report.output, mail.body.body.report.layer, mail.body.body.report.tokens], [some(textPayload('output of main.w1.b')), some(layer('L-main.w1.b')), 100]);
  assert.equal(run.state.status, 'Finished');
  assert.equal(done.some((effect) => effect.body.kind === 'SendMail' && effect.body.body.kind === 'WorkflowResult'), false, 'no one result at the end: each task was reported');
});

test('20.8: a plan\'s workflow grows: a finished one runs again, a new task waits for the ones it builds on, and one that waits for a failure is skipped', () => {
  const first = plan([delegated('a'), delegated('b')]);
  const start = built(planWorkflow(first, [{ task: id('a'), base: { kind: 'Start' } }]));
  const run = new PlanRun(start);
  run.forkAll(run.send({ kind: 'Resumed', at: run.at(), unanswered: [] }));
  run.report('main.w1.a', 'ok');
  assert.equal(run.state.status, 'Finished');

  // b, then c after a and d after b, handed on later from the planner's layer as it was sealed then.
  const later = plan([delegated('a'), delegated('b'), delegated('c', ['a'], {}, 'a'), delegated('d', ['b'])]);
  const grown = built(planWorkflow(later, [{ task: id('a'), base: { kind: 'Start' } }, { task: id('b'), base: { kind: 'Layer', layer: layer('P1') } }, { task: id('c'), base: { kind: 'Node', node: id('a') } }, { task: id('d'), base: { kind: 'Layer', layer: layer('P1') } }]));
  assert.ok(growWorkflow(start, grown).ok);
  const forks = run.send({ kind: 'Grown', at: run.at(), workflow: grown });
  assert.equal(run.state.status, 'Running');
  assert.equal(run.states(), 'a:Succeeded b:Preparing c:Preparing d:Blocked', 'c waits on a, which succeeded already');
  const bases = forks.flatMap((effect) => (effect.body.kind === 'WorkspaceOp' && effect.body.op.kind === 'Fs' && effect.body.op.request.kind === 'Fork' ? [`${effect.body.op.request.label}@${effect.body.op.request.base}`] : []));
  assert.deepEqual(bases, ['main.w1.b@P1', 'main.w1.c@L-main.w1.a']);
  run.forkAll(forks);
  // c is given a's output, as the input named after it.
  const failed = run.report('main.w1.b', 'fail');
  assert.deepEqual(reports(failed), ['main<b:Failed', 'main<d:Skipped']);

  // A task added after b failed, waiting on it, is skipped as it is added.
  const after = plan([...later.tasks, delegated('e', ['b'])]);
  const again = built(planWorkflow(after, [...['a', 'b', 'c', 'd'].map((task): ReleasedTask => ({ task: id(task), base: grown.nodes.find((node) => node.id === task)?.base ?? { kind: 'Start' } })), { task: id('e'), base: { kind: 'Layer', layer: layer('P2') } }]));
  assert.deepEqual(reports(run.send({ kind: 'Grown', at: run.at(), workflow: again })), ['main<e:Skipped']);

  // Growth that changes what was handed on is not taken.
  const changed = built(planWorkflow(plan([delegated('a', [], { objective: 'Other.' })]), [{ task: id('a'), base: { kind: 'Start' } }]));
  const refused = growWorkflow(start, changed);
  assert.match(refused.ok ? '' : refused.error, /"a" has been handed on and cannot change/);
  const before = run.state;
  assert.deepEqual(run.send({ kind: 'Grown', at: run.at(), workflow: changed }), []);
  assert.equal(run.state, before);
  // The state is the fold of the log.
  assert.deepEqual(fold(run.actor.apply, run.actor.initial, run.log), run.state);
});

function cancelled(task: PlanTask): PlanTask {
  if (task.work.kind !== 'Delegated') throw new Error('only a delegated task is cancelled');
  return { ...task, work: { ...task.work, cancelled: true } };
}

const ended = (task: string, end: 'Succeeded' | 'Cancelled'): PlanRecord['reports'][number] => ({ task: id(task), end, detail: '', output: none, provenance: { kind: 'Unverified' }, layer: none, tokens: 1, spend: 1 });

test('20.8: a task handed on can be cancelled while it runs, and stays cancelled; what is still to come cannot wait for it', () => {
  const first = plan([delegated('slow'), delegated('done'), own('use', 'Pending', ['slow'])], 20_000);
  const handed = record(first, ['slow', 'done'], [ended('done', 'Succeeded')]);
  // Cancelled, with what waited for it now waiting for its replacement.
  const replaced = plan([cancelled(delegated('slow')), delegated('done'), delegated('quick'), own('use', 'Pending', ['quick'])], 20_000);
  assert.equal(refusal(handed, replaced), 'ok');
  assert.match(refusal(handed, plan([cancelled(delegated('slow')), delegated('done'), own('use', 'Pending', ['slow'])], 20_000)), /"use" waits for "slow", which is cancelled, so it would never run/);
  assert.match(refusal(handed, plan([delegated('slow'), cancelled(delegated('done')), own('use', 'Pending', ['slow'])], 20_000)), /"done" has already ended \(succeeded\) and cannot be cancelled/);
  assert.match(refusal(handed, plan([delegated('slow'), delegated('done'), cancelled(delegated('later')), own('use', 'Pending', ['slow'])], 20_000)), /"later" has not been handed on: take it out of the plan instead/);
  // Once cancelled, it stays so, and its report does not undo it.
  const after = record(replaced, ['slow', 'done'], [ended('done', 'Succeeded'), ended('slow', 'Cancelled')]);
  assert.match(refusal(after, plan([delegated('slow'), delegated('done'), delegated('quick'), own('use', 'Pending', ['quick'])], 20_000)), /"slow" was cancelled and stays cancelled/);
  assert.equal(refusal(after, replaced), 'ok', 'a task cancelled and reported may stay in the plan as it is');
  // It reads as cancelled before its report comes, and is not handed on again.
  const stopping = record(replaced, ['slow', 'done'], [ended('done', 'Succeeded')]);
  assert.match(renderPlan(stopping), /- slow \[implementer, cancelled\]/);
  assert.deepEqual(releasable(stopping), ['quick']);
});

test('20.8: a plan\'s workflow cancels one task: the run is stopped, its whole share is counted as used, and what waits for it is skipped', () => {
  const written = plan([delegated('a'), delegated('b'), delegated('c', ['a'])]);
  const workflow = built(planWorkflow(written, ['a', 'b', 'c'].map((task) => ({ task: id(task), base: { kind: 'Start' } }))));
  const run = new PlanRun(workflow);
  run.forkAll(run.send({ kind: 'Resumed', at: run.at(), unanswered: [] }));
  assert.equal(run.states(), 'a:Running b:Running c:Blocked');
  const effects = run.send({ kind: 'CancelNodes', at: run.at(), nodes: [id('a')] });
  assert.deepEqual(reports(effects), ['main<a:Cancelled', 'main<c:Skipped']);
  assert.ok(effects.some((effect) => effect.body.kind === 'SendMail' && effect.body.to === 'main.w1.a' && effect.body.body.kind === 'Cancel'), 'the run is told to stop');
  const report = effects.find((effect) => effect.body.kind === 'SendMail' && effect.body.body.kind === 'PlanTask' && effect.body.body.report.task === 'a');
  assert.ok(report?.body.kind === 'SendMail' && report.body.body.kind === 'PlanTask');
  assert.deepEqual([report.body.body.report.tokens, report.body.body.report.spend, report.body.body.report.detail], [1000, 1000, 'you cancelled it']);
  // Its late report changes nothing; b runs on.
  assert.deepEqual(reports(run.report('main.w1.a', 'ok')), []);
  assert.equal(run.states(), 'a:Cancelled b:Running c:Skipped');
  // A workflow that is not a plan's is not cancelled task by task.
  const whole = new PlanRun({ ...workflow, plan: false });
  whole.forkAll(whole.send({ kind: 'Resumed', at: whole.at(), unanswered: [] }));
  assert.deepEqual(whole.send({ kind: 'CancelNodes', at: whole.at(), nodes: [id('a')] }), []);
  assert.equal(whole.states(), 'a:Running b:Running c:Blocked');
});

test('20.8: a task\'s report counts every attempt\'s use, a retried one\'s included', () => {
  const written = plan([delegated('a', [], {})]);
  const once = written.tasks[0];
  if (once.work.kind !== 'Delegated') throw new Error('delegated');
  const retried = plan([{ ...once, work: { ...once.work, retries: count(1) } }]);
  const run = new PlanRun(built(planWorkflow(retried, [{ task: id('a'), base: { kind: 'Start' } }])));
  run.forkAll(run.send({ kind: 'Resumed', at: run.at(), unanswered: [] }));
  assert.deepEqual(reports(run.forkAll(run.report('main.w1.a', 'fail'))), [], 'not final: it runs again');
  const done = run.report('main.w1.a-r1', 'ok');
  const mail = done.find((effect) => effect.body.kind === 'SendMail' && effect.body.body.kind === 'PlanTask');
  assert.ok(mail?.body.kind === 'SendMail' && mail.body.body.kind === 'PlanTask');
  assert.deepEqual([mail.body.body.report.end, mail.body.body.report.tokens, mail.body.body.report.spend], ['Succeeded', 200, 20]);
});
