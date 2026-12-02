// The usage texts of the command line, apart from the code of each command, so
// that the Deno launcher and each entry point can print them without loading
// that code.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';

export const USAGE = `usage:
  fwa run  --config <file> --dir <session directory> [--image <file>]... "<prompt>"
  fwa chat --config <file> --dir <session directory> [--image <file>]...
  fwa log  --config <file> --dir <session directory>
  fwa record  --config <file> --dir <session directory> '<record as JSON>'
  fwa records --config <file> --dir <session directory>
  fwa decisions --config <file> --dir <session directory>
  fwa help (or --help, -h)

Each takes --sandbox <name> --sandboxes <directory> (both, or neither) for a
session whose programs run in a named sandbox, shared with the other sessions
allocated to it; without them a session has a sandbox of its own. A session
stays in the sandbox it was made in. Each also takes --trace, which writes a
line of JSON to standard error for each span the session records (a model
call, a tool call), with its start, its duration and its attributes.

A session is open in one process at a time: \`run\`, \`chat\`, \`record\` and
\`serve\` refuse a session directory another process has open. Ctrl-C stops the
turn that is running; a second one ends the process (the session resumes where
it was when it is opened again). In \`chat\`, Ctrl-C at the prompt ends the chat.

--image gives an image file (PNG, JPEG, GIF or WebP) with \`run\`'s prompt or
\`chat\`'s first message; give it once for each image. The configuration's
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

Every option is required. Secrets are read from the environment variables the
configuration names, by the egress proxy alone.`;

export const SERVE_USAGE = `also:
  fwa serve --config <file> --dir <session directory> --listen <host>:<port>
            --token-env <variable> --follow-queue <frames>
            [--sandbox <name> --sandboxes <directory>]

\`serve\` runs the session behind the client protocol, over HTTP and over a
WebSocket at /v2/channel, and the web client: the token every client must
present is read from the environment variable named, and --follow-queue is
how many frames may wait for one slow client before it is made to reattach.`;

export const RELAY_USAGE = `also:
  fwa relay --config <file> --listen <host>:<port> --token-env <variable>
            --max-request-bytes <bytes> --max-concurrent <calls>

\`relay\` is the egress proxy for an agent in a browser whose configuration
says model access is "relay". Its file has the egress and browser settings of
that configuration (egress, secrets, browser) and no other section. It serves
the app origin the file names and no other, and every call must present the
token read from the environment variable named. The egress rules and the
secrets are this process's own; a caller cannot send any.`;

// The usage of `fwa sandbox` (section 28).
export const SANDBOX_USAGE = `named sandboxes (sessions allocated to one share its working tree):
  fwa sandbox create <name> --sandboxes <directory> --config <file>
  fwa sandbox start  <name> --sandboxes <directory>
  fwa sandbox stop   <name> --sandboxes <directory>
  fwa sandbox status <name> --sandboxes <directory>
  fwa sandbox list          --sandboxes <directory>
  fwa sandbox help

\`create\` makes the sandbox with the realm settings in the file (processKillGraceMs,
filesystem, workingDirectory, and no other section) and starts its process; \`start\` starts the process of one whose process has gone;
\`stop\` kills its realm and ends its process. Give \`run\`, \`chat\`, \`serve\`
and \`record\` --sandbox <name> --sandboxes <directory> to put a session in it;
without them a session has a sandbox of its own.
A sandbox's name is 1 to 64 letters, digits, ".", "_" or "-", starting with a
letter or digit.`;

/**
 * Runs `parseArgs`, and turns what it throws for arguments it does not take
 * (an unknown option, an option without its value) into the reason, said to
 * the user. Anything else it throws is not about the arguments, and is thrown on.
 */
export function parsedArguments<T>(parse: () => T): Result<T, string> {
  try {
    return ok(parse());
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string' && cause.code.startsWith('ERR_PARSE_ARGS')) return err(cause.message);
    throw cause;
  }
}
