// A scripted model (O6, design 13): replies come from a fixed script, so a
// session is deterministic and needs no network. The reply is chosen by how
// many assistant messages the request already holds, so the script continues
// correctly after a restart.

import { CallId, TokenCount, err, jsonPayload, ok } from '@fwa/core';
import type { AssistantPart, ModelRequest, ProviderName } from '@fwa/core';
import type { ModelProvider } from '@fwa/runtime';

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

/**
 * `afterCompaction` is the script used once the context has been compacted: the
 * count of assistant messages starts again there, so the replies do too.
 */
export function scriptedProvider(
  name: ProviderName,
  script: readonly ScriptedReply[],
  afterCompaction: readonly ScriptedReply[] = [],
  judge: (request: ModelRequest) => string = () => 'VERDICT: PASS\nThe scripted judge passes whatever it is shown.',
): Scripted {
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      name,
      call: async (request, context) => {
        requests.push(request);
        if (request.purpose === 'Judge') {
          return ok({
            parts: [{ kind: 'Text', text: judge(request) }],
            stop: { kind: 'EndTurn' },
            usage: { input: tokens(40), output: tokens(10), cacheRead: tokens(0), cacheWrite: tokens(0) },
          });
        }
        if (request.purpose === 'Summary') {
          return ok({
            parts: [{ kind: 'Text', text: 'Goal: scripted. Decisions: none. Files touched: none. Open work: none. State: none.' }],
            stop: { kind: 'EndTurn' },
            usage: { input: tokens(50), output: tokens(20), cacheRead: tokens(0), cacheWrite: tokens(0) },
          });
        }
        const turn = request.items.filter((item) => item.kind === 'Assistant').length;
        const compacted = request.items.some((item) => item.kind === 'Note' && (item.text.startsWith(COMPACTED) || item.text.startsWith(HANDED_OFF)));
        const scripted = (compacted ? afterCompaction : script)[turn];
        if (scripted === undefined) {
          return err({ kind: 'ProviderError', status: 500, detail: `the script has no reply number ${turn + 1}`, retried: 0 });
        }
        const parts: AssistantPart[] = [];
        let calls = 0;
        for (const part of scripted.parts) {
          if ('say' in part) {
            context.onDelta(part.say);
            parts.push({ kind: 'Text', text: part.say });
          } else {
            const id = CallId.parse(part.call);
            if (!id.ok) throw new Error(`script: bad call id ${part.call}`);
            const args = jsonPayload(part.args);
            parts.push({ kind: 'ToolUse', call: id.value, name: part.tool, args, invocation: context.parseToolCall(part.tool, args) });
            calls++;
          }
        }
        return ok({
          parts,
          stop: calls > 0 ? { kind: 'ToolUse' } : { kind: 'EndTurn' },
          usage: { input: tokens(scripted.inputTokens), output: tokens(10), cacheRead: tokens(0), cacheWrite: tokens(0) },
        });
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
        const match = /running on the \S+ host as agent "([^"]+)"/.exec(request.system);
        const agent = match === null ? undefined : match[1];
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
        const turn = request.items.filter((item) => item.kind === 'Assistant').length;
        const step = steps[turn];
        if (step !== undefined && request.purpose !== 'Judge' && request.purpose !== 'Summary') replies[turn] = step(request);
        return scripted.provider.call(request, context);
      },
    },
  };
}
