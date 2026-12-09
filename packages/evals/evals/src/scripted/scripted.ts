// A scripted model (O6, design 13): replies come from a fixed script, so a
// session is deterministic and needs no network. The reply is chosen by how
// many assistant messages the request already holds, so the script continues
// correctly after a restart.

import { CallId, TokenCount, err, jsonPayload, ok } from '@fwa/core';
import type { AssistantMessage, AssistantPart, ModelRequest, ProviderName } from '@fwa/core';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';

export type ScriptedPart = { readonly say: string } | { readonly call: string; readonly tool: string; readonly args: string };

export interface ScriptedReply {
  readonly parts: readonly ScriptedPart[];
  /** Context size to report, so compaction can be exercised. */
  readonly inputTokens: number;
}

export function reply(...parts: ScriptedPart[]): ScriptedReply {
  return { parts, inputTokens: 100 };
}

/** A script read from a file: a list of replies. Its replies are not checked; a wrong one fails when it is played. */
export function isScript(value: unknown): value is ScriptedReply[] {
  return Array.isArray(value);
}

/** A script read from a file: lists of replies by agent. */
export function isScriptsByAgent(value: unknown): value is { readonly [agent: string]: ScriptedReply[] } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isScript);
}

export const say = (text: string): ScriptedPart => ({ say: text });
export const call = (id: string, tool: string, args: object): ScriptedPart => ({ call: id, tool, args: JSON.stringify(args) });

function tokens(value: number): TokenCount {
  if (TokenCount.is(value)) return value;
  throw new Error(`not a token count: ${value}`);
}

export interface Scripted {
  readonly provider: ModelProvider;
  /** Every request the provider received, in order. */
  readonly requests: ModelRequest[];
}

/** The note context assembly puts first in an epoch that follows a compaction. */
const COMPACTED = 'Earlier history was compacted.';
/** The same, after a handoff. */
const HANDED_OFF = 'Earlier work was handed off';

/** What the scripted judge answers when it is told nothing else. */
export const PASSING_JUDGE = 'VERDICT: PASS\nThe scripted judge passes whatever it is shown.';
/** The summary a scripted model writes when the context is compacted. */
export const SCRIPTED_SUMMARY = 'Goal: scripted. Decisions: none. Files touched: none. Open work: none. State: none.';
/** The token counts a scripted model reports for a judgment and for a summary, and the output of every turn. */
export const SCRIPTED_USAGE = { judge: { input: 40, output: 10 }, summary: { input: 50, output: 20 }, turnOutput: 10 } as const;

/** Where a request stands in a script: how many replies it already holds, and whether its context was compacted. */
export interface ScriptPosition {
  readonly turn: number;
  readonly compacted: boolean;
}

/** The position of a request. The count of assistant messages starts again after a compaction, so the replies do too. */
export function positionOf(request: ModelRequest): ScriptPosition {
  return {
    turn: request.items.filter((item) => item.kind === 'Assistant').length,
    compacted: request.items.some((item) => item.kind === 'Note' && (item.text.startsWith(COMPACTED) || item.text.startsWith(HANDED_OFF))),
  };
}

/** The agent a request is for, as its system prompt names it, for scripts by agent. */
export function agentNamedIn(system: string): string | undefined {
  const match = /running on the \S+ host as agent "([^"]+)"/.exec(system);
  return match === null ? undefined : match[1];
}

/** The reply a script gives at a position, or why it has none. */
export function replyAt(
  script: readonly ScriptedReply[],
  afterCompaction: readonly ScriptedReply[],
  position: ScriptPosition,
): { readonly ok: true; readonly value: ScriptedReply } | { readonly ok: false; readonly error: string } {
  const scripted = (position.compacted ? afterCompaction : script)[position.turn];
  return scripted === undefined ? { ok: false, error: `the script has no reply number ${position.turn + 1}` } : { ok: true, value: scripted };
}

/** A scripted reply as the model's message: text is streamed as it is said, and each call is parsed by the session. */
export function assistantMessage(parts: readonly ScriptedPart[], usage: { readonly input: number; readonly output: number }, context: ModelCallContext): AssistantMessage {
  const said: AssistantPart[] = [];
  let calls = 0;
  for (const part of parts) {
    if ('say' in part) {
      context.onDelta(part.say);
      said.push({ kind: 'Text', text: part.say });
    } else {
      const id = CallId.parse(part.call);
      if (!id.ok) throw new Error(`script: bad call id ${part.call}`);
      const args = jsonPayload(part.args);
      said.push({ kind: 'ToolUse', call: id.value, name: part.tool, args, invocation: context.parseToolCall(part.tool, args) });
      calls++;
    }
  }
  return {
    parts: said,
    stop: calls > 0 ? { kind: 'ToolUse' } : { kind: 'EndTurn' },
    usage: { input: tokens(usage.input), output: tokens(usage.output), cacheRead: tokens(0), cacheWrite: tokens(0) },
  };
}

/**
 * `afterCompaction` is the script used once the context has been compacted: the
 * count of assistant messages starts again there, so the replies do too.
 */
export function scriptedProvider(
  name: ProviderName,
  script: readonly ScriptedReply[],
  afterCompaction: readonly ScriptedReply[] = [],
  judge: (request: ModelRequest) => string = () => PASSING_JUDGE,
): Scripted {
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      name,
      call: async (request, context) => {
        requests.push(request);
        if (request.purpose === 'Judge') return ok(assistantMessage([{ say: judge(request) }], SCRIPTED_USAGE.judge, context));
        if (request.purpose === 'Summary') return ok(assistantMessage([{ say: SCRIPTED_SUMMARY }], SCRIPTED_USAGE.summary, context));
        const scripted = replyAt(script, afterCompaction, positionOf(request));
        if (!scripted.ok) return err({ kind: 'ProviderError', status: 500, detail: scripted.error, retried: 0 });
        return ok(assistantMessage(scripted.value.parts, { input: scripted.value.inputTokens, output: SCRIPTED_USAGE.turnOutput }, context));
      },
    },
  };
}

/** One script per agent, chosen by the agent id in the request's system prompt. For multi-agent sessions. */
export function scriptedProviderByAgent(
  name: ProviderName,
  scripts: { readonly [agent: string]: readonly ScriptedReply[] },
  judge?: (request: ModelRequest) => string,
): Scripted & { readonly requestsOf: (agent: string) => ModelRequest[] } {
  const providers = new Map<string, Scripted>();
  for (const agent of Object.keys(scripts)) providers.set(agent, scriptedProvider(name, scripts[agent] ?? []));
  // A judge's request names no agent: it is a conversation of its own.
  const judging = scriptedProvider(name, [], [], judge);
  const requests: ModelRequest[] = [];
  return {
    requests,
    requestsOf: (agent) => providers.get(agent)?.requests ?? [],
    provider: {
      name,
      call: async (request, context) => {
        requests.push(request);
        if (request.purpose === 'Judge') return judging.provider.call(request, context);
        const agent = agentNamedIn(request.system);
        const scripted = agent === undefined ? undefined : providers.get(agent);
        if (scripted === undefined) return err({ kind: 'ProviderError', status: 500, detail: `there is no script for agent ${String(agent)}`, retried: 0 });
        return scripted.provider.call(request, context);
      },
    },
  };
}

/**
 * A script whose replies are made from the request they answer, for a step
 * that names what only an earlier result says (a snapshot's id, say). Reply
 * number n, counted as `scriptedProvider` counts, is `steps[n]` of the request.
 */
export function respondingProvider(name: ProviderName, steps: readonly ((request: ModelRequest) => ScriptedReply)[]): Scripted {
  const replies: ScriptedReply[] = [];
  const scripted = scriptedProvider(name, replies);
  return {
    requests: scripted.requests,
    provider: {
      name,
      call: (request, context) => {
        const { turn } = positionOf(request);
        const step = steps[turn];
        if (step !== undefined && request.purpose !== 'Judge' && request.purpose !== 'Summary') replies[turn] = step(request);
        return scripted.provider.call(request, context);
      },
    },
  };
}

/** One step held by `heldProvider`: reached, with its request, once the agent's call for it comes; answered once the test releases it. */
export interface HeldStep {
  readonly reached: Promise<ModelRequest>;
  readonly release: () => void;
}

/**
 * The first `steps` calls an agent's step makes, each held until the test
 * releases it, so that a test acts on an agent while it runs: a message, a
 * cancel, a change to the session's decisions. A held call that is aborted
 * (its agent stopped, its deadline passed) ends as a vendor's request does,
 * with the signal's reason, and needs no release. A judge's or a summary's
 * call is not held.
 */
export function heldProvider(inner: ModelProvider, agent: string, steps: number): { readonly provider: ModelProvider; readonly steps: readonly HeldStep[] } {
  const held = Array.from({ length: steps }, () => {
    let reach = (_request: ModelRequest): void => undefined;
    let release = (): void => undefined;
    const reached = new Promise<ModelRequest>((resolve) => (reach = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    return { reached, release, reach, released };
  });
  let calls = 0;
  return {
    steps: held.map(({ reached, release }) => ({ reached, release })),
    provider: {
      name: inner.name,
      call: async (request, context) => {
        const step = request.purpose !== 'Turn' || agentNamedIn(request.system) !== agent ? undefined : held[calls];
        if (step !== undefined) {
          calls += 1;
          step.reach(request);
          await until(step.released, context.signal);
        }
        return inner.call(request, context);
      },
    },
  };
}

/** `released`, or the signal's reason once it is aborted. */
function until(released: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = (): void => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    void released.then(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    });
  });
}
