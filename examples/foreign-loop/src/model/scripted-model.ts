// The model, as a script. Each `CallModel` effect is answered by the next turn
// of the script, given the request the core asked for. An effect asked again
// under the same id (after a restart, 8.5) gets the answer it got the first
// time: the id is the idempotency key, and a vendor that honours one does the same.

import { TokenCount } from '@fwa/core';
import type { AssistantMessage, AssistantPart, EffectId, ModelRequest } from '@fwa/core';
import { must } from '../parameters/parameters.ts';

/** One turn of the script: what the model says, given what it was sent. */
export type ScriptedTurn = (request: ModelRequest) => readonly AssistantPart[];

export class ScriptedModel {
  private readonly turns: readonly ScriptedTurn[];
  private readonly given = new Map<EffectId, AssistantMessage>();
  /** Every call, in order, repeats included: what a test reads to see a call was asked again. */
  readonly calls: EffectId[] = [];

  constructor(turns: readonly ScriptedTurn[]) {
    this.turns = turns;
  }

  /** The answer to the call `effect`, or a reason there is none: the script has no turn left. */
  answer(effect: EffectId, request: ModelRequest): { readonly kind: 'Answered'; readonly message: AssistantMessage } | { readonly kind: 'Exhausted' } {
    this.calls.push(effect);
    const earlier = this.given.get(effect);
    if (earlier !== undefined) return { kind: 'Answered', message: earlier };
    const turn = this.turns[this.given.size];
    if (turn === undefined) return { kind: 'Exhausted' };
    const parts = turn(request);
    const message: AssistantMessage = {
      parts,
      stop: parts.some((part) => part.kind === 'ToolUse') ? { kind: 'ToolUse' } : { kind: 'EndTurn' },
      usage: { input: must(TokenCount.parse(request.items.length)), output: must(TokenCount.parse(parts.length)), cacheRead: must(TokenCount.parse(0)), cacheWrite: must(TokenCount.parse(0)) },
    };
    this.given.set(effect, message);
    return { kind: 'Answered', message };
  }
}
