# What keeps the agent contained

For whoever writes a configuration and runs the agent. The agent never asks before it acts (D50,
section 25), so what is written here is the whole of the protection. The design's sections 11, 24
and 25 give more detail; [SECURITY-REVIEW.md](SECURITY-REVIEW.md) says how it was attacked and what
was found.

Two processes are kept apart:

| Process | The agent's process | The realm (the sandbox) |
|---|---|---|
| Runs | The session: model calls, the policy, the egress proxy, the event log | Everything the model wrote: programs, shell commands, Python, tests |
| Trusted | Yes | No: everything it sends back is checked as untrusted input |
| Holds secrets | Yes | No, and it has no environment at all |

```mermaid
flowchart LR
  accTitle: The one way out of the realm
  accDescr {
    A program in the realm reaches anything outside only by asking the agent's process for a tool call over the realm's channel.
    The agent's process checks the call with the same policy as a call the model makes, and only tools the program was offered may be called.
    A request to the network goes through the egress proxy, which checks the egress rules for the role, attaches a secret only where a binding says so, and records the request.
    The realm has no other route to the network, the host's files, processes or the environment.
  }
  subgraph realm["Realm: no network, no secrets, no environment"]
    program["Program or shell command"]
  end
  subgraph agent["Agent's process: trusted, holds the secrets"]
    policy{"Tool offered to the program, and allowed by the policy?"}
    egress{"Egress proxy: rule for this role and destination?"}
  end
  program -- "tool call over the realm's channel" --> policy
  policy -- no --> denied["Denied, with the reason"]
  policy -- "yes, the tool needs the network" --> egress
  egress -- no --> denied
  egress -- "yes: secret attached if bound, request recorded" --> net["Network"]
```

## What runs in the sandbox

On Node and Deno the realm is a child process started under the runtime's permission model. In it
run:

- the workspace filesystem, a SQLite database with layers;
- code mode (JavaScript and TypeScript in QuickJS), Python (Pyodide), the shell and its built-in
  commands, and the WASI tools (`awk`, `diff`, `sqlite3`);
- the files a fetched git directory or an installed Python package wrote into the workspace.

A program in the realm reaches anything outside only by asking the agent's process for a tool call,
over the realm's channel. Each call is checked by the same policy as a call the model makes
directly, and only the tools that program was offered may be called.

In a browser the realm is a Worker on a second origin; on Cloudflare, a facet with its own storage
and no outbound network. The table in section 11 of the design compares the hosts.

## What cannot leave it

The realm on Node and Deno is started so that it cannot:

- reach the network: no request, connection, listening socket or name lookup, and a worker it starts
  has no more than it has;
- start a process or load a native addon;
- read files other than its own code, its runtimes' files and its database directory, or write
  anywhere but that directory; the configuration and the rest of the repository are out of its reach
  (M2);
- see any environment variable;
- turn text into code (H1), so a program cannot leave code behind for the next one.

The realm checks at start that it is confined, and refuses to start when it is not (S6). To see this
hold where the agent is deployed, run:

```bash
node packages/hosts/host-node/src/cli/cli.ts sandbox verify --sandboxes <directory> --config <file>
```

It starts a realm from the configuration's own settings, tries each of the things above from inside
it, and reports each check. A check passes only when the permission model refused; any other failure
is a failed check. It exits 0 when every check passed.

## Where the secrets are

- Only in the agent's process, read from the variables the configuration names under `secrets`. On
  Deno the launcher grants that process those variables, and for `serve` the one that holds its
  token, and no others.
- The egress proxy attaches a secret to a request when an egress binding says that secret goes to
  that host, for that role. Nothing else sees the value: not the model, the event log, the realm, or
  a tool's result.
- The realm is started with no environment at all.
- The scan of outbound requests for secret values (E6) is a last check against a mistake, such as a
  key pasted into a prompt. It knows a value as it is, percent-encoded, JSON-escaped, in hexadecimal and in base64 or
  base64url, and nothing else, so it is not a boundary (L2).

`fwa policy --config <file>` prints which secret goes to which host, by its id, never its value.

## What a configuration must say

Nothing has a default. A configuration states:

- **Roles.** For each role, its tools and its path rules. A child a role starts gets the
  intersection of its own role and its parent's grants (L4).
- **Egress.** Each destination a role may reach: host, methods, and a path prefix or one exact path.
  A request that no rule allows is denied, and the denial names the reason.
- **Bindings.** Which secret is attached to which host, in which header, for which roles.
- **Bounds.** Model turns, tool calls, wall time, tokens, spend, spawns and their depth. When one is
  reached, the run stops.
- **The realm's settings.** Its page cache, the largest file, the depth of layers, the working
  directory, and the limits of each program (time, memory, output).

Write the grants as narrowly as the work allows: with no one asked, a grant is used whenever the
model decides to. Before running, read `fwa policy --config <file>`, and run `fwa sandbox verify` on
each host the configuration is deployed to.

A named sandbox (section 28) is kept under a directory of sandboxes that belongs to the user who
runs it and that others cannot write. Each sandbox's directory is checked to be that user's alone
(mode 0700) before it is used.

## What is not protected

- **Agents that share a workspace share a trust domain (D15).** A program one agent runs can change
  what a later program of another agent sees in the same realm, the lead's included, and so act with
  that agent's tool grants. Sessions in one named sandbox are in one trust domain too. To keep
  agents apart, run them in separate sessions, each with its own sandbox.
- **A Python program can leave the interpreter (H1).** Pyodide is not confined by WebAssembly:
  Python can reach the realm's JavaScript. The realm's own confinement still holds it, and code
  cannot be made from text, but values it writes onto shared objects persist into later programs in
  the realm. The owner accepted this as part of D15.
- **Side channels** between programs in one realm, such as timing, are out of scope.
- **The agent's own process is not confined** on Node. The vendors' SDKs there could read variables
  of their own from its environment, such as custom headers, which would reach the model host
  without passing through the configuration. Every option they read is passed, and the custom-header
  variables, which no option overrides, are removed before any client is made (C1.3). On Deno those
  variables read as unset.
- **The operator's grants.** A tool, a destination or a secret the configuration grants is used as
  granted. `git_push` will not move a branch it did not create, but a repository the egress rules
  allow and the credential may write is written.
