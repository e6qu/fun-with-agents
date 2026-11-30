// `apply`: how the agent's state evolves with each event (8.2). It decides
// nothing; every decision was made by `step` and recorded in the event.

import { EventSeq } from './brand.ts';
import type { Millis } from './brand.ts';
import type { AgentEvent } from './events.ts';
import { assistantText } from './context.ts';
import { closeRound, emptyLoopState, recordCall, recordEdit } from './loops.ts';
import { usageCost, usageTotal } from './model.ts';
import type { AgentParameters } from './params.ts';
import { hashText, payloadHash } from './payload.ts';
import { describeDenial } from './policy-types.ts';
import { callKey } from './protocol.ts';
import type { CallRef } from './protocol.ts';
import { invocationHash } from './render.ts';
import { isNonEmpty } from './result.ts';
import type { NonEmptyArray } from './result.ts';
import type { AgentState, Counters, Fingerprint, LoopState, Phase, Slot, SlotOutcome, SlotStage } from './state.ts';
import type { ToolInvocation } from './tools.ts';
import type { FileChange } from './workspace.ts';
import type { Sha256 } from './brand.ts';

export function seqOf(value: number): EventSeq {
  if (EventSeq.is(value)) return value;
  throw new Error(`not an event sequence number: ${value}`);
}

export function initialState(parameters: AgentParameters, zero: Millis): AgentState {
  return {
    seq: seqOf(0),
    phase: { kind: 'Idle' },
    hold: { kind: 'NoHold' },
    epoch: { index: 0, fromSeq: seqOf(0), summary: { kind: 'NoSummary' } },
    model: parameters.role.model,
    layer: parameters.layer,
    counters: {
      userTurns: 0,
      modelTurnsThisUserTurn: 0,
      modelTurnsSession: 0,
      tokens: 0,
      spend: 0,
      spawns: 0,
      stopDenialsThisUserTurn: 0,
      userTurnStartedAt: zero,
      sessionStartedAt: zero,
      eventsSinceCheckpoint: 0,
      reservedTokens: 0,
      reservedSpend: 0,
      filesChangedThisUserTurn: 0,
    },
    loop: emptyLoopState,
    todo: [],
    loadedTools: [],
    children: [],
    recentRounds: [],
    contextTokens: 0,
    steering: 'None',
    lastSealed: parameters.layer,
    completion: 'Open',
    lastReply: '',
    instructions: 'NotLoaded',
  };
}

// --- slots ------------------------------------------------------------------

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

// --- loop bookkeeping ----------------------------------------------------------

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

function startUserTurn(counters: Counters, at: Millis): Counters {
  return {
    ...counters,
    userTurns: counters.userTurns + 1,
    modelTurnsThisUserTurn: 0,
    stopDenialsThisUserTurn: 0,
    filesChangedThisUserTurn: 0,
    userTurnStartedAt: at,
    sessionStartedAt: counters.userTurns === 0 ? at : counters.sessionStartedAt,
  };
}

function atRest(phase: Phase): boolean {
  return phase.kind === 'Idle' || phase.kind === 'Stopped';
}

// --- apply ------------------------------------------------------------------------

export function applyEvent(parameters: AgentParameters, state: AgentState, event: AgentEvent): AgentState {
  if (event.kind === 'checkpoint') {
    // A checkpoint holds the folded state (K8), so folding may start from it.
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
        return {
          ...next,
          phase: { kind: 'Ready' },
          completion: 'Open',
          counters: startUserTurn(next.counters, event.at),
          loop: { ...state.loop, warned: [], polls: 0, roundsWithoutProgress: 0, progressThisRound: true },
        };
      }
      return event.priority === 'Interrupt' ? { ...next, steering: 'Interrupted' } : next;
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
        children = children.map((child) =>
          child.id === result.child ? { ...child, status: { kind: 'Finished', succeeded } } : child,
        );
        const record = state.children.find((child) => child.id === result.child);
        if (!succeeded && record !== undefined) loop = { ...loop, failedBriefs: [...loop.failedBriefs, record.briefHash] };
        if (record !== undefined && record.status.kind === 'Running') {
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
      if (atRest(state.phase)) {
        return {
          ...next,
          children,
          phase: { kind: 'Ready' },
          completion: 'Open',
          counters: startUserTurn(settled, event.at),
          loop: { ...loop, warned: [], polls: 0, roundsWithoutProgress: 0, progressThisRound: true },
        };
      }
      return { ...next, children, counters: settled, loop: { ...loop, progressThisRound: true } };
    }

    case 'model_call': {
      if (event.purpose === 'Summary') {
        return { ...next, phase: { kind: 'Compacting', effect: event.effect, fromSeq: event.fromSeq, switchTo: event.switchTo } };
      }
      const keep = parameters.compaction.keepRecentRounds;
      const recentRounds = keep === 0 ? [] : [...state.recentRounds, event.seq].slice(-keep);
      return {
        ...next,
        phase: { kind: 'AwaitingModel', effect: event.effect, fromSeq: event.fromSeq },
        steering: 'None',
        recentRounds,
        loop: closeRound(state.loop),
      };
    }

    case 'assistant_message': {
      const usage = event.message.usage;
      const counters: Counters = {
        ...next.counters,
        tokens: next.counters.tokens + usageTotal(usage),
        spend: next.counters.spend + usageCost(usage, state.model.pricing),
      };
      if (state.phase.kind === 'Compacting') return { ...next, counters };
      const slots: Slot[] = [];
      for (const part of event.message.parts) {
        if (part.kind === 'ToolUse') {
          slots.push({ ref: { kind: 'Model', call: part.call }, invocation: part.invocation, stage: { kind: 'Queued' } });
        }
      }
      return {
        ...next,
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
      const gate = { effect: event.effect, current: event.hook, rest: event.rest, event: event.event };
      if (event.site.kind === 'Hold') return { ...next, hold: { kind: 'Held', gate, then: event.site.then } };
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
      const denied =
        event.answer.kind !== 'Verdict' || event.answer.verdict.kind === 'Deny' ? event.hook.point === 'BeforeStop' : false;
      const counters: Counters = denied
        ? { ...next.counters, stopDenialsThisUserTurn: next.counters.stopDenialsThisUserTurn + 1 }
        : next.counters;
      if (state.hold.kind === 'Held' && state.hold.gate.effect === event.effect) {
        return { ...next, counters, hold: { kind: 'NoHold' } };
      }
      const waiting = allSlots(state).find(
        (slot) =>
          (slot.stage.kind === 'BeforeHooks' || slot.stage.kind === 'AfterHooks') && slot.stage.gate.effect === event.effect,
      );
      if (waiting === undefined) return { ...next, counters };
      const stage: SlotStage =
        waiting.stage.kind === 'AfterHooks' ? { kind: 'Done', outcome: waiting.stage.outcome } : { kind: 'Cleared' };
      return { ...next, counters, phase: setStage(state.phase, waiting.ref, stage) };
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
      const running: SlotStage = { kind: 'Running', effect: event.effect, startedAt: event.at, nested: [] };
      if (event.ref.kind === 'System') {
        const added: Slot = { ref: event.ref, invocation: event.invocation, stage: running };
        const existing = topSlots(state);
        const slots: NonEmptyArray<Slot> = isNonEmpty(existing) ? [...existing, added] : [added];
        if (event.ref.purpose === 'AcceptanceCheck') return { ...next, completion: 'Verifying', phase: { kind: 'AwaitingTools', slots } };
        return { ...next, todo, instructions: 'Loaded', phase: { kind: 'AwaitingTools', slots } };
      }
      // A re-issued run keeps the calls it already made: they are its replay journal.
      return {
        ...next,
        todo,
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
      const print = fingerprint(parameters, slot.invocation, payloadHash(event.outcome.content), event.outcome.kind === 'Succeeded');
      const loop =
        event.ref.kind === 'System'
          ? state.loop
          : recordChanges(parameters, recordCall(state.loop, parameters.loops, print, changes.length > 0), changes);
      return {
        ...next,
        loop,
        counters: { ...next.counters, filesChangedThisUserTurn: next.counters.filesChangedThisUserTurn + changes.length },
        phase: setStage(state.phase, event.ref, { kind: 'Done', outcome }),
      };
    }

    case 'tool_outcome_unknown': {
      const slot = findSlot(state, event.ref);
      if (slot === undefined) return next;
      const print = fingerprint(parameters, slot.invocation, hashText('outcome unknown'), false);
      return {
        ...next,
        loop: recordCall(state.loop, parameters.loops, print, true),
        phase: setStage(state.phase, event.ref, { kind: 'Done', outcome: { kind: 'OutcomeUnknown' } }),
      };
    }

    case 'policy_denied': {
      const slot = findSlot(state, event.ref);
      if (slot === undefined) return next;
      const print = fingerprint(parameters, slot.invocation, hashText(describeDenial(event.denial)), false);
      return {
        ...next,
        loop: recordCall(state.loop, parameters.loops, print, false),
        phase: setStage(state.phase, event.ref, { kind: 'Done', outcome: { kind: 'Denied', denial: event.denial } }),
      };
    }

    case 'loop_detected':
      return event.stage === 'Warned' ? { ...next, loop: { ...state.loop, warned: [...state.loop.warned, event.pattern] } } : next;

    case 'compaction':
      return { ...next, contextTokens: 0 };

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
      return { ...next, layer: event.layer, lastSealed: event.sealed };

    case 'stopped':
      return { ...next, phase: { kind: 'Stopped', reason: event.reason }, hold: { kind: 'NoHold' }, steering: 'None', completion: 'Open' };

    case 'egress_request':
    case 'limit_reached':
    case 'mail_out':
    case 'process_killed':
    case 'error':
      return next;
  }
}

/**
 * The events the imperative shell appends when the core itself cannot: a fault
 * inside `step` (K6) or recovery failing repeatedly at one log position (K7).
 * Nothing is decided here; the two reasons are the only inputs.
 */
export function haltEvents(
  state: AgentState,
  at: Millis,
  reason: { readonly kind: 'CoreFault'; readonly detail: string } | { readonly kind: 'RecoveryFailed'; readonly detail: string },
): readonly AgentEvent[] {
  return [{ kind: 'stopped', seq: state.seq, at, reason }];
}
