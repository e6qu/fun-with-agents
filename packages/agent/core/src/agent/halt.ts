// What the imperative shell commits for an agent whose core cannot decide any
// more: a fault inside `step` (K6), or recovery failing again and again at one
// log position (K7). The halt is decided here, from the state as far as the log
// rebuilt it, so that the reports of the agent's end are effects in its outbox:
// committed with the halt, and delivered however the process ends after it.

import type { Decision } from './actor.ts';
import { EffectId } from '../base/brand.ts';
import type { ActorId, Millis } from '../base/brand.ts';
import type { AgentEvent } from './events.ts';
import type { Effect } from './protocol.ts';
import type { AgentParameters } from '../domain/params.ts';
import type { AgentState } from './state.ts';
import { seqOf } from './agent-apply.ts';

export type HaltCause = { readonly kind: 'CoreFault'; readonly detail: string } | { readonly kind: 'RecoveryFailed'; readonly detail: string };

/**
 * A child the shell started for a halted actor that its state does not record:
 * after K7 the state is only what the readable part of the log rebuilt, and a
 * child spawned after the first unreadable event is not in it. Its share is
 * what the spawner set aside for it.
 */
export interface UnrecordedChild {
  readonly id: ActorId;
  readonly tokens: number;
  readonly spend: number;
}

/**
 * The agent stops with the cause as its reason. The directory records the end;
 * children still running are cancelled, since nothing would act on what they
 * report; a delegated agent's parent is told it failed, so nothing waits on it
 * forever. What it had set aside for children counts as used, as when it stops
 * by itself. Children its state does not record are cancelled too, and their
 * shares count as used. `next` is the log's next sequence number.
 */
export function agentHalt(parameters: AgentParameters, state: AgentState, next: number, at: Millis, cause: HaltCause, unrecorded: readonly UnrecordedChild[]): Decision<AgentEvent, Effect> {
  const seq = seqOf(next);
  const delivery = parameters.deadlines.delivery;
  const detached = (tag: string, body: Effect['body']): Effect => {
    const id = `${parameters.self}#${seq}:${tag}`;
    if (!EffectId.is(id)) throw new Error(`cannot form an effect id from "${id}"`);
    return { id, mode: 'Detached', deadlineMs: delivery, body };
  };
  const effects: Effect[] = [detached('state', { kind: 'RecordLink', record: { kind: 'State', id: parameters.self, state: cause.kind, at } })];
  const live = state.children.filter((child) => child.status.kind === 'Running' || child.status.kind === 'Cancelling').map((child) => child.id);
  [...live, ...unrecorded.map((child) => child.id)].forEach((child, index) => effects.push(detached(`cancel${index}`, { kind: 'SendMail', to: child, body: { kind: 'Cancel' } })));
  if (parameters.task.kind === 'Delegated') {
    const c = state.counters;
    const unrecordedTokens = unrecorded.reduce((sum, child) => sum + child.tokens, 0);
    const unrecordedSpend = unrecorded.reduce((sum, child) => sum + child.spend, 0);
    effects.push(
      detached('mail', {
        kind: 'SendMail',
        to: parameters.task.parent,
        body: {
          kind: 'TaskResult',
          result: {
            child: parameters.self,
            outcome: { kind: 'Failed', reason: `the agent was halted: ${cause.detail}` },
            layer: state.layer,
            base: parameters.layer,
            tokens: c.tokens + c.reservedTokens + unrecordedTokens,
            spend: c.spend + c.reservedSpend + unrecordedSpend,
          },
        },
      }),
    );
  }
  return { events: [{ kind: 'stopped', seq, at, reason: cause }], effects };
}
