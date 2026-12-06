// Egress usage rebuilt from the logs (E9, K9): requests, bytes and spend are
// states in the event log, so a session that is reopened continues against the
// same budgets instead of starting them again from zero. Each is counted as
// the session counted it when it was used: a request against the role the
// proxy charged, a model's answer at the price of the model that was called.

import { usageCost } from '@fwa/core';
import { decisionService } from '../config/decisions-config.ts';
import type { AgentEvent, EgressUsage, ModelRef, ModelUsage, RoleDefinition, RoleName } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { addUsage, usageOfRecord, ZERO_USAGE } from '@fwa/egress';
import { actorSpec } from './actor-spec.ts';
import type { Config } from '../config/config.ts';
import type { Store } from '@fwa/ports';

export interface RecordedUsage {
  readonly session: EgressUsage;
  readonly perRole: readonly { readonly role: RoleName; readonly usage: EgressUsage }[];
}

/** The events that hold something charged against a budget, and `model_call`, which says what a model's answer is priced at. */
const COUNTED = new Set(['egress_request', 'model_call', 'assistant_message', 'judge_message', 'error', 'decision']);

export function recordedUsage(store: Store, config: Config): RecordedUsage {
  const perRole = new Map<RoleName, EgressUsage>();
  let total: EgressUsage = ZERO_USAGE;
  const charge = (role: RoleName, used: EgressUsage): void => {
    perRole.set(role, addUsage(perRole.get(role) ?? ZERO_USAGE, used));
    total = addUsage(total, used);
  };
  const spent = (amount: number): EgressUsage => ({ requests: 0, bytes: 0, spend: amount });
  const definition = (role: RoleName, why: string): RoleDefinition => {
    const found = config.roles.find((candidate) => candidate.name === role);
    if (found === undefined) throw new Error(`${why}: role "${role}" is not in the role catalogue, so what it used cannot be counted`);
    return found;
  };

  for (const record of store.listActors()) {
    if (record.kind !== 'Agent') continue;
    const spec = parseJson(actorSpec, record.spec);
    if (!spec.ok) throw new Error(`actor "${record.id}": its stored spec does not parse at ${spec.error.path}`);
    const role = definition(spec.value.kind === 'Child' ? spec.value.brief.role.role : config.rootRole, `actor "${record.id}"`).name;
    /** The model each model call of this agent was sent to, by effect: its answer is priced at that model's rates. */
    const called = new Map<string, ModelRef>();
    const calledFor = (effect: string, seq: number): ModelRef => {
      const model = called.get(effect);
      if (model === undefined) throw new Error(`log of ${record.id}: event ${seq} answers model call ${effect}, which is not in the log`);
      return model;
    };
    for (const stored of store.readEvents(record.id, 0, Number.MAX_SAFE_INTEGER)) {
      if (!COUNTED.has(stored.kind)) continue;
      const parsed = parseJson(wire.agentEvent, wire.upgradedEventText(stored.body, stored.version));
      if (!parsed.ok) throw new Error(`log of ${record.id}: event ${stored.seq} does not parse at ${parsed.error.path}`);
      const event = parsed.value;
      switch (event.kind) {
        case 'egress_request':
          // The role the proxy charged: the agent's, a judge's, or the decision service's (27.2).
          charge(event.record.role, usageOfRecord(event.record));
          break;
        case 'model_call':
          called.set(event.effect, event.model);
          break;
        case 'assistant_message':
          charge(role, spent(usageCost(event.message.usage, calledFor(event.effect, event.seq).pricing)));
          break;
        case 'error':
          // R1: an answer that came too late was discarded, and was paid for.
          if (event.error.kind === 'LateModelAnswer') charge(role, spent(usageCost(event.error.usage, calledFor(event.error.effect, event.seq).pricing)));
          break;
        case 'judge_message': {
          // MA12: the judge is asked as its own role, at its own model's rates.
          const judge = definition(config.acceptanceJudge.role, 'acceptanceJudge.role');
          charge(judge.name, spent(usageCost(event.message.usage, judge.model.pricing)));
          break;
        }
        case 'decision': {
          // DM9: a decision's cost is in its record, at the price configured when it was asked.
          const cost = spent(event.record.cost);
          const service = decisionService(config.decisions, event.record.service);
          if (service !== undefined) charge(service.role, cost);
          else total = addUsage(total, cost);
          break;
        }
        default:
          break;
      }
    }
  }
  return { session: total, perRole: [...perRole.entries()].map(([role, usage]) => ({ role, usage })) };
}

/** The tokens an agent's model calls used and what they cost, as its log records them. */
export interface ModelSpend {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** Millionths of a dollar, at the price of the model each call was sent to. */
  readonly cost: number;
}

export const NO_MODEL_SPEND: ModelSpend = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

export function addSpend(a: ModelSpend, b: ModelSpend): ModelSpend {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, cost: a.cost + b.cost };
}

/**
 * What the model calls in `events`, one agent's log in order, used: each
 * answer at the price of the model its call was sent to, as `recordedUsage`
 * counts it, and an answer that came too late as well, since it was paid for
 * (R1). A judge's answers are the judge role's, and are not here.
 */
export function modelSpend(events: readonly AgentEvent[]): ModelSpend {
  const called = new Map<string, ModelRef>();
  let spend = NO_MODEL_SPEND;
  const add = (usage: ModelUsage, effect: string, seq: number): void => {
    const model = called.get(effect);
    if (model === undefined) throw new Error(`event ${seq} answers model call ${effect}, which is not in the log`);
    spend = addSpend(spend, { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, cost: usageCost(usage, model.pricing) });
  };
  for (const event of events) {
    if (event.kind === 'model_call') called.set(event.effect, event.model);
    else if (event.kind === 'assistant_message') add(event.message.usage, event.effect, event.seq);
    else if (event.kind === 'error' && event.error.kind === 'LateModelAnswer') add(event.error.usage, event.error.effect, event.seq);
  }
  return spend;
}
