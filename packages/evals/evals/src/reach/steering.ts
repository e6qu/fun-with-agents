// A model that is a program: the study's driver decides each tool call from
// the results of the last, the way an agent would, and the session runs it as
// it runs a model's: through policy, hooks, the egress proxy and the realm.
// No vendor is reached. The driver calls `call` for a step and gets the tool's
// result as the model would read it; `finish` ends the user turn.

import { CallId, TokenCount, ok, jsonPayload, utf8Decode } from '@fwa/core';
import type { AssistantMessage, AssistantPart, ModelRequest, ProviderName, Result, ModelFailure } from '@fwa/core';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';
import { SCRIPTED_SUMMARY, PASSING_JUDGE } from '../scripted/scripted.ts';

/** A tool's result as the model reads it. */
export interface StepResult {
  readonly status: 'Ok' | 'Error';
  readonly text: string;
}

interface Held {
  readonly request: ModelRequest;
  readonly context: ModelCallContext;
  readonly answer: (message: AssistantMessage) => void;
}

function tokens(value: number): TokenCount {
  if (TokenCount.is(value)) return value;
  throw new Error(`not a token count: ${value}`);
}

function message(parts: readonly AssistantPart[], calls: number): AssistantMessage {
  return {
    parts,
    stop: calls > 0 ? { kind: 'ToolUse' } : { kind: 'EndTurn' },
    // Small and constant, so that compaction never starts: the study measures the sandbox, not the context.
    usage: { input: tokens(100), output: tokens(10), cacheRead: tokens(0), cacheWrite: tokens(0) },
  };
}

/** Thrown by `call` and `finish` when the turn ended without asking the model again (a bound or a loop check stopped it). */
export class TurnStopped extends Error {}

export class Steering {
  readonly provider: ModelProvider;
  #held: Held | undefined;
  #waiting: ((held: Held) => void) | undefined;
  #calls = 0;
  #stopped: () => boolean = () => false;
  /** Whether a model call has come yet: before the first, the agent is stopped because it has not started. */
  #started = false;

  constructor(name: ProviderName) {
    this.provider = {
      name,
      call: (request, context) => this.#answer(request, context),
    };
  }

  #answer(request: ModelRequest, context: ModelCallContext): Promise<Result<AssistantMessage, ModelFailure>> {
    if (request.purpose === 'Summary') return Promise.resolve(ok(message([{ kind: 'Text', text: SCRIPTED_SUMMARY }], 0)));
    if (request.purpose === 'Judge') return Promise.resolve(ok(message([{ kind: 'Text', text: PASSING_JUDGE }], 0)));
    this.#started = true;
    return new Promise((resolve) => {
      const held: Held = { request, context, answer: (answer) => resolve(ok(answer)) };
      const waiting = this.#waiting;
      if (waiting !== undefined) {
        this.#waiting = undefined;
        waiting(held);
      } else this.#held = held;
    });
  }

  /** Tells the steering how to see that the agent stopped, so that a step does not wait for a model call that will not come. */
  watch(stopped: () => boolean): void {
    this.#stopped = stopped;
  }

  /** The model call the session is waiting on, once it comes. */
  #next(): Promise<Held> {
    const held = this.#held;
    if (held !== undefined) {
      this.#held = undefined;
      return Promise.resolve(held);
    }
    if (this.#waiting !== undefined) throw new Error('steering: two steps at once');
    return new Promise((resolve, reject) => {
      // The agent is running while the tool runs; it stops for good only when a check ends the turn.
      let idle = 0;
      const timer = setInterval(() => {
        idle = this.#started && this.#stopped() ? idle + 1 : 0;
        if (idle < 3) return;
        clearInterval(timer);
        this.#waiting = undefined;
        reject(new TurnStopped('the turn ended before the model was asked again'));
      }, 500);
      this.#waiting = (held) => {
        clearInterval(timer);
        resolve(held);
      };
    });
  }

  /** Calls one tool and returns its result, or why there is none: the turn ended before the result came back. */
  async call(tool: string, args: object): Promise<StepResult> {
    const held = await this.#next();
    const id = CallId.parse(`reach${++this.#calls}`);
    if (!id.ok) throw new Error('steering: a call id did not parse');
    const payload = jsonPayload(JSON.stringify(args));
    held.answer(message([{ kind: 'ToolUse', call: id.value, name: tool, args: payload, invocation: held.context.parseToolCall(tool, payload) }], 1));
    const after = await this.#next();
    // Kept for the next step: the session waits on this call for the model's next move.
    this.#held = after;
    for (const item of after.request.items) {
      if (item.kind !== 'ToolResults') continue;
      for (const result of item.results) {
        if (result.call !== id.value) continue;
        const decoded = utf8Decode(result.content.bytes);
        return { status: result.status, text: decoded.kind === 'Text' ? decoded.text : `[${result.content.bytes.length} bytes that are not text]` };
      }
    }
    throw new Error(`steering: the request after ${tool} holds no result for it`);
  }

  /** Ends the user turn with a final answer. */
  async finish(text: string): Promise<void> {
    const held = await this.#next();
    // The next turn's first model call may take a moment to come; the agent is idle until then.
    this.#started = false;
    held.answer(message([{ kind: 'Text', text }], 0));
  }
}
