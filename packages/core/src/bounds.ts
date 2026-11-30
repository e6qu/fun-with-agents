// Run bounds (R1 to R3, 26.1). The core counts from the event log and checks
// before each model call. Pure.

import type { Millis } from './brand.ts';
import type { AgentParameters, BoundName } from './params.ts';
import { none, some } from './result.ts';
import type { Option } from './result.ts';
import type { Counters } from './state.ts';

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
    { bound: 'TokensPerSession', limit: bounds.tokensPerSession, value: counters.tokens },
    { bound: 'SpendPerSession', limit: bounds.spendPerSession, value: counters.spend },
  ];
  for (const check of checks) {
    if (check.value >= check.limit) return some(check);
  }
  if (parameters.task.kind === 'Delegated') {
    const brief = parameters.task.brief;
    const taskChecks: readonly BoundHit[] = [
      { bound: 'ModelTurnsPerSession', limit: brief.stepCap, value: counters.modelTurnsSession },
      { bound: 'TokensPerSession', limit: brief.budget.tokens, value: counters.tokens },
      { bound: 'SpendPerSession', limit: brief.budget.spend, value: counters.spend },
      { bound: 'WallTimePerSession', limit: brief.budget.wallMs, value: now - counters.sessionStartedAt },
    ];
    for (const check of taskChecks) {
      if (check.value >= check.limit) return some(check);
    }
  }
  return none;
}

export function boundOnToolCalls(parameters: AgentParameters, calls: number): Option<BoundHit> {
  const limit = parameters.bounds.toolCallsPerModelTurn;
  return calls > limit ? some({ bound: 'ToolCallsPerModelTurn', limit, value: calls }) : none;
}

export function boundOnStopDenials(parameters: AgentParameters, counters: Counters): Option<BoundHit> {
  const limit = parameters.bounds.stopDenialsPerUserTurn;
  return counters.stopDenialsThisUserTurn > limit
    ? some({ bound: 'StopDenialsPerUserTurn', limit, value: counters.stopDenialsThisUserTurn })
    : none;
}
