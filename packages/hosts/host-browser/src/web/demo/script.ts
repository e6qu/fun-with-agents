// The script the demo agent plays (O6): a fixed list of replies, in place of
// a model. It writes a small Python program, runs it, changes it, runs it
// again with the shell beside it, and shows the diff, so that a visitor sees
// tool calls, a file edit, a diff and the turns without a key or a network.

import { call, reply, say } from '@fwa/evals';
import type { ScriptedReply } from '@fwa/evals';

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
  'Done: the program was written, run, changed and run again, and the diff above shows it against the empty workspace. The Files tab shows the workspace, the Terminal tab the runs and the Turns tab this turn. Send another message to play the script again.';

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
      say('I am the demo agent: a fixed script plays the model here, not a real model, and nothing leaves this browser. I will write a small Python program, run it, change it, run it again and show the diff.'),
      call(id(1), 'write_file', { path: DEMO_PROGRAM.path, content: DEMO_PROGRAM.content }),
    ),
    reply(call(id(2), 'run_python', { code: run })),
    reply(say('Now a change to the greeting.'), call(id(3), 'edit_file', { path: DEMO_PROGRAM.path, old_text: DEMO_PROGRAM.before, new_text: DEMO_PROGRAM.after })),
    reply(call(id(4), 'run_python', { code: run }), call(id(5), 'shell', { command: `wc -l ${DEMO_PROGRAM.path} && grep -n letters ${DEMO_PROGRAM.path}` })),
    reply(call(id(6), 'diff', { against: { kind: 'Base' }, format: 'Patch' })),
    reply(say(DEMO_DONE)),
  ];
}
