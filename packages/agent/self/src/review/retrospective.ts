// The session retrospective (17.4): what the logs of finished work show about
// errors and waste, found mechanically. The result is a digest the agent can
// read, and improvement candidates that are recorded without anyone asking.

import { hashText, invocationHash, none } from '@fwa/core';
import type { ActorId, AgentEvent, Identity, Millis } from '@fwa/core';
import { deferred, fields, integer, list, string, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { AUTOMATIC_PREFIX } from './records.ts';
import type { ImprovementRecord } from './records.ts';

export interface Conversation {
  readonly agent: ActorId;
  readonly events: readonly AgentEvent[];
}

export interface Noted {
  readonly agent: ActorId;
  readonly seq: number;
  readonly what: string;
}

export interface RepeatedCall {
  readonly agent: ActorId;
  readonly tool: string;
  readonly times: number;
  /** The sequence number of the first of the identical calls. */
  readonly firstSeq: number;
}

export interface Retrospective {
  readonly conversations: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly errors: readonly Noted[];
  readonly failedTools: readonly Noted[];
  readonly denied: readonly Noted[];
  readonly limits: readonly Noted[];
  readonly loops: readonly Noted[];
  /** The same tool called with the same arguments at least `REPEAT_THRESHOLD` times in one conversation. */
  readonly repeatedCalls: readonly RepeatedCall[];
}

const noted: Codec<Noted> = fields<Noted>({ agent: wire.actorId, seq: integer, what: string });

// Built at the first retrospective, not when the session opens (3.8).
export const retrospectiveCodec: Codec<Retrospective> = deferred(() =>
  fields<Retrospective>({
    conversations: integer,
    modelCalls: integer,
    toolCalls: integer,
    errors: list(noted),
    failedTools: list(noted),
    denied: list(noted),
    limits: list(noted),
    loops: list(noted),
    repeatedCalls: list(fields<RepeatedCall>({ agent: wire.actorId, tool: string, times: integer, firstSeq: integer })),
  }),
);

/** Fewer identical calls than this are ordinary: a file is read, changed and read again. */
export const REPEAT_THRESHOLD = 3;

export function retrospect(conversations: readonly Conversation[]): Retrospective {
  let modelCalls = 0;
  let toolCalls = 0;
  const errors: Noted[] = [];
  const failedTools: Noted[] = [];
  const denied: Noted[] = [];
  const limits: Noted[] = [];
  const loops: Noted[] = [];
  const repeatedCalls: RepeatedCall[] = [];
  for (const { agent, events } of conversations) {
    const calls = new Map<string, { tool: string; times: number; firstSeq: number }>();
    for (const event of events) {
      switch (event.kind) {
        case 'model_call':
          modelCalls += 1;
          break;
        case 'tool_call': {
          toolCalls += 1;
          const key = invocationHash(event.invocation);
          const known = calls.get(key);
          calls.set(key, known === undefined ? { tool: event.invocation.tool, times: 1, firstSeq: event.seq } : { ...known, times: known.times + 1 });
          break;
        }
        case 'tool_result':
          if (event.outcome.kind === 'Failed') failedTools.push({ agent, seq: event.seq, what: 'a tool call failed' });
          break;
        case 'policy_denied':
          denied.push({ agent, seq: event.seq, what: event.denial.kind });
          break;
        case 'limit_reached':
          limits.push({ agent, seq: event.seq, what: event.bound });
          break;
        case 'loop_detected':
          loops.push({ agent, seq: event.seq, what: `${event.pattern} ${event.stage}` });
          break;
        case 'error':
          errors.push({ agent, seq: event.seq, what: event.error.kind });
          break;
        default:
          break;
      }
    }
    for (const call of calls.values()) {
      if (call.times >= REPEAT_THRESHOLD) repeatedCalls.push({ agent, tool: call.tool, times: call.times, firstSeq: call.firstSeq });
    }
  }
  return { conversations: conversations.length, modelCalls, toolCalls, errors, failedTools, denied, limits, loops, repeatedCalls };
}

function candidate(identity: Identity, at: Millis, what: string, summary: string, rationale: string, evidence: string): ImprovementRecord {
  const observed = (value: string): { readonly value: string; readonly origin: 'agent_observed' } => ({ value, origin: 'agent_observed' });
  return {
    kind: 'Improvement',
    // Automatic, so the limit on automatic records applies; named by what was seen, so a repeat is a count.
    id: `${AUTOMATIC_PREFIX}waste-${hashText(what).slice(0, 16)}`,
    at,
    cause: 'retrospective',
    summary: observed(summary),
    rationale: observed(rationale),
    component: observed('agent'),
    evidence: observed(evidence),
    suggestedDiff: none,
    build: identity,
  };
}

/** The improvement candidates a retrospective records by itself: waste the logs show without interpretation. */
export function retrospectiveCandidates(identity: Identity, at: Millis, found: Retrospective): readonly ImprovementRecord[] {
  const out: ImprovementRecord[] = [];
  for (const repeat of found.repeatedCalls) {
    out.push(
      candidate(
        identity,
        at,
        `repeat ${repeat.tool}`,
        `${repeat.tool} was called repeatedly with the same arguments`,
        'An identical call returns what the first returned; the repeats cost steps and context.',
        `${repeat.agent}: ${String(repeat.times)} identical calls, the first at event ${String(repeat.firstSeq)}`,
      ),
    );
  }
  for (const loop of found.loops) {
    out.push(candidate(identity, at, `loop ${loop.what}`, `a loop was detected: ${loop.what}`, 'The agent repeated itself until the loop detector intervened.', `${loop.agent}: event ${String(loop.seq)}`));
  }
  for (const limit of found.limits) {
    out.push(candidate(identity, at, `limit ${limit.what}`, `the bound ${limit.what} was reached`, 'Work that ends at a bound may have been planned too large or spent steps on waste.', `${limit.agent}: event ${String(limit.seq)}`));
  }
  return out;
}
