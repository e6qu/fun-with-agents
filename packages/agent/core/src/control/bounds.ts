// Run bounds (R1 to R3, 26.1). The core counts from the event log and checks
// before each model call. Pure.

import type { Millis } from '../base/brand.ts';
import type { AgentParameters, BoundName } from '../domain/params.ts';
import { none, some } from '../base/result.ts';
import type { Option } from '../base/result.ts';
import type { Counters } from '../agent/state.ts';

export interface BoundHit {
  readonly bound: BoundName;
  readonly limit: number;
  readonly value: number;
}

/** The first bound that forbids another model call, if any. */
export function boundBeforeModelCall(parameters: AgentParameters, counters: Counters, now: Millis): Option<BoundHit> {
  const bounds = parameters.bounds;
  const checks: readonly BoundHit[] = [
    { bound: 'ModelTurnsPerUserTurn', limit: bounds.modelTurnsPerUserTurn, value: counters.modelTurnsThisUserTurn },
    { bound: 'ModelTurnsPerSession', limit: bounds.modelTurnsPerSession, value: counters.modelTurnsSession },
    { bound: 'WallTimePerUserTurn', limit: bounds.wallMsPerUserTurn, value: now - counters.userTurnStartedAt },
    { bound: 'WallTimePerSession', limit: bounds.wallMsPerSession, value: now - counters.sessionStartedAt },
    // What is set aside for children that have not reported counts as used: the bound covers the subtree (26.1).
    { bound: 'TokensPerSession', limit: bounds.tokensPerSession, value: counters.tokens + counters.reservedTokens },
    { bound: 'SpendPerSession', limit: bounds.spendPerSession, value: counters.spend + counters.reservedSpend },
  ];
  for (const check of checks) {
    if (check.value >= check.limit) return some(check);
  }
  if (parameters.task.kind === 'Delegated') {
    const brief = parameters.task.brief;
    const taskChecks: readonly BoundHit[] = [
      { bound: 'ModelTurnsPerSession', limit: brief.stepCap, value: counters.modelTurnsSession },
      { bound: 'TokensPerSession', limit: brief.budget.tokens, value: counters.tokens + counters.reservedTokens },
      { bound: 'SpendPerSession', limit: brief.budget.spend, value: counters.spend + counters.reservedSpend },
      { bound: 'WallTimePerSession', limit: brief.budget.wallMs, value: now - counters.sessionStartedAt },
    ];
    for (const check of taskChecks) {
      if (check.value >= check.limit) return some(check);
    }
  }
  return none;
}

/** A polling tool called more often in one user turn than its own declared bound allows (26.2). */
export function boundOnPolls(parameters: AgentParameters, polls: readonly { readonly tool: string; readonly count: number }[]): Option<BoundHit> {
  for (const entry of polls) {
    const descriptor = parameters.tools.find((tool) => tool.name === entry.tool);
    if (descriptor === undefined || descriptor.polling.kind !== 'Polling') continue;
    if (entry.count > descriptor.polling.maxPolls) return some({ bound: 'Polls', limit: descriptor.polling.maxPolls, value: entry.count });
  }
  return none;
}

/** What a delegated task may still use of its own limits: the room a brief it writes must fit in (R3). */
export interface Remaining {
  readonly tokens: number;
  readonly spend: number;
  readonly modelTurns: number;
  readonly wallMs: number;
}

export function remaining(parameters: AgentParameters, counters: Counters, now: Millis): Remaining {
  const bounds = parameters.bounds;
  const own =
    parameters.task.kind === 'Delegated'
      ? { tokens: parameters.task.brief.budget.tokens, spend: parameters.task.brief.budget.spend, modelTurns: parameters.task.brief.stepCap, wallMs: parameters.task.brief.budget.wallMs }
      : { tokens: bounds.tokensPerSession, spend: bounds.spendPerSession, modelTurns: bounds.modelTurnsPerSession, wallMs: bounds.wallMsPerSession };
  return {
    tokens: Math.min(own.tokens, bounds.tokensPerSession) - counters.tokens - counters.reservedTokens,
    spend: Math.min(own.spend, bounds.spendPerSession) - counters.spend - counters.reservedSpend,
    modelTurns: Math.min(own.modelTurns, bounds.modelTurnsPerSession) - counters.modelTurnsSession,
    wallMs: Math.min(own.wallMs, bounds.wallMsPerSession) - (now - counters.sessionStartedAt),
  };
}

export function boundOnToolCalls(parameters: AgentParameters, calls: number): Option<BoundHit> {
  const limit = parameters.bounds.toolCallsPerModelTurn;
  return calls > limit ? some({ bound: 'ToolCallsPerModelTurn', limit, value: calls }) : none;
}

/** More tool calls denied in this user turn than the bound allows: the agent is probing a gate it cannot pass, with no one to ask (R1). */
export function boundOnToolDenials(parameters: AgentParameters, counters: Counters): Option<BoundHit> {
  const limit = parameters.bounds.toolDenialsPerUserTurn;
  return counters.toolDenialsThisUserTurn > limit
    ? some({ bound: 'ToolDenialsPerUserTurn', limit, value: counters.toolDenialsThisUserTurn })
    : none;
}

export function boundOnStopDenials(parameters: AgentParameters, counters: Counters): Option<BoundHit> {
  const limit = parameters.bounds.stopDenialsPerUserTurn;
  return counters.stopDenialsThisUserTurn > limit
    ? some({ bound: 'StopDenialsPerUserTurn', limit, value: counters.stopDenialsThisUserTurn })
    : none;
}
