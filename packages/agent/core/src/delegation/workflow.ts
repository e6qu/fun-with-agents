// Workflows (section 20): a directed acyclic graph of subagents with roles,
// with data flowing along declared edges. A `Workflow` value can only be
// constructed if the graph is valid (MA7), and the workflow itself is an
// actor: a pure state machine with its own log and no model calls (D25).

import type { Actor, Decision } from '../agent/actor.ts';
import { ActorId, EffectId, EventSeq, WorkspacePath } from '../base/brand.ts';
import type { Brand, BrandError, Count, LayerId, Millis } from '../base/brand.ts';
import type { Brief, BudgetShare } from './brief.ts';
import type { Payload } from '../base/payload.ts';
import type { Effect, EffectFailure, MailBody, Priority, Provenance, TaskResult } from '../agent/protocol.ts';
import { err, isNonEmpty, none, ok, some } from '../base/result.ts';
import type { NonEmptyArray, Option, Result } from '../base/result.ts';
import type { FsReply } from '../domain/workspace.ts';
import { briefHash } from '../agent/render.ts';
import type { PlanTaskReport } from './plan.ts';
import type { UnrecordedChild } from '../agent/halt.ts';

export type NodeId = Brand<string, 'NodeId'>;

function isNodeId(text: string): text is NodeId {
  return /^[a-z][a-z0-9-]{0,31}$/.test(text);
}

export const NodeId = {
  is: isNodeId,
  parse(text: string): Result<NodeId, BrandError> {
    return isNodeId(text) ? ok(text) : err({ brand: 'NodeId', expected: 'lower-case letters, digits and hyphens, at most 32', found: text.slice(0, 80) });
  },
};

/**
 * The one base a node's workspace layer forks from (D27): the workflow's
 * starting snapshot, an upstream node's sealed layer, or, for a task a plan
 * hands on after the workflow started (20.8), the planner's layer sealed then.
 */
export type NodeBase = { readonly kind: 'Start' } | { readonly kind: 'Node'; readonly node: NodeId } | { readonly kind: 'Layer'; readonly layer: LayerId };

export interface WorkflowNode {
  readonly id: NodeId;
  /** The role and the task. The brief's output shape is the shape of the node's output (MA9). */
  readonly brief: Brief;
  /** The named inputs this node needs. Each is fed by exactly one edge or one supplied input. */
  readonly inputs: readonly string[];
  readonly base: NodeBase;
  /** How many times the identical node may be run again, on the same model, after it fails (MA15). */
  readonly retries: Count;
}

export interface WorkflowEdge {
  readonly from: NodeId;
  readonly to: NodeId;
  readonly input: string;
}

export interface SuppliedInput {
  readonly node: NodeId;
  readonly input: string;
  readonly content: Payload;
}

/** What happens to nodes still running when one fails. Declared; there is no default (MA10). */
export type FailureHandling = 'cancel_running' | 'finish_running';

export interface WorkflowSpec {
  readonly nodes: NonEmptyArray<WorkflowNode>;
  readonly edges: readonly WorkflowEdge[];
  readonly inputs: readonly SuppliedInput[];
  /** The nodes whose outputs are returned to the spawning agent. */
  readonly results: NonEmptyArray<NodeId>;
  readonly onFailure: FailureHandling;
  readonly concurrency: Count;
  /** The workflow's share of the spawning agent's budget. The nodes' shares may not exceed it (20.5). */
  readonly budget: BudgetShare;
  /**
   * Whether this is a plan's workflow (20.8, D61): it grows as the plan does,
   * reports each node as it ends, and a failure skips only what depends on it.
   */
  readonly plan: boolean;
}

/** A specification whose graph has been checked. Only `parseWorkflow` makes one. */
export type Workflow = Brand<WorkflowSpec, 'Workflow'>;

export type WorkflowError =
  | { readonly kind: 'DuplicateNode'; readonly node: NodeId }
  | { readonly kind: 'DanglingEdge'; readonly from: string; readonly to: string }
  | { readonly kind: 'UnknownNode'; readonly node: string; readonly where: 'Base' | 'Result' | 'Input' }
  | { readonly kind: 'UnfedInput'; readonly node: NodeId; readonly input: string }
  | { readonly kind: 'InputFedTwice'; readonly node: NodeId; readonly input: string }
  | { readonly kind: 'UndeclaredInput'; readonly node: NodeId; readonly input: string }
  | { readonly kind: 'Cycle'; readonly nodes: NonEmptyArray<NodeId> }
  | { readonly kind: 'BudgetOverAllocated'; readonly budget: 'Tokens' | 'Spend'; readonly allocated: number; readonly available: number }
  | { readonly kind: 'OverlappingWriteScopes'; readonly first: NodeId; readonly second: NodeId; readonly path: WorkspacePath }
  | { readonly kind: 'NoConcurrency' };

export function describeWorkflowError(error: WorkflowError): string {
  switch (error.kind) {
    case 'DuplicateNode':
      return `node "${error.node}" is defined twice`;
    case 'DanglingEdge':
      return `an edge connects "${error.from}" to "${error.to}", and one of them is not a node`;
    case 'UnknownNode':
      return `"${error.node}" is named as a ${error.where.toLowerCase()} but is not a node`;
    case 'UnfedInput':
      return `input "${error.input}" of node "${error.node}" is fed by no edge and no supplied input`;
    case 'InputFedTwice':
      return `input "${error.input}" of node "${error.node}" is fed more than once`;
    case 'UndeclaredInput':
      return `node "${error.node}" is given input "${error.input}", which it does not declare`;
    case 'Cycle':
      return `the graph has a cycle through ${error.nodes.join(', ')}`;
    case 'BudgetOverAllocated':
      return `the nodes are given ${error.allocated} ${error.budget.toLowerCase()} in all, more than the workflow's ${error.available}`;
    case 'OverlappingWriteScopes':
      return `nodes "${error.first}" and "${error.second}" can run at the same time and both may write ${error.path}`;
    case 'NoConcurrency':
      return 'the concurrency limit must be at least 1';
  }
}

/** The nodes a node waits for: the sources of its edges, and its workspace base. */
function upstreamOf(spec: WorkflowSpec, node: WorkflowNode): readonly NodeId[] {
  const out: NodeId[] = [];
  for (const edge of spec.edges) if (edge.to === node.id && !out.includes(edge.from)) out.push(edge.from);
  if (node.base.kind === 'Node' && !out.includes(node.base.node)) out.push(node.base.node);
  return out;
}

function ancestorsOf(spec: WorkflowSpec, start: WorkflowNode, byId: ReadonlyMap<string, WorkflowNode>): ReadonlySet<string> {
  const seen = new Set<string>();
  const stack = [...upstreamOf(spec, start)];
  for (;;) {
    const id = stack.pop();
    if (id === undefined) return seen;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (node !== undefined) stack.push(...upstreamOf(spec, node));
  }
}

function writeScopes(node: WorkflowNode): readonly WorkspacePath[] {
  return node.brief.boundaries.kind === 'WriteScope' ? node.brief.boundaries.paths : [];
}

function isWorkflow(spec: WorkflowSpec, checked: boolean): spec is Workflow {
  return checked;
}

/**
 * Checks a specification and returns it as a `Workflow`. Every way a graph can
 * be invalid is a typed error returned to the spawning agent (MA7, MA14).
 */
export function parseWorkflow(spec: WorkflowSpec): Result<Workflow, WorkflowError> {
  if (spec.concurrency < 1) return err({ kind: 'NoConcurrency' });
  const byId = new Map<string, WorkflowNode>();
  for (const node of spec.nodes) {
    if (byId.has(node.id)) return err({ kind: 'DuplicateNode', node: node.id });
    byId.set(node.id, node);
  }
  for (const edge of spec.edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) return err({ kind: 'DanglingEdge', from: edge.from, to: edge.to });
  }
  for (const node of spec.nodes) {
    if (node.base.kind === 'Node' && !byId.has(node.base.node)) return err({ kind: 'UnknownNode', node: node.base.node, where: 'Base' });
  }
  for (const result of spec.results) {
    if (!byId.has(result)) return err({ kind: 'UnknownNode', node: result, where: 'Result' });
  }
  for (const input of spec.inputs) {
    if (!byId.has(input.node)) return err({ kind: 'UnknownNode', node: input.node, where: 'Input' });
  }

  // Every declared input is fed exactly once; nothing undeclared is fed.
  for (const node of spec.nodes) {
    const feeds = [...spec.edges.filter((edge) => edge.to === node.id).map((edge) => edge.input), ...spec.inputs.filter((input) => input.node === node.id).map((input) => input.input)];
    for (const name of feeds) {
      if (!node.inputs.includes(name)) return err({ kind: 'UndeclaredInput', node: node.id, input: name });
      if (feeds.filter((other) => other === name).length > 1) return err({ kind: 'InputFedTwice', node: node.id, input: name });
    }
    for (const name of node.inputs) {
      if (!feeds.includes(name)) return err({ kind: 'UnfedInput', node: node.id, input: name });
    }
  }

  // Acyclic: repeatedly remove nodes with nothing upstream left.
  const remaining = new Map<string, WorkflowNode>(byId);
  for (;;) {
    const free = [...remaining.values()].filter((node) => upstreamOf(spec, node).every((id) => !remaining.has(id)));
    if (free.length === 0) break;
    for (const node of free) remaining.delete(node.id);
  }
  const stuck = [...remaining.values()].map((node) => node.id);
  if (isNonEmpty(stuck)) return err({ kind: 'Cycle', nodes: stuck });

  let tokens = 0;
  let spend = 0;
  for (const node of spec.nodes) {
    tokens += node.brief.budget.tokens * (node.retries + 1);
    spend += node.brief.budget.spend * (node.retries + 1);
  }
  if (tokens > spec.budget.tokens) return err({ kind: 'BudgetOverAllocated', budget: 'Tokens', allocated: tokens, available: spec.budget.tokens });
  if (spend > spec.budget.spend) return err({ kind: 'BudgetOverAllocated', budget: 'Spend', allocated: spend, available: spec.budget.spend });

  // MA14: two nodes can run at the same time when neither is upstream of the other. A plan's are
  // checked by the plan itself, which also orders tasks through the planner's own (20.8).
  if (spec.plan) {
    if (isWorkflow(spec, true)) return ok(spec);
  }
  const ancestors = new Map<string, ReadonlySet<string>>();
  for (const node of spec.nodes) ancestors.set(node.id, ancestorsOf(spec, node, byId));
  for (let i = 0; i < spec.nodes.length; i++) {
    for (let j = i + 1; j < spec.nodes.length; j++) {
      const a = spec.nodes[i];
      const b = spec.nodes[j];
      if (a === undefined || b === undefined) continue;
      if (ancestors.get(a.id)?.has(b.id) === true || ancestors.get(b.id)?.has(a.id) === true) continue;
      for (const first of writeScopes(a)) {
        for (const second of writeScopes(b)) {
          if (WorkspacePath.within(first, second)) return err({ kind: 'OverlappingWriteScopes', first: a.id, second: b.id, path: first });
          if (WorkspacePath.within(second, first)) return err({ kind: 'OverlappingWriteScopes', first: a.id, second: b.id, path: second });
        }
      }
    }
  }

  if (isWorkflow(spec, true)) return ok(spec);
  throw new Error('unreachable');
}

/**
 * Whether `next` is `current` grown (20.8): every node of `current` is in it as
 * it was, fed as it was, and the rest is new. The concurrency limit stays; the
 * budget can only grow.
 */
export function growWorkflow(current: Workflow, next: Workflow): Result<true, string> {
  if (!current.plan || !next.plan) return err('only a plan\'s workflow grows');
  if (next.concurrency !== current.concurrency) return err('the concurrency limit of a plan cannot change once its first task is handed on');
  if (next.budget.tokens < current.budget.tokens || next.budget.spend < current.budget.spend || next.budget.wallMs < current.budget.wallMs) return err('the budget of a plan can grow but not shrink');
  for (const node of current.nodes) {
    const now = next.nodes.find((candidate) => candidate.id === node.id);
    if (now === undefined) return err(`task "${node.id}" has been handed on and cannot be removed`);
    if (now.brief !== node.brief && briefKey(now.brief) !== briefKey(node.brief)) return err(`task "${node.id}" has been handed on and cannot change`);
    if (now.retries !== node.retries || !sameBase(now.base, node.base) || now.inputs.join('\n') !== node.inputs.join('\n')) return err(`task "${node.id}" has been handed on and cannot change`);
    const feeds = (spec: Workflow): string =>
      spec.edges
        .filter((edge) => edge.to === node.id)
        .map((edge) => `${edge.from}>${edge.input}`)
        .sort()
        .join(',');
    if (feeds(next) !== feeds(current)) return err(`task "${node.id}" has been handed on and what it waits for cannot change`);
  }
  return ok(true);
}

function sameBase(a: NodeBase, b: NodeBase): boolean {
  if (a.kind === 'Start' || b.kind === 'Start') return a.kind === b.kind;
  if (a.kind === 'Node') return b.kind === 'Node' && a.node === b.node;
  return b.kind === 'Layer' && a.layer === b.layer;
}

/** A brief, as one text, to tell two apart. The shape of its output and its checks are part of it. */
function briefKey(brief: Brief): string {
  return briefHash(brief);
}

// --- the workflow actor (20.3) ----------------------------------------------------------

export type NodeState =
  /** Waiting for upstream nodes; holds the set still outstanding. */
  | { readonly kind: 'Blocked'; readonly waiting: NonEmptyArray<NodeId> }
  /** All inputs present; waiting for a concurrency slot. */
  | { readonly kind: 'Ready' }
  /** Its workspace layer is being forked. */
  | { readonly kind: 'Preparing'; readonly effect: EffectId }
  | { readonly kind: 'Running'; readonly agent: ActorId; readonly layer: LayerId }
  | { readonly kind: 'Succeeded'; readonly output: Payload; readonly layer: LayerId; readonly provenance: Provenance }
  | { readonly kind: 'Failed'; readonly reason: string }
  /** An upstream node failed. */
  | { readonly kind: 'Skipped' }
  /** Stopped by failure handling or by the spawning agent. */
  | { readonly kind: 'Cancelled' };

export interface NodeProgress {
  readonly id: NodeId;
  readonly state: NodeState;
  /** How many times the node has been started. */
  readonly attempts: number;
  /** What its runs used, all attempts together, as their reports said; a run stopped by a cancellation counts its whole share. */
  readonly tokens: number;
  readonly spend: number;
}

export interface WorkflowState {
  readonly seq: EventSeq;
  /** `Halted` when the shell stopped it: its core faulted (K6) or its recovery kept failing (K7). */
  readonly status: 'NotStarted' | 'Running' | 'Finished' | 'Halted';
  readonly nodes: readonly NodeProgress[];
  readonly tokens: number;
  readonly spend: number;
  /** A plan's workflow as it last grew (20.8); none while it is as it was spawned. */
  readonly grown: Option<Workflow>;
}

export interface WorkflowParameters {
  readonly self: ActorId;
  /** The agent that spawned the workflow and receives its one result. */
  readonly spawner: ActorId;
  readonly workflow: Workflow;
  /** The sealed layer the workflow starts from. */
  readonly start: LayerId;
  readonly depth: number;
  readonly deadlines: { readonly workspaceOp: Count; readonly delivery: Count };
}

export type WorkflowMessage =
  | { readonly kind: 'Resumed'; readonly at: Millis; readonly unanswered: readonly EffectId[] }
  | { readonly kind: 'NodeReported'; readonly at: Millis; readonly from: ActorId; readonly result: TaskResult }
  | { readonly kind: 'LayerForked'; readonly at: Millis; readonly effect: EffectId; readonly reply: FsReply }
  | { readonly kind: 'CancelRequested'; readonly at: Millis; readonly by: ActorId }
  /** The planner handed on more of its plan (20.8). */
  | { readonly kind: 'Grown'; readonly at: Millis; readonly workflow: Workflow }
  /** The planner cancelled some of its tasks (20.8). */
  | { readonly kind: 'CancelNodes'; readonly at: Millis; readonly nodes: readonly NodeId[] }
  | { readonly kind: 'EffectFailed'; readonly at: Millis; readonly effect: EffectId; readonly failure: EffectFailure };

interface Base {
  readonly seq: EventSeq;
  readonly at: Millis;
}

export type WorkflowEventBody =
  | { readonly kind: 'workflow_started' }
  | { readonly kind: 'node_preparing'; readonly node: NodeId; readonly effect: EffectId }
  | { readonly kind: 'node_started'; readonly node: NodeId; readonly agent: ActorId; readonly layer: LayerId }
  | { readonly kind: 'node_succeeded'; readonly node: NodeId; readonly output: Payload; readonly layer: LayerId; readonly provenance: Provenance; readonly tokens: number; readonly spend: number }
  /** `final` is false when the node will be run again (its retries are not used up). */
  | { readonly kind: 'node_failed'; readonly node: NodeId; readonly reason: string; readonly final: boolean; readonly tokens: number; readonly spend: number }
  | { readonly kind: 'node_skipped'; readonly node: NodeId }
  | {
      readonly kind: 'node_cancelled';
      readonly node: NodeId;
      /** A run stopped while it ran counts its whole share as used: what it used is not reported to the workflow. */
      readonly tokens: number;
      readonly spend: number;
    }
  | { readonly kind: 'workflow_finished'; readonly succeeded: boolean }
  /** The shell halted it (K6, K7): it takes no more messages, and its reports were committed with it (`workflowHalt`). */
  | { readonly kind: 'workflow_halted'; readonly reason: WorkflowHaltReason }
  /** A plan's workflow grew to `workflow` (20.8): its new nodes wait on theirs, and a finished workflow runs again. */
  | { readonly kind: 'workflow_grown'; readonly workflow: Workflow };

export type WorkflowEvent = WorkflowEventBody & Base;

/** Why the shell halted a workflow. */
export type WorkflowHaltReason = { readonly kind: 'CoreFault'; readonly detail: string } | { readonly kind: 'RecoveryFailed'; readonly detail: string };

export interface WorkflowResultNode {
  readonly node: NodeId;
  readonly state: 'Succeeded' | 'Failed' | 'Skipped' | 'Cancelled';
  readonly detail: string;
  /** The node's sealed layer, when it ran to success. */
  readonly layer: { readonly kind: 'NoLayer' } | { readonly kind: 'Layer'; readonly id: LayerId };
}

/** The one result a workflow returns to its spawning agent (20.3). */
export interface WorkflowResult {
  readonly workflow: ActorId;
  readonly succeeded: boolean;
  readonly results: readonly { readonly node: NodeId; readonly output: Payload; readonly provenance: Provenance }[];
  readonly nodes: readonly WorkflowResultNode[];
  readonly tokens: number;
  readonly spend: number;
}

function seqOf(value: number): EventSeq {
  if (EventSeq.is(value)) return value;
  throw new Error(`not an event sequence number: ${value}`);
}

function isFinal(state: NodeState): boolean {
  return state.kind === 'Succeeded' || state.kind === 'Failed' || state.kind === 'Skipped' || state.kind === 'Cancelled';
}

function initialNodes(workflow: Workflow): readonly NodeProgress[] {
  return workflow.nodes.map((node) => {
    const waiting = upstreamOf(workflow, node);
    return { id: node.id, attempts: 0, tokens: 0, spend: 0, state: isNonEmpty(waiting) ? { kind: 'Blocked', waiting } : { kind: 'Ready' } };
  });
}

/** The nodes of a grown workflow: those there were as they are, the new ones waiting on what upstream has not succeeded. */
function grownNodes(state: WorkflowState, workflow: Workflow): readonly NodeProgress[] {
  const added = workflow.nodes
    .filter((node) => !state.nodes.some((known) => known.id === node.id))
    .map((node): NodeProgress => {
      const waiting = upstreamOf(workflow, node).filter((id) => state.nodes.find((known) => known.id === id)?.state.kind !== 'Succeeded');
      return { id: node.id, attempts: 0, tokens: 0, spend: 0, state: isNonEmpty(waiting) ? { kind: 'Blocked', waiting } : { kind: 'Ready' } };
    });
  return [...state.nodes, ...added];
}

/** The workflow as it is now: as spawned, or as it last grew. */
export function currentWorkflow(spawned: Workflow, state: WorkflowState): Workflow {
  return state.grown.kind === 'Some' ? state.grown.value : spawned;
}

function setNode(state: WorkflowState, id: NodeId, change: (node: NodeProgress) => NodeProgress): readonly NodeProgress[] {
  return state.nodes.map((node) => (node.id === id ? change(node) : node));
}

/**
 * A workflow's state after one more of its events. It reads nothing but the
 * state and the event, so a viewer folds a workflow's log with it (32.3).
 */
export function applyWorkflowEvent(state: WorkflowState, event: WorkflowEvent): WorkflowState {
  const next: WorkflowState = { ...state, seq: seqOf(state.seq + 1) };
  switch (event.kind) {
    case 'workflow_started':
      return { ...next, status: 'Running' };
    case 'node_preparing':
      return { ...next, nodes: setNode(state, event.node, (node) => ({ ...node, attempts: node.attempts + 1, state: { kind: 'Preparing', effect: event.effect } })) };
    case 'node_started':
      return { ...next, nodes: setNode(state, event.node, (node) => ({ ...node, state: { kind: 'Running', agent: event.agent, layer: event.layer } })) };
    case 'node_succeeded': {
      // A node becomes ready when every upstream node has succeeded.
      const nodes = setNode(state, event.node, (node) => ({ ...node, tokens: node.tokens + event.tokens, spend: node.spend + event.spend, state: { kind: 'Succeeded', output: event.output, layer: event.layer, provenance: event.provenance } })).map((node): NodeProgress => {
        if (node.state.kind !== 'Blocked') return node;
        const waiting = node.state.waiting.filter((id) => id !== event.node);
        return { ...node, state: isNonEmpty(waiting) ? { kind: 'Blocked', waiting } : { kind: 'Ready' } };
      });
      return { ...next, nodes, tokens: state.tokens + event.tokens, spend: state.spend + event.spend };
    }
    case 'node_failed':
      return {
        ...next,
        tokens: state.tokens + event.tokens,
        spend: state.spend + event.spend,
        nodes: setNode(state, event.node, (node) => ({ ...node, tokens: node.tokens + event.tokens, spend: node.spend + event.spend, state: event.final ? { kind: 'Failed', reason: event.reason } : { kind: 'Ready' } })),
      };
    case 'node_skipped':
      return { ...next, nodes: setNode(state, event.node, (node) => ({ ...node, state: { kind: 'Skipped' } })) };
    case 'node_cancelled':
      return {
        ...next,
        tokens: state.tokens + event.tokens,
        spend: state.spend + event.spend,
        nodes: setNode(state, event.node, (node) => ({ ...node, tokens: node.tokens + event.tokens, spend: node.spend + event.spend, state: { kind: 'Cancelled' } })),
      };
    case 'workflow_finished':
      return { ...next, status: 'Finished' };
    case 'workflow_halted':
      return { ...next, status: 'Halted' };
    case 'workflow_grown':
      return { ...next, status: state.status === 'NotStarted' || state.status === 'Halted' ? state.status : 'Running', grown: some(event.workflow), nodes: grownNodes(state, event.workflow) };
  }
}


/** A workflow's state before its first event: each node Ready, or Blocked on the nodes upstream of it. */
export function initialWorkflowState(workflow: Workflow): WorkflowState {
  return { seq: seqOf(0), status: 'NotStarted', nodes: initialNodes(workflow), tokens: 0, spend: 0, grown: none };
}

/** The outputs of the workflow's declared result nodes that succeeded. */
function resultsOf(workflow: Workflow, state: WorkflowState): WorkflowResult['results'] {
  const results: WorkflowResult['results'][number][] = [];
  for (const id of workflow.results) {
    const node = state.nodes.find((candidate) => candidate.id === id);
    if (node !== undefined && node.state.kind === 'Succeeded') results.push({ node: id, output: node.state.output, provenance: node.state.provenance });
  }
  return results;
}

/** A node as the workflow's result reports it. A node that had not ended is reported failed, for `unended`. */
function resultNode(node: NodeProgress, unended: string): WorkflowResultNode {
  switch (node.state.kind) {
    case 'Succeeded':
      return { node: node.id, state: 'Succeeded', detail: '', layer: { kind: 'Layer', id: node.state.layer } };
    case 'Failed':
      return { node: node.id, state: 'Failed', detail: node.state.reason, layer: { kind: 'NoLayer' } };
    case 'Skipped':
      return { node: node.id, state: 'Skipped', detail: 'an upstream node did not succeed', layer: { kind: 'NoLayer' } };
    case 'Cancelled':
      return { node: node.id, state: 'Cancelled', detail: '', layer: { kind: 'NoLayer' } };
    case 'Blocked':
    case 'Ready':
    case 'Preparing':
    case 'Running':
      return { node: node.id, state: 'Failed', detail: unended, layer: { kind: 'NoLayer' } };
  }
}

/** The agents a node's runs were given, one per attempt: `<self>.<node>`, then `<self>.<node>-r<n>`. */
export function nodeAgents(self: ActorId, node: NodeProgress): readonly ActorId[] {
  return Array.from({ length: node.attempts }, (_, index) => {
    const text = index === 0 ? `${self}.${node.id}` : `${self}.${node.id}-r${index}`;
    if (!ActorId.is(text)) throw new Error(`cannot form an actor id from "${text}"`);
    return text;
  });
}

/**
 * What the shell commits when it halts a workflow (K6, K7), which cannot act
 * for itself any more (MA10, 20.8). The directory records the end; the agents
 * of its running nodes are cancelled, since nobody would take their reports;
 * and its spawner is told what became of every node that had not ended: a
 * plan's workflow reports each such task to the planner, any other workflow
 * sends its one result, unless it had already sent it. A running node counts
 * its whole share as used, as one cancelled does; so does a run the state does
 * not record (`UnrecordedChild`), which is cancelled too. The reports are detached
 * effects committed with the halt, so they reach their recipients however the
 * process ends after it. `next` is the log's next sequence number.
 */
export function workflowHalt(parameters: WorkflowParameters, state: WorkflowState, next: number, at: Millis, reason: WorkflowHaltReason, unrecorded: readonly UnrecordedChild[]): Decision<WorkflowEvent, Effect> {
  const seq = seqOf(next);
  const detached = (tag: string, body: Effect['body']): Effect => {
    const id = `${parameters.self}#${seq}:${tag}`;
    if (!EffectId.is(id)) throw new Error(`cannot form an effect id from "${id}"`);
    return { id, mode: 'Detached', deadlineMs: parameters.deadlines.delivery, body };
  };
  const workflow = currentWorkflow(parameters.workflow, state);
  const why = `the workflow was halted: ${reason.detail}`;
  // A node's run the state does not record (after K7) belongs to it by its agent's name: `<self>.<node>`, `<self>.<node>-r<n>`.
  const unrecordedOf = (node: NodeProgress): readonly UnrecordedChild[] =>
    unrecorded.filter((child) => child.id === `${parameters.self}.${node.id}` || child.id.startsWith(`${parameters.self}.${node.id}-r`));
  const used = (node: NodeProgress): { readonly tokens: number; readonly spend: number } => {
    const extra = unrecordedOf(node).reduce((sum, child) => ({ tokens: sum.tokens + child.tokens, spend: sum.spend + child.spend }), { tokens: 0, spend: 0 });
    if (node.state.kind !== 'Running') return extra;
    const spec = workflow.nodes.find((candidate) => candidate.id === node.id);
    if (spec === undefined) throw new Error(`workflow has no node "${node.id}"`);
    return { tokens: spec.brief.budget.tokens + extra.tokens, spend: spec.brief.budget.spend + extra.spend };
  };
  const unended = state.nodes.filter((node) => !isFinal(node.state));
  const effects: Effect[] = [detached('state', { kind: 'RecordLink', record: { kind: 'State', id: parameters.self, state: reason.kind, at } })];
  [...unended.flatMap((node) => (node.state.kind === 'Running' ? [node.state.agent] : [])), ...unrecorded.map((child) => child.id)].forEach((agent, index) =>
    effects.push(detached(`cancel${index}`, { kind: 'SendMail', to: agent, body: { kind: 'Cancel' } })),
  );
  const report = (index: number, body: MailBody): void => {
    effects.push(detached(`report${index}`, { kind: 'SendMail', to: parameters.spawner, body }));
  };
  if (parameters.workflow.plan) {
    unended.forEach((node, index) => {
      const share = used(node);
      report(index, {
        kind: 'PlanTask',
        workflow: parameters.self,
        report: { task: node.id, end: 'Failed', detail: why, output: none, provenance: { kind: 'Unverified' }, layer: none, tokens: node.tokens + share.tokens, spend: node.spend + share.spend },
      });
    });
  } else if (state.status !== 'Finished') {
    // A finished workflow's one result went out when it finished.
    // Every node's runs the state does not record count, ended or not.
    const shares = state.nodes.map(used);
    report(0, {
      kind: 'WorkflowResult',
      result: {
        workflow: parameters.self,
        succeeded: false,
        results: resultsOf(workflow, state),
        nodes: state.nodes.map((node) => resultNode(node, why)),
        tokens: state.tokens + shares.reduce((sum, share) => sum + share.tokens, 0),
        spend: state.spend + shares.reduce((sum, share) => sum + share.spend, 0),
      },
    });
  }
  return { events: [{ kind: 'workflow_halted', seq, at, reason }], effects };
}

/**
 * The answer to a planner that grows the plan of a halted workflow (20.8): each
 * task it adds is reported failed, since nothing will run it.
 */
export function haltedWorkflowGrowth(parameters: WorkflowParameters, state: WorkflowState, grown: Workflow): readonly MailBody[] {
  const known = currentWorkflow(parameters.workflow, state).nodes;
  return grown.nodes
    .filter((node) => !known.some((existing) => existing.id === node.id))
    .map((node): MailBody => ({
      kind: 'PlanTask',
      workflow: parameters.self,
      report: { task: node.id, end: 'Failed', detail: 'the workflow was halted and runs no more tasks', output: none, provenance: { kind: 'Unverified' }, layer: none, tokens: 0, spend: 0 },
    }));
}

export function makeWorkflow(parameters: WorkflowParameters): Actor<WorkflowState, WorkflowMessage, WorkflowEvent, Effect> {
  const { self } = parameters;
  const plan = parameters.workflow.plan;
  const specIn = (state: WorkflowState, id: NodeId): WorkflowNode => {
    const found = currentWorkflow(parameters.workflow, state).nodes.find((node) => node.id === id);
    if (found === undefined) throw new Error(`workflow has no node "${id}"`);
    return found;
  };

  interface Tx {
    state: WorkflowState;
    readonly at: Millis;
    readonly events: WorkflowEvent[];
    readonly effects: Effect[];
  }

  function emit(tx: Tx, body: WorkflowEventBody): WorkflowEvent {
    const event: WorkflowEvent = { ...body, seq: tx.state.seq, at: tx.at };
    tx.state = applyWorkflowEvent(tx.state, event);
    tx.events.push(event);
    return event;
  }

  function effectId(seq: number, tag: string): EffectId {
    const text = `${self}#${seq}:${tag}`;
    if (EffectId.is(text)) return text;
    throw new Error(`cannot form an effect id from "${text}"`);
  }

  function agentFor(node: NodeProgress): ActorId {
    const text = node.attempts <= 1 ? `${self}.${node.id}` : `${self}.${node.id}-r${node.attempts - 1}`;
    if (ActorId.is(text)) return text;
    throw new Error(`cannot form an agent id from "${text}"`);
  }

  function layerOf(state: WorkflowState, base: NodeBase): Option<LayerId> {
    if (base.kind === 'Start') return some(parameters.start);
    if (base.kind === 'Layer') return some(base.layer);
    const node = state.nodes.find((candidate) => candidate.id === base.node);
    return node !== undefined && node.state.kind === 'Succeeded' ? some(node.state.layer) : none;
  }

  function fork(tx: Tx, node: NodeProgress): void {
    const base = layerOf(tx.state, specIn(tx.state, node.id).base);
    if (base.kind === 'None') throw new Error(`node "${node.id}" is ready but its base layer is not`);
    const id = effectId(tx.state.seq, 'fork');
    emit(tx, { kind: 'node_preparing', node: node.id, effect: id });
    tx.effects.push({
      id,
      mode: 'Awaited',
      deadlineMs: parameters.deadlines.workspaceOp,
      body: { kind: 'WorkspaceOp', op: { kind: 'Fs', request: { kind: 'Fork', base: base.value, label: `${self}.${node.id}`, key: id }, render: 'ForModel' } },
    });
  }

  /** Ready nodes start in id order, up to the concurrency limit (20.3). */
  function schedule(tx: Tx): void {
    if (tx.state.status !== 'Running') return;
    for (;;) {
      const active = tx.state.nodes.filter((node) => node.state.kind === 'Preparing' || node.state.kind === 'Running').length;
      if (active >= parameters.workflow.concurrency) return;
      const ready = tx.state.nodes
        .filter((node) => node.state.kind === 'Ready')
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
      if (ready === undefined) return;
      fork(tx, ready);
    }
  }

  function detached(tx: Tx, seq: number, tag: string, body: Effect['body']): void {
    tx.effects.push({ id: effectId(seq, tag), mode: 'Detached', deadlineMs: parameters.deadlines.delivery, body });
  }

  /** Every node downstream of a failed one is skipped. */
  function skipDownstream(tx: Tx, failed: NodeId | undefined): void {
    for (;;) {
      const next = tx.state.nodes.find((node) => node.state.kind === 'Blocked' && node.state.waiting.some((id) => id === failed || tx.state.nodes.some((other) => other.id === id && (other.state.kind === 'Skipped' || other.state.kind === 'Failed' || other.state.kind === 'Cancelled'))));
      if (next === undefined) return;
      emit(tx, { kind: 'node_skipped', node: next.id });
    }
  }

  function cancelRunning(tx: Tx): void {
    for (const node of tx.state.nodes) {
      if (node.state.kind === 'Running') {
        const agent = node.state.agent;
        // The run is stopped, and its report is not taken once it is cancelled: its whole share counts as used (9.1).
        const share = specIn(tx.state, node.id).brief.budget;
        const cancelled = emit(tx, { kind: 'node_cancelled', node: node.id, tokens: share.tokens, spend: share.spend });
        detached(tx, cancelled.seq, 'cancel', { kind: 'SendMail', to: agent, body: { kind: 'Cancel' } });
      } else if (node.state.kind === 'Preparing' || node.state.kind === 'Ready' || node.state.kind === 'Blocked') {
        emit(tx, { kind: 'node_cancelled', node: node.id, tokens: 0, spend: 0 });
      }
    }
  }

  function finishIfDone(tx: Tx): void {
    if (tx.state.status !== 'Running' || !tx.state.nodes.every((node) => isFinal(node.state))) return;
    const succeeded = tx.state.nodes.every((node) => node.state.kind === 'Succeeded');
    const finished = emit(tx, { kind: 'workflow_finished', succeeded });
    if (plan) {
      // A plan's tasks were reported one by one as they ended; the plan may grow again.
      detached(tx, finished.seq, 'state', { kind: 'RecordLink', record: { kind: 'State', id: self, state: succeeded ? 'Completed' : 'Failed', at: tx.at } });
      return;
    }
    const workflow = parameters.workflow;
    detached(tx, finished.seq, 'result', {
      kind: 'SendMail',
      to: parameters.spawner,
      body: { kind: 'WorkflowResult', result: { workflow: self, succeeded, results: resultsOf(workflow, tx.state), nodes: tx.state.nodes.map((node) => resultNode(node, '')), tokens: tx.state.tokens, spend: tx.state.spend } },
    });
    detached(tx, finished.seq, 'state', { kind: 'RecordLink', record: { kind: 'State', id: self, state: succeeded ? 'Completed' : 'Failed', at: tx.at } });
  }

  function step(state: WorkflowState, message: WorkflowMessage): Decision<WorkflowEvent, Effect> {
    // A halted workflow decides nothing more: its reports went out with the halt, and nothing it would
    // start now would be counted or could be cancelled (MA10). The runner gives it no message either.
    if (state.status === 'Halted') return { events: [], effects: [] };
    const tx: Tx = { state, at: message.at, events: [], effects: [] };
    const workflow = currentWorkflow(parameters.workflow, state);
    switch (message.kind) {
      case 'Resumed': {
        if (state.status === 'NotStarted') {
          const started = emit(tx, { kind: 'workflow_started' });
          detached(tx, started.seq, 'conversation', { kind: 'RecordLink', record: { kind: 'Conversation', id: self, conversation: 'Workflow', role: 'workflow', at: tx.at } });
        }
        // A fork that was never answered is asked for again; forking is idempotent under its key.
        for (const id of message.unanswered) {
          const node = state.nodes.find((candidate) => candidate.state.kind === 'Preparing' && candidate.state.effect === id);
          if (node === undefined) continue;
          const base = layerOf(state, specIn(tx.state, node.id).base);
          if (base.kind === 'None') continue;
          tx.effects.push({ id, mode: 'Awaited', deadlineMs: parameters.deadlines.workspaceOp, body: { kind: 'WorkspaceOp', op: { kind: 'Fs', request: { kind: 'Fork', base: base.value, label: `${self}.${node.id}`, key: id }, render: 'ForModel' } } });
        }
        break;
      }

      case 'LayerForked': {
        const node = state.nodes.find((candidate) => candidate.state.kind === 'Preparing' && candidate.state.effect === message.effect);
        if (node === undefined) break;
        if (message.reply.kind !== 'Forked') {
          emit(tx, { kind: 'node_failed', node: node.id, reason: `its workspace layer could not be prepared (${message.reply.kind})`, final: true, tokens: 0, spend: 0 });
          onFailure(tx, node.id);
          break;
        }
        const spec = specIn(tx.state, node.id);
        const agent = agentFor(node);
        const started = emit(tx, { kind: 'node_started', node: node.id, agent, layer: message.reply.opened });
        // The inputs this node was promised: supplied ones, and the outputs of its upstream nodes (MA8).
        const inputs: { name: string; from: string; content: Payload }[] = [];
        for (const supplied of workflow.inputs) if (supplied.node === node.id) inputs.push({ name: supplied.input, from: parameters.spawner, content: supplied.content });
        for (const edge of workflow.edges) {
          if (edge.to !== node.id) continue;
          const source = tx.state.nodes.find((candidate) => candidate.id === edge.from);
          if (source !== undefined && source.state.kind === 'Succeeded') inputs.push({ name: edge.input, from: edge.from, content: source.state.output });
        }
        detached(tx, started.seq, 'spawn', {
          kind: 'SpawnAgent',
          child: agent,
          layer: message.reply.opened,
          depth: parameters.depth + 1,
          what: { kind: 'Agent', brief: spec.brief, inputs },
        });
        detached(tx, started.seq, 'link0', { kind: 'RecordLink', record: { kind: 'Link', link: 'node_of', source: agent, target: self, event: { actor: self, seq: started.seq }, detail: node.id } });
        if (spec.base.kind === 'Node') {
          const baseNode = tx.state.nodes.find((candidate) => spec.base.kind === 'Node' && candidate.id === spec.base.node);
          const baseAgent = baseNode === undefined ? undefined : agentFor(baseNode);
          if (baseAgent !== undefined) {
            detached(tx, started.seq, 'link1', { kind: 'RecordLink', record: { kind: 'Link', link: 'workspace_base', source: agent, target: baseAgent, event: { actor: self, seq: started.seq }, detail: spec.base.node } });
          }
        }
        break;
      }

      case 'NodeReported': {
        const node = state.nodes.find((candidate) => candidate.state.kind === 'Running' && candidate.state.agent === message.from);
        // A report from a node that was cancelled, or already counted, changes nothing.
        if (node === undefined || node.state.kind !== 'Running') break;
        const result = message.result;
        if (result.outcome.kind === 'Succeeded') {
          const succeeded = emit(tx, { kind: 'node_succeeded', node: node.id, output: result.outcome.output, layer: result.layer, provenance: result.outcome.provenance, tokens: result.tokens, spend: result.spend });
          // Each outgoing edge delivered an output: that is a link between two conversations (21.2).
          workflow.edges
            .filter((edge) => edge.from === node.id)
            .forEach((edge, index) => {
              const target = `${self}.${edge.to}`;
              if (ActorId.is(target)) {
                detached(tx, succeeded.seq, `data${index}`, { kind: 'RecordLink', record: { kind: 'Link', link: 'data', source: message.from, target, event: { actor: self, seq: succeeded.seq }, detail: `${edge.from}.${edge.input}` } });
              }
            });
          break;
        }
        // Once the workflow has failed (MA10), a node finishing under finish_running is not run again. A plan's failure is
        // its task's alone, and the planner decides what follows.
        const retry = node.attempts <= specIn(tx.state, node.id).retries && (plan || !state.nodes.some((other) => other.state.kind === 'Failed'));
        emit(tx, { kind: 'node_failed', node: node.id, reason: result.outcome.reason, final: !retry, tokens: result.tokens, spend: result.spend });
        // MA15: the retry repeats the identical node on the same model. After that it has failed.
        if (!retry) onFailure(tx, node.id);
        break;
      }

      case 'CancelRequested':
        if (state.status === 'Running') cancelRunning(tx);
        break;

      case 'Grown': {
        // Checked by the planner before it was sent; checked again, so that a workflow never runs a graph it did not grow into.
        if (!plan || !growWorkflow(currentWorkflow(parameters.workflow, state), message.workflow).ok) break;
        const before = currentWorkflow(parameters.workflow, state);
        const grown = emit(tx, { kind: 'workflow_grown', workflow: message.workflow });
        // A new edge from a task that has already succeeded delivers its output now: the link is recorded with the growth (21.2).
        message.workflow.edges
          .filter((edge) => !before.edges.some((old) => old.from === edge.from && old.to === edge.to && old.input === edge.input))
          .forEach((edge, index) => {
            const source = state.nodes.find((candidate) => candidate.id === edge.from);
            const target = `${self}.${edge.to}`;
            if (source?.state.kind === 'Succeeded' && ActorId.is(target)) {
              detached(tx, grown.seq, `data${index}`, { kind: 'RecordLink', record: { kind: 'Link', link: 'data', source: agentFor(source), target, event: { actor: self, seq: grown.seq }, detail: `${edge.from}.${edge.input}` } });
            }
          });
        // A new task that waits on one that did not succeed will not run.
        skipDownstream(tx, undefined);
        break;
      }

      case 'CancelNodes': {
        // Only a plan's tasks are cancelled one by one; the planner decides what follows.
        if (!plan) break;
        for (const id of message.nodes) {
          const node = tx.state.nodes.find((candidate) => candidate.id === id);
          if (node === undefined) continue;
          if (node.state.kind === 'Running') {
            // The run is stopped; what it used is not reported here, so its whole share counts as used (9.1).
            const share = specIn(tx.state, node.id).brief.budget;
            const agent = node.state.agent;
            const cancelled = emit(tx, { kind: 'node_cancelled', node: node.id, tokens: share.tokens, spend: share.spend });
            detached(tx, cancelled.seq, 'cancel', { kind: 'SendMail', to: agent, body: { kind: 'Cancel' } });
          } else if (node.state.kind === 'Preparing' || node.state.kind === 'Ready' || node.state.kind === 'Blocked') {
            emit(tx, { kind: 'node_cancelled', node: node.id, tokens: 0, spend: 0 });
          }
        }
        skipDownstream(tx, undefined);
        break;
      }

      case 'EffectFailed': {
        const node = state.nodes.find((candidate) => candidate.state.kind === 'Preparing' && candidate.state.effect === message.effect);
        if (node !== undefined) {
          emit(tx, { kind: 'node_failed', node: node.id, reason: 'its workspace layer could not be prepared', final: true, tokens: 0, spend: 0 });
          onFailure(tx, node.id);
        }
        break;
      }
    }
    if (plan) report(tx, state);
    schedule(tx);
    finishIfDone(tx);
    return { events: tx.events, effects: tx.effects };
  }

  /** A plan's workflow tells the planner of each task as it ends (20.8), so that it can plan again. */
  function report(tx: Tx, before: WorkflowState): void {
    for (const node of tx.state.nodes) {
      if (!isFinal(node.state)) continue;
      const was = before.nodes.find((candidate) => candidate.id === node.id);
      if (was !== undefined && isFinal(was.state)) continue;
      const last = tx.events.at(-1);
      const seq = last === undefined ? tx.state.seq : last.seq;
      // Every attempt's use, a retried one's included.
      const tokens = node.tokens;
      const spend = node.spend;
      const state = node.state;
      const ended: PlanTaskReport =
        state.kind === 'Succeeded'
          ? { task: node.id, end: 'Succeeded', detail: '', output: some(state.output), provenance: state.provenance, layer: some(state.layer), tokens, spend }
          : {
              task: node.id,
              end: state.kind === 'Failed' ? 'Failed' : state.kind === 'Skipped' ? 'Skipped' : 'Cancelled',
              detail: state.kind === 'Failed' ? state.reason : state.kind === 'Skipped' ? 'a task it waits for did not succeed' : 'you cancelled it',
              output: none,
              provenance: { kind: 'Unverified' },
              layer: none,
              tokens,
              spend,
            };
      detached(tx, seq, `report-${node.id}`, { kind: 'SendMail', to: parameters.spawner, body: { kind: 'PlanTask', workflow: self, report: ended } });
    }
  }

  /** MA10: a node failure fails the workflow; what happens to running nodes is declared. */
  function onFailure(tx: Tx, failed: NodeId): void {
    skipDownstream(tx, failed);
    if (plan) return;
    if (parameters.workflow.onFailure === 'cancel_running') cancelRunning(tx);
    else {
      // Nodes not yet started (one whose fork is still outstanding included) will not start; those running finish.
      for (const node of tx.state.nodes) if (node.state.kind === 'Ready' || node.state.kind === 'Blocked' || node.state.kind === 'Preparing') emit(tx, { kind: 'node_cancelled', node: node.id, tokens: 0, spend: 0 });
    }
  }

  return {
    initial: initialWorkflowState(parameters.workflow),
    step,
    apply: applyWorkflowEvent,
    accepts: (_state: WorkflowState, _priority: Priority) => true,
  };
}
