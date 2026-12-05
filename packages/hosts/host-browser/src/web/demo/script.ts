// The script the demo agent plays (O6): a fixed list of replies, in place of
// a model. It writes a small Python program, runs it, and plans the rest
// (20.8): a reader subagent reads the program, the agent changes it itself,
// and a reviewer subagent checks the change. Between them it runs the program
// again with the shell beside it, and shows the diff, so that a visitor sees
// tool calls, a plan, subagents, a file edit, a diff and the turns without a
// key or a network.

import { agentNamedIn, call, reply, say, scriptedProvider } from '@fwa/evals';
import type { ScriptedReply } from '@fwa/evals';
import type { ModelRequest } from '@fwa/core';
import type { ModelProvider } from '@fwa/ports';

/** The program the script writes, and the one edit it makes to it. */
export const DEMO_PROGRAM = {
  path: 'hello.py',
  content: `# Written by the scripted demo agent.
def greet(name):
    return f"Hello, {name}!"

for name in ["browser", "sandbox", "workspace"]:
    print(greet(name))
`,
  before: 'return f"Hello, {name}!"',
  after: 'return f"Hello, {name}! ({len(name)} letters)"',
} as const;

/** What the script says last, which ends the turn. */
export const DEMO_DONE =
  'Done. Send any message to replay.';

/** The plan's workflow: the first plan starts it, and each later round grows it. */
export const DEMO_WORKFLOW = 'main.w1';

const BRIEF = {
  context: [{ kind: 'Note', text: `The workspace holds ${DEMO_PROGRAM.path}, a small Python program.` }],
  boundaries: { kind: 'ReadOnly' },
  output: { kind: 'Text' },
  acceptance: [{ kind: 'ModelJudged', name: 'answered', criterion: 'The answer says what the program does.' }],
  step_cap: 4,
  budget: { tokens: 20_000, spend_micro_usd: 1000, wall_ms: 120_000 },
} as const;

/** The plan as it stands in `round`, with `edit` the status of this round's own task: every round's three tasks, the earlier ones done. */
function demoPlan(round: number, edit: 'Pending' | 'Done'): object {
  const tasks: object[] = [];
  for (let k = 1; k <= round; k++) {
    tasks.push(
      { id: `read-${k}`, text: `Read ${DEMO_PROGRAM.path}.`, after: k === 1 ? [] : [`check-${k - 1}`], delegate: { ...BRIEF, role: 'reader', objective: `Read ${DEMO_PROGRAM.path} and say what it prints.` } },
      { id: `edit-${k}`, text: 'Change the greeting.', after: [`read-${k}`], status: k < round ? 'Done' : edit },
      { id: `check-${k}`, text: 'Check the change.', after: [`edit-${k}`], delegate: { ...BRIEF, role: 'reviewer', objective: `Read ${DEMO_PROGRAM.path} and say whether the greeting counts letters.` } },
    );
  }
  return { tasks, concurrency: 2, budget: { tokens: 40_000 * round, spend_micro_usd: 2000 * round, wall_ms: 600_000 } };
}

/** What the reader and the reviewer of `round` reply, by agent. */
export function demoTaskScripts(round: number): { readonly [agent: string]: readonly ScriptedReply[] } {
  const id = (n: number): string => `demo-task-${round}-${n}`;
  return {
    [`${DEMO_WORKFLOW}.read-${round}`]: [reply(call(id(1), 'read_file', { path: DEMO_PROGRAM.path })), reply(say('It prints a greeting for browser, sandbox and workspace.'))],
    [`${DEMO_WORKFLOW}.check-${round}`]: [reply(call(id(2), 'read_file', { path: DEMO_PROGRAM.path })), reply(say('The greeting now says how many letters each name has. It is right.'))],
  };
}

/**
 * The replies for the visitor's `round`th message (from 1). Call ids are a
 * vendor's to choose; they carry the round so that no two calls of a session
 * share one.
 */
export function demoScript(round: number): readonly ScriptedReply[] {
  const id = (n: number): string => `demo-${round}-${n}`;
  const run = `import runpy\nrunpy.run_path("/workspace/${DEMO_PROGRAM.path}")`;
  return [
    reply(
      say("I'll write a Python program and run it, then plan the rest: a reader reads it, I change it, and a reviewer checks the change."),
      call(id(1), 'write_file', { path: DEMO_PROGRAM.path, content: DEMO_PROGRAM.content }),
    ),
    reply(call(id(2), 'run_python', { code: run })),
    reply(call(id(3), 'plan', demoPlan(round, 'Pending'))),
    reply(call(id(4), 'wait', { children: [DEMO_WORKFLOW] })),
    reply(say('Now a change to the greeting.'), call(id(5), 'edit_file', { path: DEMO_PROGRAM.path, old_text: DEMO_PROGRAM.before, new_text: DEMO_PROGRAM.after }), call(id(6), 'plan', demoPlan(round, 'Done'))),
    reply(call(id(7), 'run_python', { code: run }), call(id(8), 'shell', { command: `wc -l ${DEMO_PROGRAM.path} && grep -n letters ${DEMO_PROGRAM.path}` })),
    reply(call(id(9), 'wait', { children: [DEMO_WORKFLOW] })),
    reply(call(id(10), 'diff', { against: { kind: 'Base' }, format: 'Patch' })),
    reply(say(DEMO_DONE)),
  ];
}

/** The request from the visitor's last message on, and which of their messages that is. */
function sinceLastMessage(request: ModelRequest): { readonly round: number; readonly request: ModelRequest } {
  let round = 0;
  let last = -1;
  request.items.forEach((item, index) => {
    if (item.kind !== 'User') return;
    round += 1;
    last = index;
  });
  if (last < 0) throw new Error('the request holds no message of the visitor');
  return { round, request: { ...request, items: request.items.slice(last) } };
}

/**
 * The demo's model: each message the visitor sends plays the script from its
 * start, as the request from that message on. The subagents of its plan play
 * theirs, named by the round in their names (`read-2`), and a judge passes
 * what it is shown.
 */
export function demoProvider(): ModelProvider {
  return {
    name: 'anthropic',
    call: (request, context) => {
      const agent = agentNamedIn(request.system) ?? '';
      const round = /-(\d+)$/.exec(agent);
      if (request.purpose === 'Judge' || round !== null) {
        return scriptedProvider('anthropic', demoTaskScripts(Number(round?.[1] ?? 1))[agent] ?? []).provider.call(request, context);
      }
      const since = sinceLastMessage(request);
      return scriptedProvider('anthropic', demoScript(since.round)).provider.call(since.request, context);
    },
  };
}
