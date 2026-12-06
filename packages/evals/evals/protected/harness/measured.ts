// What a run used, as the harness measures it (17.2, W3 of
// docs/SECURITY-REVIEW.md). Tokens and money are counted at the harness's relay,
// which every model call of the run passes through, and the run's time by the
// harness's own clock. None of it is read from the session log, which the
// candidate's own code writes: a candidate could put any number there, and one
// that encodes a held-out prompt would reach the agent with its verdict.

import { decisionCost, none, some, usageCost } from '@fwa/core';
import type { DecisionPricing, DecisionUsage, MicroUsd, Millis, ModelPricing, ModelUsage, Option } from '@fwa/core';
import type { Config } from '@fwa/runtime';
import { NO_USAGE, addUsage, microUsd } from '../pure/index.ts';
import type { RunMeasures } from '../pure/index.ts';

/** What a run's decision requests used (27.3), counted where they passed. */
export interface DecisionsMeasured {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly spend: MicroUsd;
}

/** What a run's model calls used, counted where they were answered, and its decision requests apart. */
export interface Measured {
  readonly usage: ModelUsage;
  readonly spend: MicroUsd;
  readonly decisions: DecisionsMeasured;
}

/** A running count of what a run's calls used. Each call is priced on its own and rounded up, as the session prices its own. */
export interface Tally {
  readonly add: (usage: ModelUsage, pricing: ModelPricing) => void;
  /** One decision request, priced as its service is configured (27.3). */
  readonly addDecision: (usage: DecisionUsage, pricing: DecisionPricing) => void;
  readonly read: () => Measured;
}

export function tally(): Tally {
  let usage = NO_USAGE;
  let spend = 0;
  let decisions = { calls: 0, inputTokens: 0, outputTokens: 0, spend: 0 };
  return {
    add: (used, pricing) => {
      usage = addUsage(usage, used);
      spend += usageCost(used, pricing);
    },
    addDecision: (used, pricing) => {
      decisions = {
        calls: decisions.calls + 1,
        inputTokens: decisions.inputTokens + used.inputTokens,
        outputTokens: decisions.outputTokens + used.outputTokens,
        spend: decisions.spend + decisionCost(used, pricing),
      };
    },
    read: () => ({ usage, spend: microUsd(spend), decisions: { ...decisions, spend: microUsd(decisions.spend) } }),
  };
}

/**
 * The prices of a model, from the evaluation's own configuration: the root
 * role's model first, then the others in the catalogue's order. The prices a
 * request carries are the agent's process's to write and are not believed.
 */
export function priceOf(config: Config, provider: string, model: string): Option<ModelPricing> {
  const roles = [...config.roles.filter((role) => role.name === config.rootRole), ...config.roles.filter((role) => role.name !== config.rootRole)];
  const found = roles.find((role) => role.model.provider === provider && role.model.model === model);
  return found === undefined ? none : some(found.model.pricing);
}

/** What the harness measured of one run: its calls, and its time by the harness's clock. */
export interface RunMeasured extends Measured {
  readonly wallMs: Millis;
}

/**
 * A run's measures for its record and its graders: tokens, money and time as
 * the harness measured them. The counts of turns and tool calls, the bounds
 * reached and how the run stopped are still read from the session log; they
 * are for people and for the graders, and the agent's verdict gives none of
 * them (W3).
 */
export function withMeasured(fromLog: RunMeasures, measured: RunMeasured): RunMeasures {
  return { ...fromLog, usage: measured.usage, spend: measured.spend, wallMs: measured.wallMs, decisions: { ...fromLog.decisions, ...measured.decisions } };
}
