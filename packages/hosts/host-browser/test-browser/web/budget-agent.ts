// The browser host's agent Worker as the recovery budget measures it: the
// shipped `startAgent`, with the scripted model in place of the vendors' SDKs,
// as `scripts/budget-probe.ts` opens a session on Node and Deno. `budget.ts`
// beside this directory builds this Worker in place of the shipped one and
// reads `fwaBudget` from its global.
//
// "Start" is the start of this Worker: `performance.now()` counts from it, and
// fetching and compiling this script come after it, as Node loading the
// agent's source comes after the start of its process.

import { BUDGET_NOTES_REQUEST, budgetNotesScript, scriptedProvider } from '@fwa/evals';
import { MAIN_AGENT } from '@fwa/runtime';
import type { Session } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { startAgent } from '../../src/web/agent.ts';
import { PATHS } from '../../src/messages/messages.ts';

export interface BudgetHooks {
  /** When this script began to run, in ms since the Worker started. */
  readonly evaluatedMs: number;
  /** When the session was open with every actor's state folded from its log; -1 until then. */
  readonly readyMs: () => number;
  /** The main agent's log as it is now. */
  readonly state: () => { readonly events: number; readonly seq: number; readonly phase: string; readonly reason: string };
  /** Gives the model a script that writes `events` events' worth of notes, and asks for them. */
  readonly build: (events: number) => void;
}

const evaluatedMs = performance.now();
let readyMs = -1;
let session: Session | undefined;
// The model the session is opened with. Recovery asks it nothing; `build` gives it its script.
let model = scriptedProvider('anthropic', []);
const provider: ModelProvider = { name: 'anthropic', call: (request, context) => model.provider.call(request, context) };

const opened = (): Session => {
  if (session === undefined) throw new Error('the session is not open yet');
  return session;
};

const hooks: BudgetHooks = {
  evaluatedMs,
  readyMs: () => readyMs,
  state: () => {
    const state = opened().stateOf(MAIN_AGENT);
    return {
      events: opened().read(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER).length,
      seq: state.seq,
      phase: state.phase.kind,
      reason: state.phase.kind === 'Stopped' ? state.phase.reason.kind : '',
    };
  },
  build: (events) => {
    model = scriptedProvider('anthropic', budgetNotesScript(events));
    opened().send(BUDGET_NOTES_REQUEST, 'Next');
  },
};
Object.defineProperty(globalThis, 'fwaBudget', { value: hooks });

startAgent({
  providers: [provider],
  boot: PATHS.boot,
  configure: (config) => config,
  opened: (ready) => {
    readyMs = performance.now();
    session = ready;
  },
});
