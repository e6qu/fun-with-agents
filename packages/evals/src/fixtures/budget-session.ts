// The session the recovery budget of 3.8 is measured on (`scripts/budgets.ts`),
// the same on every host: the scripted model writes one small file per tool
// call, twenty calls a turn, through the real agent, with the shipped example
// configuration and two run bounds lifted. It imports nothing of a runtime, so
// the browser host's agent Worker builds the same session from it as the Node
// and Deno probes do.

import { call, reply, say } from '../scripted/scripted.ts';
import type { ScriptedReply } from '../scripted/scripted.ts';
import { DEFAULT_EXAMPLE, exampleConfig } from './config.ts';
import type { ExampleOptions } from './config.ts';

/** Tool calls in one scripted model turn. The example configuration's bound. */
export const BUDGET_CALLS_PER_TURN = 20;

/** Model turns enough for `events` events: a turn of twenty tool calls writes a little over forty. */
export function budgetTurnsFor(events: number): number {
  return Math.ceil(events / (2 * BUDGET_CALLS_PER_TURN)) + 2;
}

/** The model's replies: `budgetTurnsFor(events)` turns of writes, then a last word. */
export function budgetNotesScript(events: number): ScriptedReply[] {
  const script: ScriptedReply[] = [];
  for (let turn = 0; turn < budgetTurnsFor(events); turn++) {
    const calls = [];
    for (let index = 0; index < BUDGET_CALLS_PER_TURN; index++) {
      const n = turn * BUDGET_CALLS_PER_TURN + index;
      calls.push(call(`c${n}`, 'write_file', { path: `note-${n}.txt`, content: `note ${n}\n` }));
    }
    script.push(reply(...calls));
  }
  script.push(reply(say('Done.')));
  return script;
}

/**
 * The shipped example configuration for `browser` (the Node and Deno hosts'
 * `NoBrowser`, or the browser host's origins), with the two run bounds lifted
 * that a session of ten thousand events in one user turn would otherwise stop
 * at. Nothing that recovery reads is changed: the checkpoint interval is the
 * shipped one.
 */
export function budgetSessionConfig(events: number, browser: ExampleOptions['browser']): string {
  const settings: { bounds: { modelTurnsPerSession: number; modelTurnsPerUserTurn: number } } = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, browser }));
  settings.bounds.modelTurnsPerSession = budgetTurnsFor(events) + 10;
  settings.bounds.modelTurnsPerUserTurn = budgetTurnsFor(events) + 10;
  return JSON.stringify(settings);
}

/** The message that starts the writing. */
export const BUDGET_NOTES_REQUEST = 'Write the notes.';
