// The egress hooks for the requests one effect makes (26.3, M7): a tool's, a
// model call's, a judge's. The core runs the hooks of `web_fetch` and of a
// program's `fetch` through its own gate; the requests made inside any other
// effect pass this one, which runs the same hooks by the same port and puts
// each verdict in the agent's log before the request goes on.

import { hooksAt, judgeHookAnswer, recordedEgressAnswer } from '@fwa/core';
import type { ActorId, EffectId, EgressHookEvent, EgressHookVerdict, HookAnswer, HookDefinition, HookRef, HookSubject } from '@fwa/core';
import type { EgressGate } from '@fwa/egress';
import type { Hooks } from '@fwa/ports';

/** Whether any hook attaches to an egress point. Without one, an effect's requests go to the proxy as they are. */
export function hasEgressHooks(definitions: readonly HookDefinition[]): boolean {
  return definitions.some((hook) => hook.points.includes('BeforeEgress') || hook.points.includes('AfterEgress'));
}

export interface EgressHookDeps {
  readonly hooks: Hooks;
  readonly definitions: readonly HookDefinition[];
  /** A hook's deadline, as for a `RunHook` effect. */
  readonly deadlineMs: number;
  /** The agent whose effect this is: what the hooks are told as `agent`. */
  readonly agent: ActorId;
  readonly effect: EffectId;
  /** The tool of a tool call, for the hooks' filter; none for a model or judge call. */
  readonly tool: HookSubject['tool'];
  /** The verdicts the agent's log holds for this effect: some, when it runs again after a restart. */
  readonly recorded: () => readonly EgressHookVerdict[];
  /** Commits a verdict to the agent's mailbox (H7). Returns once it is durable. */
  readonly commit: (verdict: EgressHookVerdict) => void;
}

/**
 * The gate for one run of one effect. Requests are numbered in the order they
 * are made; an effect that runs again after a restart makes the same requests
 * in the same order, and the n-th takes the verdict recorded for the n-th when
 * its event is the same, so no hook is asked twice about one request.
 */
export function egressHookGate(deps: EgressHookDeps): EgressGate {
  let made = 0;
  let recorded: readonly EgressHookVerdict[] | undefined;

  const ask = async (index: number, ref: HookRef, event: EgressHookEvent): Promise<HookAnswer> => {
    if (recorded === undefined) {
      // Read after a turn of the event loop: a verdict committed just before a kill may still be in the mailbox,
      // and the runner steps everything there before an effect it started goes on.
      await Promise.resolve();
      recorded = deps.recorded();
    }
    const known = recordedEgressAnswer(recorded, index, ref, event);
    if (known.kind === 'Some') return known.value;
    const output = await deps.hooks.run(ref.hook, event, deps.deadlineMs);
    // Only a hook at BeforeToolCall may rewrite (D51); here new arguments are a malformed answer.
    const answer: HookAnswer = output.kind === 'Rewrite' ? { kind: 'Malformed', detail: `a hook at ${event.point} returned Rewrite; only a hook at BeforeToolCall may rewrite a call` } : output;
    // Durable before the request is sent, or its response handed on: a kill cannot leave a decision out of the log.
    deps.commit({ effect: deps.effect, index, hook: ref, event, answer });
    return answer;
  };

  return async (request) => {
    const index = made;
    made += 1;
    const subject: HookSubject = { role: request.role, tool: deps.tool, host: { kind: 'Host', name: request.url.host }, stop: { kind: 'NoStop' }, written: [], firstPrompt: false };
    const about = { agent: deps.agent, role: request.role, method: request.method, host: request.url.host, path: request.url.path };
    for (const ref of hooksAt(deps.definitions, 'BeforeEgress', subject)) {
      const judged = judgeHookAnswer(ref.point, await ask(index, ref, { point: 'BeforeEgress', ...about }));
      if (judged.kind === 'Deny') return { kind: 'Refused', hook: ref.hook, reason: judged.reason };
      // H4: before a request a failing hook counts as a denial. The core records the failure from the verdict.
      if (judged.kind !== 'Pass') return { kind: 'Refused', hook: ref.hook, reason: judged.kind === 'Rewrite' ? judged.reason : judged.detail };
    }
    return {
      kind: 'Passed',
      after: async (status) => {
        for (const ref of hooksAt(deps.definitions, 'AfterEgress', subject)) {
          const judged = judgeHookAnswer(ref.point, await ask(index, ref, { point: 'AfterEgress', ...about, status }));
          // After a request a hook cannot deny; one that fails stops the agent, which the core does from the verdict, and the rest do not run.
          if (judged.kind !== 'Pass') return;
        }
      },
    };
  };
}
