// The egress hooks of `fwa egress serve` (29.4, 26.3): the deployment's
// `BeforeEgress` and `AfterEgress` hooks, asked about each call as they are
// asked about the session's own model calls, by the same runner and with the
// same judgement. A hook sees the caller as agent `edge`: the other agent has
// no id in this deployment.
//
// There is no agent here to stop when an `AfterEgress` hook fails (H4), so
// the proxy stops instead: it takes no more calls, and the ledger says why, so
// that it does not take them again from that directory either.
//
// Each hook run is a span in the call's span (31), as a session's hook is in
// its effect's.

import { ActorId, hooksAt, judgeHookAnswer } from '@fwa/core';
import type { EffectId, HookAnswer, HookDefinition, HookSubject, ProgramHookAnswer } from '@fwa/core';
import type { EgressGate } from '@fwa/egress';
import type { Hooks } from '@fwa/ports';
import type { Observer } from '@fwa/runtime';
import type { LedgerEntry } from './edge-ledger.ts';

function edgeAgent(): ActorId {
  const parsed = ActorId.parse('edge');
  if (parsed.ok) return parsed.value;
  throw new Error('"edge" is not an actor id');
}

/** What the hooks are told the caller is. */
export const EDGE_AGENT: ActorId = edgeAgent();

export interface EdgeHookOptions {
  readonly hooks: Hooks;
  readonly definitions: readonly HookDefinition[];
  /** A hook's deadline, as for the session's own egress hooks. */
  readonly deadlineMs: number;
  readonly append: (entry: LedgerEntry) => void;
  /** Stops the proxy, for good: an `AfterEgress` hook failed. */
  readonly stop: (reason: string) => void;
  /** Where a call's hook runs are written: inside the call's span. */
  readonly observe: (call: EffectId) => Observer;
}

/** Only a hook at BeforeToolCall may rewrite (D51); at an egress point new arguments are a malformed answer. */
function egressAnswer(point: string, output: ProgramHookAnswer): HookAnswer {
  return output.kind === 'Rewrite' ? { kind: 'Malformed', detail: `a hook at ${point} returned Rewrite; only a hook at BeforeToolCall may rewrite a call` } : output;
}

export function edgeHookGate(options: EdgeHookOptions): EgressGate {
  return async (request) => {
    // Every call the edge makes is a model call it numbered itself.
    if (request.caller.kind === 'Sandbox') throw new Error('egress serve makes no request for a sandbox');
    const call: EffectId = request.caller.effect;
    const subject: HookSubject = { role: request.role, tool: { kind: 'NoTool' }, host: { kind: 'Host', name: request.url.host }, stop: { kind: 'NoStop' }, written: [], firstPrompt: false };
    const about = { agent: EDGE_AGENT, role: request.role, method: request.method, host: request.url.host, path: request.url.path };
    const view = options.observe(call);
    /** A hook's span: it began at `startMs`; a hook that did not pass is an error. */
    const span = (hook: string, point: string, startMs: number, passed: boolean, outcome: string): void => {
      view.span(`hook ${hook}`, 'Internal', startMs, passed ? { kind: 'Ok' } : { kind: 'Error', message: outcome }, [['fwa.hook.name', hook], ['fwa.hook.point', point], ['fwa.outcome', outcome]]);
    };
    for (const ref of hooksAt(options.definitions, 'BeforeEgress', subject)) {
      const started = view.now();
      const judged = judgeHookAnswer(ref.point, egressAnswer('BeforeEgress', await options.hooks.run(ref.hook, { point: 'BeforeEgress', ...about }, options.deadlineMs)));
      const outcome = judged.kind === 'Pass' ? 'allowed' : judged.kind === 'Deny' ? `denied: ${judged.reason}` : `failed: ${judged.kind === 'Rewrite' ? judged.reason : judged.detail}`;
      span(ref.hook, 'BeforeEgress', started, judged.kind === 'Pass', outcome);
      options.append({ kind: 'Hook', call, point: 'BeforeEgress', hook: ref.hook, outcome });
      if (judged.kind === 'Deny') return { kind: 'Refused', hook: ref.hook, reason: judged.reason };
      // H4: before a request a failing hook counts as a denial.
      if (judged.kind !== 'Pass') return { kind: 'Refused', hook: ref.hook, reason: judged.kind === 'Rewrite' ? judged.reason : judged.detail };
    }
    return {
      kind: 'Passed',
      after: async (status) => {
        for (const ref of hooksAt(options.definitions, 'AfterEgress', subject)) {
          const started = view.now();
          const judged = judgeHookAnswer(ref.point, egressAnswer('AfterEgress', await options.hooks.run(ref.hook, { point: 'AfterEgress', ...about, status }, options.deadlineMs)));
          const outcome = judged.kind === 'Pass' ? 'passed' : judged.kind === 'Deny' ? `denied: ${judged.reason}` : `failed: ${judged.kind === 'Rewrite' ? judged.reason : judged.detail}`;
          span(ref.hook, 'AfterEgress', started, judged.kind === 'Pass', outcome);
          options.append({ kind: 'Hook', call, point: 'AfterEgress', hook: ref.hook, outcome });
          if (judged.kind !== 'Pass') {
            options.stop(`the AfterEgress hook "${ref.hook}" ${outcome}; this proxy takes no more calls from this directory`);
            return;
          }
        }
      },
    };
  };
}
