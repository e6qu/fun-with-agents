// Replays one regression case on this revision's core and prints what the core
// did (17.1): fold the recorded log, apply the reproducing message, and report
// the kinds of the events it produced, or the fault. It decides nothing: the
// harness holds what was expected and is the one that says passed or failed.
//
// usage: <runtime> replay-driver.ts <request file>
// It prints one line, a `ReplayReply`, and exits 0 whenever it could print one.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { CONFIGURED_DECISIONS, Millis, SessionId, fold, makeAgent } from '@fwa/core';
import type { AgentEvent } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { nodeToolRegistry } from '@fwa/host-node';
import { DIRECTORY, actorSpec, agentParameters, describeConfigError, parseConfig } from '@fwa/runtime';
import { replayReply, replayRequest } from './driver-request.ts';
import type { ReplayReply, ReplayRequest } from './driver-request.ts';

function replayed(request: ReplayRequest): ReplayReply {
  const unreplayable = (detail: string): ReplayReply => ({ kind: 'NotReplayable', detail });
  const config = parseConfig(request.configText, nodeToolRegistry().descriptors);
  if (!config.ok) return unreplayable(describeConfigError(config.error));
  const spec = parseJson(actorSpec, request.spec);
  if (!spec.ok) return unreplayable(`the stored spec does not parse at ${spec.error.path}`);
  // A child's core is narrowed from its parent's and its brief; only the root's can be rebuilt from configuration alone.
  if (spec.value.kind !== 'Root') return unreplayable(`the case is of a ${spec.value.kind} actor; only the root agent's cases can be replayed`);
  const role = config.value.roles.find((candidate) => candidate.name === config.value.rootRole);
  const session = SessionId.parse('regression');
  if (role === undefined || !session.ok) return unreplayable('the configuration has no root role');

  const events: AgentEvent[] = [];
  // A case records no wire version: its text is taken as the oldest and upgraded (X16).
  for (const [index, body] of request.events.entries()) {
    const event = parseJson(wire.agentEvent, wire.upgradedEventText(body, wire.OLDEST_WIRE_VERSION));
    if (!event.ok) return unreplayable(`recorded event ${index} does not parse at ${event.error.path}`);
    events.push(event.value);
  }
  const message = parseJson(wire.agentMessage, wire.upgradedMessageText(request.message, wire.OLDEST_WIRE_VERSION));
  if (!message.ok) return unreplayable(`the reproducing message does not parse at ${message.error.path}`);
  const zero = Millis.parse(events[0]?.at ?? 0);
  if (!zero.ok) return unreplayable('the recorded log does not start at a time');

  const actor = makeAgent(
    agentParameters(config.value, nodeToolRegistry().descriptors, { identity: request.identity, session: session.value, self: request.actor, directory: DIRECTORY, task: { kind: 'Root' }, role, layer: spec.value.layer, decisionSettings: CONFIGURED_DECISIONS }),
    zero.value,
  );
  try {
    const state = fold(actor.apply, actor.initial, events);
    const decision = actor.step(state, message.value);
    // Applying the new events is part of the case: a fault in `apply` is a fault of the core too.
    fold(actor.apply, state, decision.events);
    return { kind: 'Replayed', events: decision.events.map((event) => event.kind) };
  } catch (cause) {
    return { kind: 'Faulted', detail: cause instanceof Error ? cause.message : 'the core threw a value that is not an error' };
  }
}

const [requestFile] = process.argv.slice(2);
if (requestFile === undefined) throw new Error('usage: replay-driver <request file>');
const parsed = parseJson(replayRequest, readFileSync(requestFile, 'utf8'));
if (!parsed.ok) throw new Error(`the replay request does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
process.stdout.write(`${replayReply.encode(replayed(parsed.value))}\n`);
