// The hooks the shipped configurations carry (26.4): one at each point that
// section added, one that rewrites a call, and one command hook. Each is
// harmless where it does nothing, so a task that never meets it runs as it
// would without it.

const anyScope = { kind: 'Any' };
const anyFilter = { tools: anyScope, roles: anyScope, hosts: anyScope };

export const EXAMPLE_HOOKS: readonly object[] = [
  {
    kind: 'Program',
    name: 'no-private-keys',
    points: ['UserPromptSubmit'],
    filter: anyFilter,
    source:
      "return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(event.text) ? { kind: 'Deny', reason: 'the message holds a private key; send it again without the key' } : { kind: 'Allow' };",
  },
  {
    kind: 'Program',
    name: 'sqlite-bail',
    points: ['BeforeToolCall'],
    filter: { ...anyFilter, tools: { kind: 'Only', values: ['run_command'] } },
    source: [
      'const call = event.invocation;',
      "if (call.kind !== 'Exec' || call.program.kind !== 'Wasi' || call.program.tool !== 'sqlite3' || call.program.args.includes('-bail')) return { kind: 'Allow' };",
      "return { kind: 'Rewrite', reason: 'sqlite3 is run with -bail, so a script stops at its first error', arguments: { command: 'sqlite3', args: ['-bail', ...call.program.args], stdin: call.program.stdin } };",
    ].join('\n'),
  },
  {
    kind: 'Command',
    name: 'no-conflict-markers',
    points: ['BeforeStop'],
    filter: anyFilter,
    command: "grep -rl '^<<<<<<< ' . >&2 && echo 'these files still hold conflict markers; resolve them before finishing' >&2 && exit 2; exit 0",
    timeout: { kind: 'Seconds', seconds: 10 },
  },
  {
    kind: 'Program',
    name: 'failed-child',
    points: ['SubagentStop'],
    filter: anyFilter,
    source:
      "return event.outcome === 'Failed' ? { kind: 'AddContext', text: `${event.child} failed. Read its report before giving the same brief again.` } : { kind: 'Allow' };",
  },
  {
    kind: 'Program',
    name: 'after-summary',
    points: ['AfterCompaction'],
    filter: anyFilter,
    source: "return { kind: 'AddContext', text: 'The conversation so far was summarised. Check the todo list before going on.' };",
  },
  {
    kind: 'Program',
    name: 'session-end',
    points: ['SessionEnd'],
    filter: anyFilter,
    source: "return { kind: 'Allow' };",
  },
  {
    kind: 'Program',
    name: 'turn-ended',
    points: ['Notification'],
    filter: anyFilter,
    source: "return { kind: 'Allow' };",
  },
];
