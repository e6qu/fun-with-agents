// `apply`: how the agent's state evolves with each event (8.2). It decides
// nothing; every decision was made by `step` and recorded in the event.

import { EventSeq, MicroUsd, TokenCount } from '../base/brand.ts';
import { shareOf } from '../delegation/plan.ts';
import type { EffectId, HookName, Millis } from '../base/brand.ts';
import type { AgentEvent } from './events.ts';
import { assistantText } from './context.ts';
import { closeRound, emptyLoopState, recordCall, recordEdit } from '../control/loops.ts';
import { usageCost, usageTotal } from './model.ts';
import type { ModelRef } from './model.ts';
import type { AgentParameters } from '../domain/params.ts';
import { hashText, payloadHash } from '../base/payload.ts';
import { describeDenial } from '../control/policy-types.ts';
import { authorize } from '../control/policy.ts';
import { judgeHookAnswer } from '../control/hooks.ts';
import type { HookAnswer, HookEvent, HookJudgement, HookRef } from '../control/hooks.ts';
import { callKey } from './protocol.ts';
import type { CallRef } from './protocol.ts';
import { briefHash, hookSubject, invocationHash } from './render.ts';
import { isNonEmpty, none, some } from '../base/result.ts';
import type { NonEmptyArray, Option } from '../base/result.ts';
import type { AgentState, ChildRecord, Counters, HookActs, Fingerprint, LoopState, OpenModelCall, Phase, Slot, SlotOutcome, SlotStage } from './state.ts';
import type { ToolInvocation } from '../domain/tools.ts';
import type { FileChange } from '../domain/workspace.ts';
import { recordFiles } from '../control/read-before-write.ts';
import { UNSCOPED, narrowScope } from '../domain/project.ts';
import type { Sha256 } from '../base/brand.ts';

export function seqOf(value: number): EventSeq {
  if (EventSeq.is(value)) return value;
  throw new Error(`not an event sequence number: ${value}`);
}

/**
 * The model a call was sent to. A call answered again after a restart is re-sent to the agent's model
 * (8.6); a checkpoint an older build wrote may not have recorded the call, and that is the model it
 * was sent to.
 */
function calledModel(state: AgentState, effect: EffectId): ModelRef {
  return state.modelCalls.find((open) => open.effect === effect)?.model ?? state.model;
}

function answered(state: AgentState, effect: EffectId): readonly OpenModelCall[] {
  return state.modelCalls.filter((open) => open.effect !== effect);
}

export function initialState(parameters: AgentParameters, zero: Millis): AgentState {
  return {
    seq: seqOf(0),
    phase: { kind: 'Idle' },
    hold: { kind: 'NoHold' },
    asides: [],
    epoch: { index: 0, fromSeq: seqOf(0), summary: { kind: 'NoSummary' } },
    model: parameters.role.model,
    modelCalls: [],
    layer: parameters.layer,
    counters: {
      userTurns: 0,
      modelTurnsThisUserTurn: 0,
      modelTurnsSession: 0,
      tokens: 0,
      spend: 0,
      spawns: 0,
      delegated: 0,
      stopDenialsThisUserTurn: 0,
      toolDenialsThisUserTurn: 0,
      hookActsThisUserTurn: [],
      userTurnStartedAt: zero,
      sessionStartedAt: zero,
      eventsSinceCheckpoint: 0,
      reservedTokens: 0,
      reservedSpend: 0,
      filesChangedThisUserTurn: 0,
      decisions: 0,
      decisionTokens: 0,
      decisionSpend: 0,
    },
    loop: emptyLoopState,
    todo: [],
    plan: none,
    loadedTools: [],
    children: [],
    recentRounds: [],
    contextTokens: 0,
    steering: 'None',
    lastSealed: parameters.layer,
    completion: 'Open',
    goal: none,
    lastReply: '',
    instructions: 'NotLoaded',
    unseen: { kind: 'None' },
    files: [],
    snapshotTurn: 0,
    turnSnapshotAt: none,
    skills: UNSCOPED,
    decisionSettings: parameters.decisionSettings,
  };
}

// A message is in flight before the user_message event if a submit hook is still checking it.
export function promptPending(state: AgentState): boolean {
  return state.asides.some((aside) => aside.then.kind === 'Deliver');
}

export function topSlots(state: AgentState): readonly Slot[] {
  return state.phase.kind === 'AwaitingTools' ? state.phase.slots : [];
}

/** Every slot, nested ones included. */
export function allSlots(state: AgentState): readonly Slot[] {
  const out: Slot[] = [];
  for (const slot of topSlots(state)) {
    out.push(slot);
    if (slot.stage.kind === 'Running') out.push(...slot.stage.nested);
  }
  return out;
}

export function findSlot(state: AgentState, ref: CallRef): Slot | undefined {
  const key = callKey(ref);
  return allSlots(state).find((slot) => callKey(slot.ref) === key);
}

function mapSlots(slots: readonly Slot[], key: string, change: (slot: Slot) => Slot): readonly Slot[] {
  return slots.map((slot) => {
    if (callKey(slot.ref) === key) return change(slot);
    if (slot.stage.kind === 'Running' && slot.stage.nested.some((inner) => callKey(inner.ref) === key)) {
      return { ...slot, stage: { ...slot.stage, nested: mapSlots(slot.stage.nested, key, change) } };
    }
    return slot;
  });
}

function withSlot(phase: Phase, ref: CallRef, change: (slot: Slot) => Slot): Phase {
  if (phase.kind !== 'AwaitingTools') return phase;
  const slots = mapSlots(phase.slots, callKey(ref), change);
  return isNonEmpty(slots) ? { kind: 'AwaitingTools', slots } : phase;
}

function setStage(phase: Phase, ref: CallRef, stage: SlotStage): Phase {
  return withSlot(phase, ref, (slot) => ({ ...slot, stage }));
}

function outcomeOf(stage: SlotStage): SlotOutcome {
  if (stage.kind === 'Done' || stage.kind === 'AfterHooks') return stage.outcome;
  throw new Error(`slot has no outcome in stage ${stage.kind}`);
}

function isPolling(parameters: AgentParameters, invocation: ToolInvocation): boolean {
  const descriptor = parameters.tools.find((tool) => tool.name === invocation.tool);
  return descriptor !== undefined && descriptor.polling.kind === 'Polling';
}

function fingerprint(parameters: AgentParameters, invocation: ToolInvocation, result: Sha256, ok: boolean): Fingerprint {
  return { tool: invocation.tool, args: invocationHash(invocation), result, ok, polling: isPolling(parameters, invocation) };
}

function recordChanges(parameters: AgentParameters, loop: LoopState, changes: readonly FileChange[]): LoopState {
  let next = loop;
  for (const change of changes) {
    if (change.kind === 'Added') next = recordEdit(next, parameters.loops, change.path, change.hash);
    else if (change.kind === 'Modified') next = recordEdit(next, parameters.loops, change.path, change.after);
  }
  return next;
}

/**
 * What a hook's answer at a call's gate means (H4, D51). A rewrite stands
 * only when the rewritten call passes the policy as the model's own call would;
 * otherwise it counts as a denial. `step` acts on this and `apply` folds it, so
 * both read the same answer the same way.
 */
export function slotGateJudgement(parameters: AgentParameters, hook: HookRef, ref: CallRef, answer: HookAnswer): HookJudgement {
  const judged = judgeHookAnswer(hook.point, answer);
  if (judged.kind !== 'Rewrite') return judged;
  const allowed = authorize(parameters, judged.invocation, ref);
  return allowed.ok ? judged : { kind: 'Deny', reason: `the rewritten call is not allowed: ${describeDenial(allowed.error)}` };
}

/**
 * A hook's act counted against its budget (27.4). A denial of what it already
 * denied in this user turn is not counted again; a new denial is kept, so that
 * a repeat of it is denied once the budget is spent.
 */
function countedAct(acts: readonly HookActs[], hook: HookName, denied: Option<Sha256>): readonly HookActs[] {
  const entry = acts.find((candidate) => candidate.hook === hook) ?? { hook, acts: 0, denied: [] };
  if (denied.kind === 'Some' && entry.denied.includes(denied.value)) return acts;
  const counted: HookActs = { hook, acts: entry.acts + 1, denied: denied.kind === 'Some' ? [...entry.denied, denied.value] : entry.denied };
  return acts.some((candidate) => candidate.hook === hook) ? acts.map((candidate) => (candidate.hook === hook ? counted : candidate)) : [...acts, counted];
}

/** What the gate that asked for `effect` tells its hooks, wherever the gate is. */
function gateEvent(state: AgentState, effect: EffectId): Option<HookEvent> {
  if (state.hold.kind === 'Held' && state.hold.gate.effect === effect) return some(state.hold.gate.event);
  const aside = state.asides.find((candidate) => candidate.gate.effect === effect);
  if (aside !== undefined) return some(aside.gate.event);
  if (state.phase.kind !== 'AwaitingTools') return none;
  for (const slot of state.phase.slots) {
    if ((slot.stage.kind === 'BeforeHooks' || slot.stage.kind === 'AfterHooks') && slot.stage.gate.effect === effect) return some(slot.stage.gate.event);
  }
  return none;
}

function startUserTurn(counters: Counters, at: Millis): Counters {
  return {
    ...counters,
    userTurns: counters.userTurns + 1,
    modelTurnsThisUserTurn: 0,
    stopDenialsThisUserTurn: 0,
    toolDenialsThisUserTurn: 0,
    hookActsThisUserTurn: [],
    filesChangedThisUserTurn: 0,
    userTurnStartedAt: at,
    sessionStartedAt: counters.userTurns === 0 ? at : counters.sessionStartedAt,
  };
}

/**
 * A turn that mail opened in a root agent at rest, a child's report or its
 * message: part of the user turn that set the children going, not a new one.
 * Its counters go on (D4.4): a model that had a child keep writing to it
 * would otherwise have a fresh round of model turns, denials and hook budgets
 * for each message, from one message of the user's. Only the wall time is
 * counted from now: the time the agent waited for its children was not its
 * own, and each child has its own.
 */
function continueUserTurn(counters: Counters, at: Millis): Counters {
  return { ...counters, userTurnStartedAt: at };
}

function atRest(phase: Phase): boolean {
  return phase.kind === 'Idle' || phase.kind === 'Stopped';
}

/**
 * Whether mail arriving now opens a turn. It does for an agent that has not
 * started, and for a root agent that completed its last turn: its children's
 * reports are what it is waiting for. An agent stopped for any other reason
 * stays stopped, and a delegated agent that has stopped is final: its one
 * result has been sent (MA5).
 */
export function mailOpensTurn(parameters: AgentParameters, state: AgentState): boolean {
  if (state.phase.kind === 'Idle') return true;
  return state.phase.kind === 'Stopped' && state.phase.reason.kind === 'Completed' && parameters.task.kind === 'Root';
}

/** The running program a nested call belongs to. */
export function execSlot(state: AgentState, ref: CallRef): Slot | undefined {
  if (ref.kind !== 'Code') return undefined;
  return topSlots(state).find((slot) => slot.stage.kind === 'Running' && slot.stage.effect === ref.execution);
}

/** Records that a nested call's result was returned to its program, in order (T6). */
function recordReturn(phase: Phase, ref: CallRef): Phase {
  if (ref.kind !== 'Code' || phase.kind !== 'AwaitingTools') return phase;
  const index = ref.index;
  const slots = phase.slots.map((slot) =>
    slot.stage.kind === 'Running' && slot.stage.effect === ref.execution && !slot.stage.returns.includes(index)
      ? { ...slot, stage: { ...slot.stage, returns: [...slot.stage.returns, index] } }
      : slot,
  );
  return isNonEmpty(slots) ? { kind: 'AwaitingTools', slots } : phase;
}

function cancelling(children: readonly ChildRecord[], only: (child: ChildRecord) => boolean): readonly ChildRecord[] {
  return children.map((child) => (child.status.kind === 'Running' && only(child) ? { ...child, status: { kind: 'Cancelling' } } : child));
}

const noneUnseen: AgentState['unseen'] = { kind: 'None' };

function noteUnseen(state: AgentState, seq: EventSeq): AgentState['unseen'] {
  return state.unseen.kind === 'None' ? { kind: 'Since', seq } : state.unseen;
}

/** A reservation changed by `delta`, never below nothing. */
function addTokens(value: TokenCount, delta: number): TokenCount {
  const next = TokenCount.parse(Math.max(0, value + delta));
  if (next.ok) return next.value;
  throw new Error(`not a token count: ${value + delta}`);
}

function addSpend(value: MicroUsd, delta: number): MicroUsd {
  const next = MicroUsd.parse(Math.max(0, value + delta));
  if (next.ok) return next.value;
  throw new Error(`not an amount: ${value + delta}`);
}

export function applyEvent(parameters: AgentParameters, state: AgentState, event: AgentEvent): AgentState {
  if (event.kind === 'checkpoint') {
    // A checkpoint holds the folded state (K8), so folding may start from it.
    if (event.state.seq !== event.seq) throw new Error(`checkpoint ${event.seq} holds state for event ${event.state.seq}`);
    return { ...event.state, seq: seqOf(event.seq + 1), counters: { ...event.state.counters, eventsSinceCheckpoint: 0 } };
  }
  if (event.seq !== state.seq) {
    throw new Error(`event ${event.seq} applied to a state expecting ${state.seq}: the log is out of order`);
  }
  const next: AgentState = {
    ...state,
    seq: seqOf(state.seq + 1),
    counters: { ...state.counters, eventsSinceCheckpoint: state.counters.eventsSinceCheckpoint + 1 },
  };

  switch (event.kind) {
    case 'user_message': {
      if (atRest(state.phase)) {
        // The user asks again: what was counted as a loop before does not hold against the new turn (R5).
        return {
          ...next,
          phase: { kind: 'Ready' },
          completion: 'Open',
          unseen: noneUnseen,
          counters: startUserTurn(next.counters, event.at),
          loop: { ...emptyLoopState, progressThisRound: true },
        };
      }
      if (state.phase.kind === 'Compacting' && state.phase.switchTo.kind === 'SwitchTo' && state.unseen.kind === 'None') {
        // Sent while the summary for a model change is being written: it opens the next turn, under the new model.
        return {
          ...next,
          unseen: { kind: 'Since', seq: event.seq },
          counters: startUserTurn(next.counters, event.at),
          loop: { ...emptyLoopState, progressThisRound: true },
        };
      }
      const unseen = noteUnseen(state, event.seq);
      return event.priority === 'Interrupt' ? { ...next, unseen, steering: 'Interrupted' } : { ...next, unseen };
    }

    case 'mail_in': {
      let children = state.children;
      let loop = state.loop;
      let settled = next.counters;
      if (event.body.kind === 'TaskResult' || event.body.kind === 'WorkflowResult') {
        const result =
          event.body.kind === 'TaskResult'
            ? { child: event.body.result.child, succeeded: event.body.result.outcome.kind === 'Succeeded', tokens: event.body.result.tokens, spend: event.body.result.spend }
            : { child: event.body.result.workflow, succeeded: event.body.result.succeeded, tokens: event.body.result.tokens, spend: event.body.result.spend };
        const succeeded = result.succeeded;
        // A child reports once. A second report, or one from a child already settled, changes nothing.
        children = children.map((child) => {
          if (child.id !== result.child) return child;
          if (child.status.kind === 'Running') return { ...child, status: { kind: 'Finished', succeeded } };
          if (child.status.kind === 'Cancelling') return { ...child, status: { kind: 'Cancelled' } };
          return child;
        });
        const record = state.children.find((child) => child.id === result.child);
        if (!succeeded && record !== undefined && record.status.kind === 'Running') {
          loop = { ...loop, failedBriefs: [...loop.failedBriefs, record.briefHash] };
        }
        if (record !== undefined && (record.status.kind === 'Running' || record.status.kind === 'Cancelling')) {
          // The child reported back: its reservation is released and what it used is counted (26.1, subtree).
          settled = {
            ...settled,
            reservedTokens: Math.max(0, settled.reservedTokens - record.budget.tokens),
            reservedSpend: Math.max(0, settled.reservedSpend - record.budget.spend),
            tokens: settled.tokens + result.tokens,
            spend: settled.spend + result.spend,
          };
        }
      }
      let plan = state.plan;
      if (event.body.kind === 'PlanTask' && plan.kind === 'Some') {
        const report = event.body.report;
        const known = plan.value;
        // A task of the plan's own workflow reports once (20.8). What it used moves from the plan's reservation to what was spent.
        if (known.workflow.kind === 'Some' && known.workflow.value === event.body.workflow && !known.reports.some((entry) => entry.task === report.task)) {
          plan = some({ ...known, reports: [...known.reports, report] });
          // The task's reservation is released, and what it used is counted.
          const share = shareOf(known.plan, report.task);
          const workflow = known.workflow.value;
          children = children.map((child) => (child.id === workflow ? { ...child, budget: { ...child.budget, tokens: addTokens(child.budget.tokens, -share.tokens), spend: addSpend(child.budget.spend, -share.spend) } } : child));
          settled = {
            ...settled,
            reservedTokens: Math.max(0, settled.reservedTokens - share.tokens),
            reservedSpend: Math.max(0, settled.reservedSpend - share.spend),
            tokens: settled.tokens + report.tokens,
            spend: settled.spend + report.spend,
          };
          if (report.end === 'Failed') {
            const task = known.plan.tasks.find((entry) => entry.id === report.task);
            if (task !== undefined && task.work.kind === 'Delegated') loop = { ...loop, failedBriefs: [...loop.failedBriefs, briefHash(task.work.brief)] };
          }
        }
      }
      if (atRest(state.phase)) {
        // A report to an agent that will not run again is still accounted for; it opens no turn.
        if (!mailOpensTurn(parameters, state)) return { ...next, children, plan, counters: settled, loop };
        return {
          ...next,
          children,
          plan,
          phase: { kind: 'Ready' },
          completion: 'Open',
          unseen: noneUnseen,
          // An agent's first turn, opened by its brief, is its user turn; a root's later turn opened by mail goes on with its user turn.
          counters: state.phase.kind === 'Idle' ? startUserTurn(settled, event.at) : continueUserTurn(settled, event.at),
          loop: { ...loop, warned: [], polls: [], roundsWithoutProgress: 0, progressThisRound: true },
        };
      }
      return { ...next, children, plan, counters: settled, unseen: noteUnseen(state, event.seq), loop: { ...loop, progressThisRound: true } };
    }

    case 'model_call': {
      // A replay without a checkpoint may start with different role defaults.
      // The session keeps the recorded model until a model-change epoch.
      const modelCalls = [...state.modelCalls.filter((open) => open.effect !== event.effect), { effect: event.effect, model: event.model }];
      if (event.purpose === 'Summary') {
        // What the summary may fold away is still unseen: only a turn request shows input to the model as it was sent.
        return { ...next, model: event.model, modelCalls, completion: 'Open', phase: { kind: 'Compacting', effect: event.effect, fromSeq: event.fromSeq, switchTo: event.switchTo } };
      }
      // A handoff keeps no rounds: the next epoch starts from the plan file alone.
      const keep = parameters.compaction.mode === 'Handoff' ? 0 : parameters.compaction.keepRecentRounds;
      const recentRounds = keep === 0 ? [] : [...state.recentRounds, event.seq].slice(-keep);
      return {
        ...next,
        model: event.model,
        modelCalls,
        phase: { kind: 'AwaitingModel', effect: event.effect, fromSeq: event.fromSeq },
        steering: 'None',
        unseen: noneUnseen,
        completion: 'Open',
        recentRounds,
        loop: closeRound(state.loop),
      };
    }

    case 'assistant_message': {
      const usage = event.message.usage;
      const counters: Counters = {
        ...next.counters,
        tokens: next.counters.tokens + usageTotal(usage),
        spend: next.counters.spend + usageCost(usage, calledModel(state, event.effect).pricing),
      };
      const modelCalls = answered(state, event.effect);
      if (state.phase.kind === 'Compacting') return { ...next, modelCalls, counters };
      const slots: Slot[] = [];
      for (const part of event.message.parts) {
        if (part.kind === 'ToolUse') {
          slots.push({ ref: { kind: 'Model', call: part.call }, invocation: part.invocation, stage: { kind: 'Queued' } });
        }
      }
      return {
        ...next,
        modelCalls,
        counters: {
          ...counters,
          modelTurnsThisUserTurn: counters.modelTurnsThisUserTurn + 1,
          modelTurnsSession: counters.modelTurnsSession + 1,
        },
        contextTokens: usageTotal(usage),
        lastReply: assistantText(event.message),
        phase: isNonEmpty(slots) ? { kind: 'AwaitingTools', slots } : { kind: 'Ready' },
      };
    }

    case 'hook_call': {
      const gate = { effect: event.effect, current: event.hook, rest: event.rest, event: event.event, ahead: event.ahead, asked: event.asked };
      if (event.site.kind === 'Hold') return { ...next, hold: { kind: 'Held', gate, then: event.site.then } };
      if (event.site.kind === 'Aside') return { ...next, asides: [...state.asides, { gate, then: event.site.then }] };
      const { ref, when } = event.site;
      return {
        ...next,
        phase: withSlot(state.phase, ref, (slot) => ({
          ...slot,
          stage: when === 'Before' ? { kind: 'BeforeHooks', gate } : { kind: 'AfterHooks', gate, outcome: outcomeOf(slot.stage) },
        })),
      };
    }

    case 'hook_verdict': {
      const denied = event.hook.point === 'BeforeStop' && judgeHookAnswer(event.hook.point, event.answer).kind !== 'Pass';
      // D52: what a command hook changed in the agent's layer is the agent's change.
      const changed = event.answer.kind === 'Ran' ? event.answer.changes.length : 0;
      // 27.4: a hook's denials and added context are what its budget is counted against.
      const acted = event.answer.kind === 'Verdict' && (event.answer.verdict.kind === 'Deny' || event.answer.verdict.kind === 'AddContext');
      const gated = gateEvent(state, event.effect);
      const deniedNow = event.answer.kind === 'Verdict' && event.answer.verdict.kind === 'Deny' && gated.kind === 'Some' ? hookSubject(gated.value) : none;
      const counters: Counters = {
        ...next.counters,
        stopDenialsThisUserTurn: next.counters.stopDenialsThisUserTurn + (denied ? 1 : 0),
        filesChangedThisUserTurn: next.counters.filesChangedThisUserTurn + changed,
        hookActsThisUserTurn: acted ? countedAct(next.counters.hookActsThisUserTurn, event.hook.hook, deniedNow) : next.counters.hookActsThisUserTurn,
      };
      if (state.hold.kind === 'Held' && state.hold.gate.effect === event.effect) {
        // A denied end sends the agent back to the model (H6): the round that said so, or the acceptance checks
        // that passed before it, are over, and the next round starts. The checks run again when it next finishes.
        const sentBack = denied && state.phase.kind === 'AwaitingTools' && state.phase.slots.every((slot) => slot.stage.kind === 'Done');
        return { ...next, counters, hold: { kind: 'NoHold' }, ...(sentBack ? { phase: { kind: 'Ready' }, completion: 'Open' } : {}) };
      }
      if (state.asides.some((aside) => aside.gate.effect === event.effect)) {
        return { ...next, counters, asides: state.asides.filter((aside) => aside.gate.effect !== event.effect) };
      }
      const waiting = allSlots(state).find(
        (slot) =>
          (slot.stage.kind === 'BeforeHooks' || slot.stage.kind === 'AfterHooks') && slot.stage.gate.effect === event.effect,
      );
      if (waiting === undefined) return { ...next, counters };
      if (waiting.stage.kind === 'AfterHooks') return { ...next, counters, phase: setStage(state.phase, waiting.ref, { kind: 'Done', outcome: waiting.stage.outcome }) };
      // D51: a rewrite that stands replaces the call: the hooks still to run, and the run, see the rewritten one.
      const judged = slotGateJudgement(parameters, event.hook, waiting.ref, event.answer);
      const invocation = judged.kind === 'Rewrite' ? judged.invocation : waiting.invocation;
      return { ...next, counters, phase: withSlot(state.phase, waiting.ref, (slot) => ({ ...slot, invocation, stage: { kind: 'Cleared' } })) };
    }

    case 'host_call': {
      if (state.phase.kind !== 'AwaitingTools') return next;
      const added: Slot = {
        ref: { kind: 'Code', execution: event.execution, index: event.index, argHash: event.argHash },
        invocation: event.invocation,
        stage: { kind: 'Queued' },
      };
      const slots = state.phase.slots.map((slot) =>
        slot.stage.kind === 'Running' && slot.stage.effect === event.execution
          ? { ...slot, stage: { ...slot.stage, nested: [...slot.stage.nested, added] } }
          : slot,
      );
      return { ...next, phase: isNonEmpty(slots) ? { kind: 'AwaitingTools', slots } : state.phase };
    }

    case 'tool_call': {
      const todo = event.invocation.kind === 'Todo' ? event.invocation.items : state.todo;
      // T4: a loaded tool stays loaded; its definition is in every later request.
      const loadedTools = event.invocation.kind === 'LoadTools' ? [...state.loadedTools, ...event.invocation.tools.filter((name) => !state.loadedTools.includes(name))] : state.loadedTools;
      const running: SlotStage = { kind: 'Running', effect: event.effect, startedAt: event.at, nested: [], returns: [] };
      if (event.ref.kind === 'System') {
        const added: Slot = { ref: event.ref, invocation: event.invocation, stage: running };
        const existing = topSlots(state);
        const slots: NonEmptyArray<Slot> = isNonEmpty(existing) ? [...existing, added] : [added];
        if (event.ref.purpose === 'AcceptanceCheck') return { ...next, completion: 'Verifying', phase: { kind: 'AwaitingTools', slots } };
        // Asked once a turn, whatever its answer: a snapshot that failed is not tried again in a loop.
        if (event.ref.purpose === 'TurnSnapshot') {
          return { ...next, snapshotTurn: state.counters.userTurns, turnSnapshotAt: some(event.at), phase: { kind: 'AwaitingTools', slots } };
        }
        return { ...next, todo, instructions: 'Loaded', phase: { kind: 'AwaitingTools', slots } };
      }
      // A workflow's nodes are agents started (20.8), counted when it is asked for, once: a re-issued call is not asked for again.
      const asked = findSlot(state, event.ref)?.stage.kind !== 'Running';
      const nodes = event.invocation.kind === 'SpawnWorkflow' && asked ? event.invocation.workflow.nodes.length : 0;
      // A re-issued run keeps the calls it already made: they are its replay journal.
      return {
        ...next,
        todo,
        loadedTools,
        counters: nodes === 0 ? next.counters : { ...next.counters, delegated: next.counters.delegated + nodes },
        phase: withSlot(state.phase, event.ref, (slot) => ({
          ...slot,
          stage: slot.stage.kind === 'Running' ? { ...slot.stage, effect: event.effect } : running,
        })),
      };
    }

    case 'tool_result': {
      const slot = findSlot(state, event.ref);
      if (slot === undefined) return next;
      const outcome: SlotOutcome =
        event.outcome.kind === 'Succeeded'
          ? { kind: 'Succeeded', content: event.outcome.content }
          : { kind: 'Failed', content: event.outcome.content };
      const changes = event.outcome.kind === 'Succeeded' ? event.outcome.changes : [];
      const seen = event.outcome.kind === 'Succeeded' ? event.outcome.seen : [];
      // An offloaded result is compared by the hash of all of it, not of the preview the model was shown.
      const shown =
        event.outcome.kind === 'Succeeded' && event.outcome.offload.kind === 'Offloaded' ? event.outcome.offload.hash : payloadHash(event.outcome.content);
      const print = fingerprint(parameters, slot.invocation, shown, event.outcome.kind === 'Succeeded');
      const loop =
        event.ref.kind === 'System'
          ? state.loop
          : recordChanges(parameters, recordCall(state.loop, parameters.loops, print, changes.length > 0), changes);
      return {
        ...next,
        loop,
        files: recordFiles(state.files, seen, changes, slot.invocation.tool, event.seq),
        counters: { ...next.counters, filesChangedThisUserTurn: next.counters.filesChangedThisUserTurn + changes.length },
        phase: recordReturn(setStage(state.phase, event.ref, { kind: 'Done', outcome }), event.ref),
      };
    }

    case 'tool_outcome_unknown': {
      const slot = findSlot(state, event.ref);
      if (slot === undefined) return next;
      const print = fingerprint(parameters, slot.invocation, hashText('outcome unknown'), false);
      return {
        ...next,
        loop: recordCall(state.loop, parameters.loops, print, true),
        phase: recordReturn(setStage(state.phase, event.ref, { kind: 'Done', outcome: { kind: 'OutcomeUnknown' } }), event.ref),
      };
    }

    case 'policy_denied': {
      const denied: AgentState = { ...next, counters: { ...next.counters, toolDenialsThisUserTurn: next.counters.toolDenialsThisUserTurn + 1 } };
      const slot = findSlot(state, event.ref);
      if (slot === undefined) return denied;
      const print = fingerprint(parameters, slot.invocation, hashText(describeDenial(event.denial)), false);
      return {
        ...denied,
        loop: recordCall(state.loop, parameters.loops, print, false),
        phase: recordReturn(setStage(state.phase, event.ref, { kind: 'Done', outcome: { kind: 'Denied', denial: event.denial } }), event.ref),
      };
    }

    case 'loop_detected':
      return event.stage === 'Warned' ? { ...next, loop: { ...state.loop, warned: [...state.loop.warned, event.pattern] } } : next;

    case 'compaction':
      return { ...next, contextTokens: 0 };

    case 'decision_settings':
      return { ...next, decisionSettings: event.settings };

    case 'epoch_start':
      return {
        ...next,
        epoch: {
          index: event.epoch,
          fromSeq: event.tailFrom,
          summary: event.summary === '' ? { kind: 'NoSummary' } : { kind: 'Summary', text: event.summary },
        },
        model: event.model,
        instructions: 'NotLoaded',
        recentRounds: [],
        phase: state.phase.kind === 'Compacting' ? { kind: 'Ready' } : state.phase,
      };

    case 'plan_changed': {
      const known = state.plan.kind === 'Some' ? state.plan.value : undefined;
      return { ...next, plan: some({ plan: event.plan, workflow: known?.workflow ?? none, released: known?.released ?? [], reports: known?.reports ?? [] }) };
    }

    case 'plan_released': {
      if (state.plan.kind === 'None') return next;
      const known = state.plan.value;
      // What the tasks handed on may use is reserved until each reports (9.1); the workflow's record holds what is outstanding.
      return {
        ...next,
        plan: some({ ...known, workflow: some(event.workflow), released: [...known.released, ...event.tasks] }),
        children: state.children.map((entry) => (entry.id === event.workflow ? { ...entry, budget: { ...entry.budget, tokens: addTokens(entry.budget.tokens, event.reserved.tokens), spend: addSpend(entry.budget.spend, event.reserved.spend) } } : entry)),
        counters: {
          ...next.counters,
          reservedTokens: next.counters.reservedTokens + event.reserved.tokens,
          reservedSpend: next.counters.reservedSpend + event.reserved.spend,
          // Each task handed on is an agent started (20.8).
          delegated: next.counters.delegated + event.tasks.filter((released) => known.plan.tasks.some((task) => task.id === released.task && task.work.kind === 'Delegated')).length,
        },
      };
    }

    case 'spawn':
      return {
        ...next,
        counters: {
          ...next.counters,
          spawns: next.counters.spawns + 1,
          reservedTokens: next.counters.reservedTokens + event.budget.tokens,
          reservedSpend: next.counters.reservedSpend + event.budget.spend,
        },
        children: [
          ...state.children,
          { id: event.child, layer: event.layer, base: event.base, briefHash: event.briefHash, budget: event.budget, status: { kind: 'Running' } },
        ],
      };

    case 'layer_changed':
      // A rewind opens a layer whose files the agent has not read (PJ5); a snapshot keeps them as they were.
      return { ...next, layer: event.layer, lastSealed: event.sealed, files: event.cause === 'Rewind' ? [] : state.files };

    case 'workspace_moved':
      if (event.move.kind === 'Rewound') {
        // The plan and the edit history were of the turns undone: the files they describe are gone.
        // PJ5: what the agent read was in the layer left behind; it has read nothing in this one.
        return { ...next, layer: event.move.layer, lastSealed: event.move.sealed, todo: [], loop: emptyLoopState, files: [] };
      }
      // An import put files the agent has not read where it may have read others (PJ5).
      return { ...next, layer: event.move.layer, lastSealed: event.move.sealed, files: [] };

    case 'stopped': {
      // MA3: the agent takes its running children with it, unless it is a root that completed and awaits them.
      const takesChildren = event.reason.kind !== 'Completed' || parameters.task.kind === 'Delegated';
      return {
        ...next,
        phase: { kind: 'Stopped', reason: event.reason },
        // Halted actors never consume another verdict. A cancelled prompt must not be delivered
        // by a late hook, but unrelated notification hooks can still finish after a user stop.
        asides: event.reason.kind === 'CoreFault' || event.reason.kind === 'RecoveryFailed' ? []
          : event.reason.kind === 'UserStopped' || event.reason.kind === 'Cancelled' ? state.asides.filter((aside) => aside.then.kind !== 'Deliver')
          : state.asides,
        hold: { kind: 'NoHold' },
        steering: 'None',
        completion: 'Open',
        goal: none,
        unseen: noneUnseen,
        children: takesChildren ? cancelling(state.children, () => true) : state.children,
        // 30.2: what a skill narrowed lasts for the turn it was loaded in.
        skills: UNSCOPED,
      };
    }

    case 'skill_loaded':
      return { ...next, skills: narrowScope(state.skills, event.skill, event.tools) };

    case 'mail_out':
      return event.body.kind === 'Cancel' ? { ...next, children: cancelling(state.children, (child) => child.id === event.to) } : next;

    case 'error': {
      // A provider failure is a final answer. A timed-out effect can still return usage later.
      if (event.error.kind === 'ModelFailed' && (state.phase.kind === 'AwaitingModel' || state.phase.kind === 'Compacting')) {
        return { ...next, modelCalls: answered(state, state.phase.effect) };
      }
      if (event.error.kind === 'LateAnswer' && (event.error.message === 'ModelResult' || event.error.message === 'Resumed')) {
        return { ...next, modelCalls: answered(state, event.error.effect) };
      }
      if (event.error.kind !== 'LateModelAnswer') return next;
      // The answer was discarded, but it was paid for (R1), at the rates of the model it was sent to.
      const usage = event.error.usage;
      return {
        ...next,
        modelCalls: answered(state, event.error.effect),
        counters: {
          ...next.counters,
          tokens: next.counters.tokens + usageTotal(usage),
          spend: next.counters.spend + usageCost(usage, calledModel(state, event.error.effect).pricing),
        },
      };
    }

    case 'judge_message': {
      // A judged check is paid for by the task it judges, at the judging model's rates (R1).
      const usage = event.message.usage;
      return {
        ...next,
        counters: {
          ...next.counters,
          tokens: next.counters.tokens + usageTotal(usage),
          spend: next.counters.spend + usageCost(usage, parameters.judge.model.pricing),
        },
      };
    }

    case 'decision': {
      // R1, DM9: a decision is paid for by the agent it was asked for, at the price the configuration states.
      const { usage, cost } = event.record;
      const used = usage.inputTokens + usage.outputTokens;
      return {
        ...next,
        counters: {
          ...next.counters,
          tokens: next.counters.tokens + used,
          spend: next.counters.spend + cost,
          decisions: next.counters.decisions + 1,
          decisionTokens: next.counters.decisionTokens + used,
          decisionSpend: next.counters.decisionSpend + cost,
        },
      };
    }

    case 'goal_set':
      return { ...next, goal: some(event.goal) };

    case 'goal_unmet':
    case 'egress_request':
    case 'egress_hook':
    case 'limit_reached':
    case 'process_killed':
    case 'sandbox_notice':
      return next;
  }
}
