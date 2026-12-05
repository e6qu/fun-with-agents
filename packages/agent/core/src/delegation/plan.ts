// Plans (20.8, D61): one directed acyclic graph of tasks, written by the agent
// that plans with the `plan` tool. A task is the planner's own, which it does
// and marks done itself, or delegated: a brief for a subagent (20.7). Delegated
// tasks are handed on to the plan's workflow (section 20) once every own task
// they wait for is done, and run there as its nodes; the workflow reports each
// as it ends. The planner writes the whole plan each time, so it grows and
// changes as the work does, but what was handed on or done stays as it was,
// save that a task handed on can be cancelled while it runs.

import type { ActorId, Count, LayerId } from '../base/brand.ts';
import { WorkspacePath } from '../base/brand.ts';
import type { Payload } from '../base/payload.ts';
import { err, isNonEmpty, ok } from '../base/result.ts';
import type { NonEmptyArray, Option, Result } from '../base/result.ts';
import type { Provenance } from '../agent/protocol.ts';
import { briefHash } from '../agent/render.ts';
import type { Brief, BudgetShare } from './brief.ts';
import { describeWorkflowError, parseWorkflow } from './workflow.ts';
import type { NodeBase, NodeId, Workflow, WorkflowEdge, WorkflowNode } from './workflow.ts';

export type OwnStatus = 'Pending' | 'InProgress' | 'Done';

/** Where a delegated task's layer forks from, as the plan says it: the planner's layer when the task is handed on, or an earlier delegated task's sealed one. */
export type PlanBase = { readonly kind: 'Planner' } | { readonly kind: 'Task'; readonly task: NodeId };

export type PlanWork =
  | { readonly kind: 'Own'; readonly status: OwnStatus }
  /**
   * `retries` repeats the identical task on the same model (MA15). `cancelled`: the planner stopped it after it was
   * handed on; it stays in the plan, cancelled, and tasks still to come cannot wait for it.
   */
  | { readonly kind: 'Delegated'; readonly brief: Brief; readonly base: PlanBase; readonly retries: Count; readonly cancelled: boolean };

export interface PlanTask {
  readonly id: NodeId;
  /** A line that says what the task is, as the plan shows it. */
  readonly text: string;
  /** The tasks this one waits for. A delegated task is given the output of each delegated one as an input named after it. */
  readonly after: readonly NodeId[];
  readonly work: PlanWork;
}

export interface Plan {
  readonly tasks: NonEmptyArray<PlanTask>;
  /** How many delegated tasks may run at once. */
  readonly concurrency: Count;
  /** The share of the planner's budget its delegated tasks may use in all. */
  readonly budget: BudgetShare;
}

/** A delegated task handed on to the plan's workflow, with the base its layer forks from. */
export interface ReleasedTask {
  readonly task: NodeId;
  readonly base: NodeBase;
}

export type PlanTaskEnd = 'Succeeded' | 'Failed' | 'Skipped' | 'Cancelled';

/** How a delegated task ended, as its workflow tells the planner. */
export interface PlanTaskReport {
  readonly task: NodeId;
  readonly end: PlanTaskEnd;
  /** Why it failed or was skipped. */
  readonly detail: string;
  readonly output: Option<Payload>;
  readonly provenance: Provenance;
  /** Its sealed layer, when it succeeded: to diff or merge. */
  readonly layer: Option<LayerId>;
  readonly tokens: number;
  readonly spend: number;
}

/** What an agent knows of its plan. */
export interface PlanRecord {
  readonly plan: Plan;
  /** The plan's workflow, once a task has been handed on. */
  readonly workflow: Option<ActorId>;
  readonly released: readonly ReleasedTask[];
  readonly reports: readonly PlanTaskReport[];
}

/** Where a task stands: an own task's status, or a delegated one's. */
export type TaskStanding = OwnStatus | 'Waiting' | 'Running' | PlanTaskEnd;

export function standing(record: PlanRecord, task: PlanTask): TaskStanding {
  if (task.work.kind === 'Own') return task.work.status;
  const report = record.reports.find((entry) => entry.task === task.id);
  if (report !== undefined) return report.end;
  if (task.work.cancelled) return 'Cancelled';
  return record.released.some((entry) => entry.task === task.id) ? 'Running' : 'Waiting';
}


function isDone(record: PlanRecord, task: PlanTask): boolean {
  const now = standing(record, task);
  return now === 'Done' || now === 'Succeeded';
}

function sameTasks(a: readonly NodeId[], b: readonly NodeId[]): boolean {
  const sorted = (ids: readonly NodeId[]): string => [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).join(',');
  return sorted(a) === sorted(b);
}

function sameWork(a: PlanWork, b: PlanWork): boolean {
  if (a.kind === 'Own' || b.kind === 'Own') return a.kind === b.kind;
  const sameBase = a.base.kind === 'Planner' ? b.base.kind === 'Planner' : b.base.kind === 'Task' && a.base.task === b.base.task;
  return sameBase && a.retries === b.retries && briefHash(a.brief) === briefHash(b.brief);
}

/** The ids of the tasks upstream of each, through own and delegated tasks alike. */
function ancestry(tasks: readonly PlanTask[]): ReadonlyMap<NodeId, ReadonlySet<NodeId>> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const out = new Map<NodeId, ReadonlySet<NodeId>>();
  for (const task of tasks) {
    const seen = new Set<NodeId>();
    const stack = [...task.after];
    for (;;) {
      const id = stack.pop();
      if (id === undefined) break;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(byId.get(id)?.after ?? []));
    }
    out.set(task.id, seen);
  }
  return out;
}

/**
 * Whether `next` may replace the plan the agent has (20.8): a valid graph,
 * every task handed on or done kept as it was, an own task started or done
 * only once what it waits for is done, and delegated tasks within the plan's
 * budget, none able to write where another running beside it may (MA14).
 */
export function checkPlan(record: Option<PlanRecord>, next: Plan): Result<true, string> {
  if (next.concurrency < 1) return err('the concurrency limit must be at least 1');
  const byId = new Map<NodeId, PlanTask>();
  for (const task of next.tasks) {
    if (byId.has(task.id)) return err(`task "${task.id}" is listed twice`);
    byId.set(task.id, task);
  }
  for (const task of next.tasks) {
    for (const id of task.after) {
      if (id === task.id) return err(`task "${task.id}" waits for itself`);
      if (!byId.has(id)) return err(`task "${task.id}" waits for "${id}", which is not in the plan`);
    }
    if (task.work.kind === 'Delegated' && task.work.base.kind === 'Task') {
      const base = byId.get(task.work.base.task);
      if (base === undefined || base.work.kind !== 'Delegated' || !task.after.includes(base.id)) {
        return err(`task "${task.id}" starts from the files of "${task.work.base.task}", which must be a delegated task it waits for`);
      }
    }
  }
  // Acyclic: repeatedly remove tasks with nothing left to wait for.
  const left = new Map(byId);
  for (;;) {
    const free = [...left.values()].filter((task) => task.after.every((id) => !left.has(id)));
    if (free.length === 0) break;
    for (const task of free) left.delete(task.id);
  }
  if (left.size > 0) return err(`the plan has a cycle through ${[...left.keys()].join(', ')}`);

  const previous = record.kind === 'Some' ? record.value : undefined;
  if (previous !== undefined) {
    for (const released of previous.released) {
      const now = byId.get(released.task);
      const was = previous.plan.tasks.find((task) => task.id === released.task);
      if (now === undefined) return err(`task "${released.task}" has been handed on and cannot be removed; to stop it, mark it cancelled`);
      if (was !== undefined && (!sameWork(was.work, now.work) || !sameTasks(was.after, now.after))) {
        return err(`task "${released.task}" has been handed on and cannot change; add a new task instead`);
      }
      const wasCancelled = was !== undefined && was.work.kind === 'Delegated' && was.work.cancelled;
      const nowCancelled = now.work.kind === 'Delegated' && now.work.cancelled;
      if (wasCancelled && !nowCancelled) return err(`task "${released.task}" was cancelled and stays cancelled; add a new task instead`);
      const ended = previous.reports.find((report) => report.task === released.task);
      if (!wasCancelled && nowCancelled && ended !== undefined) return err(`task "${released.task}" has already ended (${ended.end.toLowerCase()}) and cannot be cancelled`);
    }
    for (const was of previous.plan.tasks) {
      if (was.work.kind !== 'Own' || was.work.status !== 'Done') continue;
      const now = byId.get(was.id);
      if (now === undefined || now.work.kind !== 'Own' || now.work.status !== 'Done') return err(`task "${was.id}" is done and stays done`);
    }
    if (previous.workflow.kind === 'Some') {
      if (next.concurrency !== previous.plan.concurrency) return err('the concurrency limit cannot change once a task has been handed on');
      const budget = previous.plan.budget;
      if (next.budget.tokens < budget.tokens || next.budget.spend < budget.spend || next.budget.wallMs < budget.wallMs) {
        return err('the budget can grow but not shrink once a task has been handed on');
      }
    }
  }

  // Only a task that has been handed on can be cancelled; one that has not is taken out of the plan instead.
  for (const task of next.tasks) {
    if (task.work.kind === 'Delegated' && task.work.cancelled && previous?.released.some((entry) => entry.task === task.id) !== true) {
      return err(`task "${task.id}" has not been handed on: take it out of the plan instead of cancelling it`);
    }
  }

  // An own task starts only when what it waits for is done.
  const after: PlanRecord = { plan: next, workflow: previous?.workflow ?? { kind: 'None' }, released: previous?.released ?? [], reports: previous?.reports ?? [] };
  // A task still to come cannot wait for one that was cancelled: it would never run.
  for (const task of next.tasks) {
    const begun = task.work.kind === 'Own' ? task.work.status === 'Done' : after.released.some((entry) => entry.task === task.id);
    if (begun) continue;
    const cancelled = task.after.filter((id) => {
      const upstream = byId.get(id);
      return upstream !== undefined && upstream.work.kind === 'Delegated' && upstream.work.cancelled;
    });
    if (cancelled.length > 0) return err(`task "${task.id}" waits for ${cancelled.map((id) => `"${id}"`).join(', ')}, which is cancelled, so it would never run; make it wait for the task that replaces it`);
  }
  for (const task of next.tasks) {
    if (task.work.kind !== 'Own' || task.work.status === 'Pending') continue;
    const open = task.after.filter((id) => {
      const upstream = byId.get(id);
      return upstream !== undefined && !isDone(after, upstream);
    });
    if (open.length > 0) return err(`task "${task.id}" cannot be ${task.work.status === 'Done' ? 'done' : 'started'} before ${open.map((id) => `"${id}"`).join(', ')}`);
  }

  let tokens = 0;
  let spend = 0;
  for (const task of next.tasks) {
    if (task.work.kind !== 'Delegated') continue;
    tokens += task.work.brief.budget.tokens * (task.work.retries + 1);
    spend += task.work.brief.budget.spend * (task.work.retries + 1);
  }
  if (tokens > next.budget.tokens) return err(`the delegated tasks are given ${tokens} tokens in all, more than the plan's ${next.budget.tokens}`);
  if (spend > next.budget.spend) return err(`the delegated tasks are given ${spend} micro-dollars in all, more than the plan's ${next.budget.spend}`);

  // MA14: two delegated tasks can run at once when neither waits, through any task, for the other.
  const upstream = ancestry(next.tasks);
  const delegated = next.tasks.filter((task) => task.work.kind === 'Delegated');
  for (let i = 0; i < delegated.length; i++) {
    for (let j = i + 1; j < delegated.length; j++) {
      const a = delegated[i];
      const b = delegated[j];
      if (a === undefined || b === undefined) continue;
      if (upstream.get(a.id)?.has(b.id) === true || upstream.get(b.id)?.has(a.id) === true) continue;
      for (const first of writeScope(a)) {
        for (const second of writeScope(b)) {
          if (WorkspacePath.within(first, second) || WorkspacePath.within(second, first)) {
            return err(`tasks "${a.id}" and "${b.id}" can run at the same time and both may write ${WorkspacePath.within(first, second) ? first : second}`);
          }
        }
      }
    }
  }
  return ok(true);
}

function writeScope(task: PlanTask): readonly WorkspacePath[] {
  return task.work.kind === 'Delegated' && task.work.brief.boundaries.kind === 'WriteScope' ? task.work.brief.boundaries.paths : [];
}

/**
 * The delegated tasks that can be handed on now, in an order in which each
 * comes after what it waits for: every own task it waits for is done, and
 * every delegated one has been, or is in this batch.
 */
export function releasable(record: PlanRecord): readonly NodeId[] {
  const handed = new Set(record.released.map((entry) => entry.task));
  const out: NodeId[] = [];
  for (;;) {
    const next = record.plan.tasks.find(
      (task) =>
        task.work.kind === 'Delegated' &&
        !handed.has(task.id) &&
        task.after.every((id) => {
          const upstream = record.plan.tasks.find((candidate) => candidate.id === id);
          if (upstream === undefined) return false;
          return upstream.work.kind === 'Own' ? upstream.work.status === 'Done' : handed.has(id);
        }),
    );
    if (next === undefined) return out;
    handed.add(next.id);
    out.push(next.id);
  }
}

/**
 * The plan's workflow with `released` handed on: a node for each, fed by an
 * edge from each delegated task it waits for, whose output is the input named
 * after it.
 */
export function planWorkflow(plan: Plan, released: readonly ReleasedTask[]): Result<Workflow, string> {
  const nodes: WorkflowNode[] = [];
  const edges: WorkflowEdge[] = [];
  for (const entry of released) {
    const task = plan.tasks.find((candidate) => candidate.id === entry.task);
    if (task === undefined || task.work.kind !== 'Delegated') return err(`task "${entry.task}" is not a delegated task of the plan`);
    const fed = task.after.filter((id) => plan.tasks.some((candidate) => candidate.id === id && candidate.work.kind === 'Delegated'));
    nodes.push({ id: task.id, brief: task.work.brief, inputs: fed, base: entry.base, retries: task.work.retries });
    for (const id of fed) edges.push({ from: id, to: task.id, input: id });
  }
  if (!isNonEmpty(nodes)) return err('no task has been handed on');
  const results: NonEmptyArray<NodeId> = [nodes[0].id, ...nodes.slice(1).map((node) => node.id)];
  const parsed = parseWorkflow({ nodes, edges, inputs: [], results, onFailure: 'finish_running', concurrency: plan.concurrency, budget: plan.budget, plan: true });
  return parsed.ok ? ok(parsed.value) : err(describeWorkflowError(parsed.error));
}

/** The base a task handed on now forks from: its delegated base task's layer, or the planner's, as the workflow starts or as it is sealed now. */
export function baseOf(task: PlanTask, planner: NodeBase): NodeBase {
  return task.work.kind === 'Delegated' && task.work.base.kind === 'Task' ? { kind: 'Node', node: task.work.base.task } : planner;
}

/** What a delegated task may use, with its retries: reserved from when it is handed on until it reports (9.1). */
export function shareOf(plan: Plan, id: NodeId): { readonly tokens: number; readonly spend: number } {
  const task = plan.tasks.find((candidate) => candidate.id === id);
  if (task === undefined || task.work.kind !== 'Delegated') return { tokens: 0, spend: 0 };
  const runs = task.work.retries + 1;
  return { tokens: task.work.brief.budget.tokens * runs, spend: task.work.brief.budget.spend * runs };
}

export function sharesOf(plan: Plan, ids: readonly NodeId[]): { readonly tokens: number; readonly spend: number } {
  return ids.reduce((sum, id) => {
    const share = shareOf(plan, id);
    return { tokens: sum.tokens + share.tokens, spend: sum.spend + share.spend };
  }, { tokens: 0, spend: 0 });
}

/** How the plan reads to the model: each task, where it stands, who does it, and what it waits for. */
export function renderPlan(record: PlanRecord): string {
  const done = record.plan.tasks.filter((task) => isDone(record, task)).length;
  const lines = record.plan.tasks.map((task) => {
    const who = task.work.kind === 'Own' ? 'yours' : `${task.work.brief.role.role}`;
    const waits = task.after.length === 0 ? '' : ` after ${task.after.join(', ')}`;
    const report = record.reports.find((entry) => entry.task === task.id);
    const why = report !== undefined && report.detail !== '' ? `: ${report.detail}` : '';
    return `- ${task.id} [${who}, ${describeStanding(standing(record, task))}${why}]${waits}: ${task.text}`;
  });
  return [`Plan (${done} of ${record.plan.tasks.length} done):`, ...lines].join('\n');
}

export function describeStanding(now: TaskStanding): string {
  switch (now) {
    case 'Pending':
      return 'to do';
    case 'InProgress':
      return 'in progress';
    case 'Done':
      return 'done';
    case 'Waiting':
      return 'waiting';
    case 'Running':
      return 'handed on';
    case 'Succeeded':
      return 'succeeded';
    case 'Failed':
      return 'failed';
    case 'Skipped':
      return 'skipped';
    case 'Cancelled':
      return 'cancelled';
  }
}
