// Builders for the tests of the pure self-improvement logic. Values in, values out.

import { ActorId, EffectId, EventSeq, HookName, Millis } from '@fwa/core';
import type { AgentEvent, Identity } from '@fwa/core';

export function actor(text: string): ActorId {
  if (ActorId.is(text)) return text;
  throw new Error(`not an actor id: ${text}`);
}

export function millis(value: number): Millis {
  if (Millis.is(value)) return value;
  throw new Error(`not a time: ${String(value)}`);
}

export function seq(value: number): EventSeq {
  if (EventSeq.is(value)) return value;
  throw new Error(`not a sequence number: ${String(value)}`);
}

export function effect(text: string): EffectId {
  if (EffectId.is(text)) return text;
  throw new Error(`not an effect id: ${text}`);
}

export function hookName(text: string): HookName {
  if (HookName.is(text)) return text;
  throw new Error(`not a hook name: ${text}`);
}

export const IDENTITY: Identity = { name: 'fun-with-agents', version: '0.1.0', commit: 'a'.repeat(40), host: 'node' };

/** An `error` event for a hook that failed: the smallest error with a name of its own. */
export function hookFailed(at: number, hook: string): AgentEvent {
  return { kind: 'error', seq: seq(at), at: millis(at), error: { kind: 'HookFailed', hook: hookName(hook), detail: 'it threw' } };
}

export function processKilled(at: number, detail: string): AgentEvent {
  return { kind: 'process_killed', seq: seq(at), at: millis(at), execution: effect(`main#${String(at)}`), detail };
}
