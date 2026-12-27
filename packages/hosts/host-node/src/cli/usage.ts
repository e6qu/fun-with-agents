// The usage texts of the command line, apart from the code of each command, so
// that the Deno launcher and each entry point can print them without loading
// that code.

import { err, ok } from '@fwa/core';
import type { Result, StopReason } from '@fwa/core';

/** The exit code of \`fwa run\` for each reason a session stops (30.5). */
export const RUN_EXIT_CODES = {
  Completed: 0,
  Failed: 3,
  LimitReached: 4,
  LoopDetected: 5,
  HookFailed: 6,
  UserStopped: 7,
  Cancelled: 8,
  CoreFault: 9,
  RecoveryFailed: 10,
  Blocked: 12,
} as const satisfies Record<StopReason['kind'], number>;

/** The exit code of a run whose final answer does not conform to its --json-schema. */
export const NONCONFORMING_ANSWER = 11;
/** The exit code of a run the user ended with a second Ctrl-C. */
export const INTERRUPTED = 130;

/** `fwa login chatgpt` and `fwa logout chatgpt` (24.4). The callback's path and port are those of `sign-in/chatgpt-protocol.ts`. */
export const LOGIN_USAGE = `sign in with ChatGPT (the OpenAI models paid for by a ChatGPT plan):
  fwa login chatgpt --sign-in <file> [--port <port>]
  fwa logout chatgpt --sign-in <file>

\`login\` prints an address to open in a browser, where you sign in to ChatGPT
and allow this application to use your plan, and keeps the sign-in in <file>
(an absolute path, outside every session directory; it is made mode 600). It
waits for the browser on http://127.0.0.1:<port>/auth/callback (port
1455 unless --port says another); if the browser runs on
another machine, paste the address it ends at instead. It prints the client ID
OpenAI issued: name it, with <file>, in the configuration's ChatGptSignIn
credential and secrets.signIns (examples/config.chatgpt.json). Signing in again
with the same file keeps its client ID. \`logout\` revokes the sign-in at OpenAI
when OpenAI names where, and removes <file>.`;

export const SIGNALS_USAGE = `signals (logs, traces and metrics, design 31):
  fwa logs    --signals <directory> --limit <count> [filters] [--json]
  fwa traces  --signals <directory> --limit <count> [filters] [--json]
  fwa metrics --signals <directory> --limit <count> [filters] [--json]
  filters: --session <id> --agent <id> --component <component>
           --level <debug|info|warn|error> (logs only)
           --since <time> --until <time> (ISO 8601 with its zone, or ms since 1970)

They read the signal files every process writes to the directory the
configuration's \`observability.directory\` names (a relative one is under the
session's, the sandbox's or the relay configuration's directory), and start
nothing. \`logs\` and \`traces\` print the last <count> picked, oldest first;
\`metrics\` sums the last <count> points picked by name and attributes.
--json prints each signal as the client protocol carries it.`;

export const USAGE = `usage:
  fwa run  --config <file> --dir <session directory> [--goal <file>]
           [--json-schema <file>] [--image <file>]... [--events jsonl]
           ["<prompt>"]
  fwa chat --config <file> --dir <session directory> [--image <file>]...
  fwa log  --config <file> --dir <session directory>
  fwa record  --config <file> --dir <session directory> '<record as JSON>'
  fwa records --config <file> --dir <session directory>
  fwa decisions --config <file> --dir <session directory>
  fwa import <directory> --config <file> --dir <session directory>
  fwa diff   [--stat] --config <file> --dir <session directory>
  fwa export --patch <file> --config <file> --dir <session directory>
  fwa export --to <directory> --config <file> --dir <session directory>
  fwa export --pi-session <file> --config <file> --dir <session directory>
  fwa turns  [<turn>] --config <file> --dir <session directory>
  fwa rewind <turn> --config <file> --dir <session directory>
  fwa help (or --help, -h)

The agent always works unattended. Policy allows or denies each action
without an approval prompt. Use \`fwa policy --config <file>\` to see the rules.

Each takes --session <name>, which makes --dir a directory of sessions and
works on the one of that name in it (\`fwa sessions\` lists and forks them); a
name is 1 to 64 letters, digits, "-" and "_", starting with a letter or digit.
Each takes --sandbox <name> --sandboxes <directory> (both, or neither) for a
session whose programs run in a named sandbox, shared with the other sessions
allocated to it; without them a session has a sandbox of its own. A session
stays in the sandbox it was made in. On Node set FWA_SANDBOX_URL to ssh://alias
or wss://host/realm for private remote sessions (see docs/SANDBOXES.md).
Each also takes --trace, which writes
each signal the session keeps (a log, a span, a metric) to standard error as a
line of JSON, as well as to its signal files; without it, only warnings and
errors are shown there.

A session is open in one process at a time: \`run\`, \`chat\`, \`record\` and
\`serve\` refuse a session directory another process has open. Ctrl-C stops the
turn that is running; a second one ends the process (the session resumes where
it was when it is opened again). In \`chat\`, Ctrl-C at the prompt ends the chat,
and a line \`/name args\` sends the prompt template \`name\` (promptTemplates); \`//\` at the start sends one \`/\` as text.
At a terminal, a line typed while a turn runs goes into that turn (steering);
\`/interrupt <text>\` does too, and the tool calls the turn has not run yet are
not run; \`/later <text>\` waits for the turn to end and starts the next one;
\`/stop\` stops the turn. Input that is not a terminal is a script: each line
waits for the turn before it. \`/model\` names the model and the ones the
configuration's roles name, of any provider the main agent's role may reach,
and \`/model <name>\` switches the main agent to one of them once no turn is
running (\`/model <provider>/<name>\` when two providers have that name). After each
turn a line says the tokens it used and what they cost, and the session's
totals; \`/usage\` says the same at any time. \`/decisions\` lists the
decision hooks every agent asks and the judge's setting, and changes them for
this session (27.7): \`/decisions help\` says how. These names are the command
line's own: a prompt template with one of them is not reachable from \`chat\`.

\`run\` given no prompt reads it from standard input; given a prompt and
standard input with something on it as well (\`... | fwa run "..."\`), it refuses.
\`run --events jsonl\` writes every event of the session to standard output as
it happens, each a line of JSON as a client following the conversation
receives it (Event, Delta, Fault), and what it would print to standard error;
the exit codes are the same. It does not go with --json-schema.

\`run --goal <file>\` makes the prompt a goal (section 30.4 of the design): when
the agent finishes, the acceptance checks in the file run against the
workspace, and while one fails the agent is told which and keeps working, until
every check passes or a bound stops it. The file holds the checks, written as a
brief's are:
  {"acceptance":[{"kind":"Executable","name":"","language":"Python|JavaScript","code":""},
                 {"kind":"ModelJudged","name":"","criterion":""}]}
\`run --json-schema <file>\` asks for a final answer that is one JSON value
conforming to the schema in the file; the answer goes to standard output, and
what the agent says before it goes to standard error.

\`run\` exits with ${RUN_EXIT_CODES.Completed} when the turn completed, ${RUN_EXIT_CODES.Failed} when it failed, ${RUN_EXIT_CODES.LimitReached} when a bound
was reached, ${RUN_EXIT_CODES.LoopDetected} when a loop was detected, ${RUN_EXIT_CODES.HookFailed} when a hook failed, ${RUN_EXIT_CODES.UserStopped} when it was stopped,
${RUN_EXIT_CODES.Cancelled} when it was cancelled, ${RUN_EXIT_CODES.CoreFault} when the core faulted, ${RUN_EXIT_CODES.RecoveryFailed} when the session could not be
recovered, ${RUN_EXIT_CODES.Blocked} when the agent ended it as blocked (the reason is printed with
the stop), ${NONCONFORMING_ANSWER} when the final answer does not conform to --json-schema,
1 when the session refused the prompt or the goal or could not be opened, 2 on
a usage error, and ${INTERRUPTED} when a second Ctrl-C ended it.

--image gives an image file (PNG, JPEG, GIF or WebP) with \`run\`'s prompt (not
with --goal) or \`chat\`'s first message; give it once for each image. The configuration's
"images" section says which types and sizes are taken, and how many may go
with one message; a message with an image it refuses is not sent. In \`chat\`,
the end of each turn is announced as its "turnEndNotice" says: not at all, with
the terminal's bell, or by running its command with a summary as the last
argument.

\`log\`, \`records\` and \`decisions\` only read the session's store: they start
nothing, resume nothing, join no sandbox, and can be run while another process
has the session open. A directory that holds no session is refused.

\`record\` keeps a bug or an improvement candidate about the agent itself in the
session, marked as a user's. The JSON is what the client protocol takes:
  {"kind":"Bug","summary":"","expected":"","actual":"","severity":"low|medium|high","component":"","reproduction":""}
  {"kind":"Improvement","summary":"","rationale":"","component":"","evidence":""}
\`records\` prints what the session holds, one JSON line each. A record is data:
the agent is never instructed by one.
\`decisions\` prints what the session's log holds about its decision models
(section 27 of the design): how often each decision point was asked, what was
decided, what it cost, and how shadow answers compare with the judge's.

\`import\` copies a directory into the session's workspace, under its working
directory, as a layer of its own: the files git would track (each
.gitignore is honoured, .git is left out), regular files only, within the
limits of project.import. A symbolic link that leads out of the directory
refuses the import. Only this command reads the directory; the agent never
reads the host's files. \`diff\` shows what the session changed since the
latest import, as a unified diff (--stat: a line per file). \`export
--patch\` writes those changes as a patch that \`git apply\` takes, binary
files included; \`export --to\` writes them into a directory, and refuses,
naming the files, when that directory changed since the import.
\`turns\` lists the session's turns: each with its snapshot (project.turnSnapshots:
its size, "compacted" once project.retention merged it, "merged" once
filesystem.maxLayerDepth squashed it, or "gone" once a rewind dropped it) and
what it changed,
then what the snapshots hold in all; \`turns <turn>\` shows one turn's diff.
\`rewind <turn>\` puts the files back as they were when that turn started and
cuts the conversation there. It is refused for a turn with no snapshot,
naming the nearest turns that have one, for a compacted, merged or gone one,
for a turn an earlier rewind undid, and while a
turn, a subagent or a workflow of the session is running. \`export
--pi-session\` writes the main agent's conversation as a pi session file
(version 3), which pi can open; it is one way, and what pi has no place for
is left out (section 29.5).

Every option is required, apart from those in brackets and --trace. Secrets are read from the environment variables the
configuration names, by the egress proxy alone.

${SIGNALS_USAGE}`;

export const SERVE_USAGE = `also:
  fwa serve --config <file> --dir <session directory> --listen <host>:<port>
            --token-env <variable> --follow-queue <frames>
            [--sandbox <name> --sandboxes <directory>]
  fwa serve --sessions --config <file> --dir <directory of sessions>
            [--sandboxes <directory>] --listen <host>:<port>
            --token-env <variable> --follow-queue <frames>

\`serve\` runs the session behind the client protocol, over HTTP and over a
WebSocket at /v3/channel, and the web client: the token every client must
present is read from the environment variable named, and --follow-queue is
how many frames may wait for one slow client before it is made to reattach.
With --sessions it serves every session in --dir, each at /sessions/<name>/,
and lists them at /; the named sandboxes in --sandboxes are offered as
workspaces that sessions share. --sessions runs on Node only.`;

export const RELAY_USAGE = `also:
  fwa relay --config <file> --listen <host>:<port> --token-env <variable>
            --max-request-bytes <bytes> --max-concurrent <calls>

\`relay\` is the egress proxy for an agent in a browser whose configuration
says model access is "relay". Its file has the egress, browser and server
settings of that configuration (egress, secrets, browser, server) and no other
section. It serves the app origin the file names and no other, and every call
must present the token read from the environment variable named. The egress
rules and the secrets are this process's own; a caller cannot send any.`;

// The usage of `fwa policy` (30.7).
export const POLICY_USAGE = `what a configuration allows:
  fwa policy --config <file>

\`policy\` prints, for each role of the configuration, its tools, its path rules,
what a role it may start is given, where its requests may go, which secret the
egress proxy attaches to which host (by id), and the bounds. The agent never
asks before it acts, so these grants are the whole of what it may do outside
its sandbox. It reads the file and nothing else.`;

// The usage of `fwa mcp serve` and `fwa egress serve` (29.3), and of the stdio interfaces and sessions (29.5, 30.6).
export const INTEROP_USAGE = `for another agent (section 29 of the design):
  fwa rpc --dialect fwa|pi --config <file> --dir <session directory>
          --follow-queue <frames> [--session <name>]
          [--sandbox <name> --sandboxes <directory>]
  fwa acp --config <file> --dir <directory of sessions> --follow-queue <frames>
  fwa sessions list --dir <directory of sessions>
  fwa sessions fork <name> <new name> --dir <directory of sessions>
  fwa mcp serve --config <file> --dir <session directory> --role <role>
                [--sandbox <name> --sandboxes <directory>] [--project <dir>]
  fwa egress serve --config <file> --role <role> --dir <usage directory>
                   --listen <loopback host>:<port> --token-env <variable>
                   --max-request-bytes <bytes> --max-concurrent <calls>

\`mcp serve\` speaks MCP over standard input and output to the agent that
started it, and offers it the tools of one role of the configuration. Each
call is checked against that role's policy, hooks and bounds, run in the
session's sandbox, and written to the session's log, as a call by a model of
this agent would be. The role may not hold \`spawn\`, \`spawn_workflow\` or \`plan\`:
there is no model here to run a child agent. --project imports a directory
into the session before the first call, once; \`fwa export --to\` takes the
changes back.

\`egress serve\` is a local proxy for another agent's model calls: it takes
POST /anthropic/v1/messages and POST /openai/v1/responses, applies the egress
rules, hooks and budgets of one role, attaches that role's key, and records
what each call cost. A call that sets no output limit is refused, or given the
one the configuration's egressServe.missingOutputLimit names for the role and
route. It listens on a loopback address only, and every call
must present the token read from the environment variable named. It protects
the keys and the budgets, not the other agent's own tools: those run with
whatever access that agent has.

\`rpc\` serves one session over standard input and output, one JSON message per
line. With --dialect fwa it speaks the client protocol (version 3) as the
WebSocket channel does, without its token: whoever started the process has
the session's directory already. With --dialect pi it speaks pi's RPC mode:
prompt, steer, follow_up, abort, the state and message queries and model
changes; a command it does not take is answered with success false and why.
\`acp\` is an agent for an editor over the Agent Client Protocol: each ACP
session is a session of that name in the directory of sessions. It never asks
the editor for permission, files or a terminal: the agent works in its own
sandbox under the configuration's grants. These three run on Node only.
--follow-queue is how many frames may wait for a slow reader, as for \`serve\`.

\`sessions list\` lists the sessions in a directory of sessions: each name,
whether it is open in a process, and its last event. \`sessions fork\` copies a
session that is not running a turn into a new one, the conversation and the
workspace with its turn snapshots, so that each goes on apart. Neither runs on
Deno.`;

export const WORKSPACE_USAGE = `Workspaces and environments
  fwa workspace create <name> --workspaces <directory> --config <session.json>
  fwa workspace list --workspaces <directory>
  fwa workspace start|stop|status <name> --workspaces <directory>
  fwa environment create <file> [--image <local Linux image>]
  fwa environment inspect <file|wasm|docker:IMAGE>
  fwa environment list --dir <directory> [--session <name>]

Use --workspace <name> --workspaces <directory> on a session command.
Node starts it on demand. On Deno use workspace start first.
Use a separate --dir or --session for each conversation. Members share
files, including changes made by rewinding.
On Node, --environment <file|wasm|docker|docker:IMAGE> selects the shell for
that conversation. The default is wasm. Switch when idle. The docker
option restores your saved image. Docker commands
run offline in a fresh container and save files under /workspace.`;

// The usage of `fwa sandbox` (section 28).
export const SANDBOX_USAGE = `named sandboxes (sessions allocated to one share its working tree):
  fwa sandbox create <name> --sandboxes <directory> --config <file>
  fwa sandbox start  <name> --sandboxes <directory>
  fwa sandbox stop   <name> --sandboxes <directory>
  fwa sandbox status <name> --sandboxes <directory>
  fwa sandbox list          --sandboxes <directory>
  fwa sandbox verify        --sandboxes <directory> --config <file>
  fwa sandbox help

\`create\` makes the sandbox with the realm settings in the file (processKillGraceMs,
filesystem, workingDirectory, sandboxIdleStopMs, and no other section) and starts its process; \`start\` starts the process of one whose process has gone;
\`stop\` kills its realm and ends its process. The process also ends by itself
once no session has been joined to the sandbox for sandboxIdleStopMs. Give \`run\`, \`chat\`, \`serve\`
and \`record\` --sandbox <name> --sandboxes <directory> to put a session in it;
without them a session has a sandbox of its own.
\`verify\` starts a realm on this host exactly as a session opened with the
configuration file starts its own, with a probe in place of the realm's code,
and reports each containment check: no network, no process, no file outside its
directory (the configuration and this repository included), no environment and
no secret, no code made from text, and a refusal to start when not confined. A
check passes only when the permission model refused the attempt. It exits 0
when every check passed and 1 otherwise. Its realm is made in the directory of
sandboxes and removed.
A sandbox's name is 1 to 64 letters, digits, ".", "_" or "-", starting with a
letter or digit.`;

/**
 * Runs `parseArgs`, and turns what it throws for arguments it does not take
 * (an unknown option, an option without its value) into the reason, said to
 * the user. Anything else it throws is not about the arguments, and is thrown on.
 */
export function parsedArguments<T extends { readonly values: object }>(parse: () => T): Result<T, string> {
  try {
    const parsed = parse();
    // An unset shell variable must not turn a path into the current directory.
    for (const [name, value] of Object.entries(parsed.values)) {
      if (['config', 'dir', 'sandboxes', 'signals', 'project', 'patch', 'to', 'pi-session', 'image', 'goal', 'json-schema'].includes(name) &&
          (value === '' || (Array.isArray(value) && value.includes('')))) return err(`--${name} needs a nonempty path`);
    }
    return ok(parsed);
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string' && cause.code.startsWith('ERR_PARSE_ARGS')) return err(cause.message);
    throw cause;
  }
}

export const LOCAL_USAGE = `local models on the Node host:
  fwa local [--provider ollama|lmstudio|mlx|puny [--port N]] [--json | --config [--model ID]]
  fwa run  --local --dir <session directory> <prompt>
  fwa chat --local --dir <session directory>

List running servers on 127.0.0.1. --config writes a complete keyless configuration
to stdout. --local selects the first available model and pins it in the session.`;
