# What keeps the agent contained

For whoever writes a configuration and runs the agent. The agent never asks before it acts (D50,
[section 25](DESIGN.md#25-unattended-operation-and-sandbox-parameters)), so what is written here is
the whole of the protection. [Section 11](DESIGN.md#11-security-model) of the design gives the
detail; the [security review](SECURITY-REVIEW.md) says how it was attacked and what was found.

An operator can opt into a [Docker shell](#docker-shell) on Node. The
following table describes the default built-in environment.

| Process | The agent's process | The realm (the sandbox) |
|---|---|---|
| Runs | The session: model calls, the policy, the egress proxy, the event log | Everything the model wrote: programs, shell commands, Python, tests |
| Trusted | Yes | No: everything it sends back is checked as untrusted input |
| Holds secrets | Yes | No, and it cannot read an environment |

```mermaid
flowchart LR
  accTitle: The one way out of the realm
  accDescr {
    A program in the realm reaches anything outside only by asking the agent's process for a tool call over the realm's channel.
    The agent's process runs the call only if the program was offered that tool and the policy and hooks allow it, as for a call the model makes.
    Any request the tool makes to the network goes through the egress proxy, which checks the egress rules for the role and the egress hooks, attaches a secret only where a binding says so, and records the request.
    The realm has no other route to the network, the host's files, processes or the environment.
  }
  subgraph realm["Realm: no network, no secrets, no environment"]
    program["Program or shell command"]
  end
  subgraph agent["Agent's process: trusted, holds the secrets"]
    policy{"Tool offered to the program, and allowed by the policy and hooks?"}
    tool["The tool runs"]
    egress{"Egress proxy: a rule for this role and destination, and no egress hook refuses?"}
  end
  program -- "tool call over the realm's channel" --> policy
  policy -- no --> denied["Denied, with the reason"]
  policy -- yes --> tool
  tool -- "request to the network" --> egress
  egress -- no --> denied
  egress -- "yes: secret attached if bound, request recorded" --> net["Network"]
```

## What runs in the sandbox

In the realm run:

- the workspace filesystem, a SQLite database with layers;
- code mode (JavaScript and TypeScript in QuickJS), Python (Pyodide), the shell and its built-in
  commands, the WASI tools (`awk`, `diff`, `sqlite3`) and the tests `run_tests` runs;
- the files a fetched git directory or an installed Python package wrote into the workspace.

A program in the realm reaches anything outside only by asking the agent's process for a tool call,
over the realm's channel. Each call is checked by the same policy as a call the model makes
directly, and only the tools that program was offered may be called
([M1](SECURITY-REVIEW.md#m1-a-program-could-call-tools-its-tools-object-does-not-offer-medium-fixed)).

What the realm is, and what confines it, on each host:

| Host | The realm | What confines it | Checked when it starts (S6) |
|---|---|---|---|
| Node | A child process | Node's permission model: reads only the realm's code, the installed modules, the executors' binaries and its database directory; writes only that directory; no network, processes, workers, native addons or WASI. No code from text. An empty environment | Each forbidden permission is not granted, the database is writable, and the environment is empty |
| Deno | A child process | Deno's permission model: network, processes, native code, the environment and system information each denied; reads only its database directory and the executors' binaries, writes only that directory; no remote code. No code from text | Each of those is denied, not merely not granted |
| Browser | A Worker started by a hidden, sandboxed frame on a second origin | The policy its script is served with: no connections, no further script, no code from text. The second origin cannot see the app's storage or keys | A request to its own origin and turning text into code are both refused |
| Cloudflare | A facet of the session's Durable Object, with its own SQLite | Loaded with `globalOutbound: null` and no bindings; the platform turns no text into code | It has no bindings, and the platform refuses it a request |
| wasmtime | A WebAssembly component in its own store | Its world imports its workspace database and WASI without HTTP: no directory, variable or socket. The database cannot attach another file. No executor runs on this host, so it runs no programs | Nothing at run time: a realm that imported HTTP would not link |

[Section 7.3](DESIGN.md#73-host-profiles) describes each host's realm in full.

Python's threads and subprocesses ([7.2](DESIGN.md#72-python)) add no way out. A thread is a green
thread on the interpreter's one thread, where Pyodide switches stacks (Node, Deno, Chromium); on
Cloudflare starting one raises `RuntimeError`. On every host, `subprocess` runs only Python itself,
in place, in the same interpreter. Both are under the program's limits
([7.1](DESIGN.md#71-limits)), and any other program is not found. In `run_tests`, `child_process`,
`cluster` and `worker_threads` load, and starting a process or a thread throws.

## What cannot leave it

The realm on Node and Deno is started so that it cannot:

- reach the network: no request, connection, listening socket or name lookup;
- start a process or a worker thread on Node, or a process on Deno (a Deno worker has no more
  permissions than the realm), or load native code;
- read files other than its own code, its runtimes' files and its database directory, or write
  anywhere but that directory; the configuration and the rest of the repository are out of its reach
  ([M2](SECURITY-REVIEW.md#m2-the-node-realm-could-read-the-whole-repository-medium-fixed));
- see any environment variable;
- turn text into code, so a program cannot leave code behind for the next one
  ([H1](SECURITY-REVIEW.md#h1-a-program-that-leaves-pyodide-speaks-for-every-later-program-in-the-realm-high-closed-in-part-the-rest-accepted-by-the-owner)).

The realm checks at start that it is confined, and refuses to start when it is not (S6). To see this
hold where the agent is deployed, run:

```bash
node packages/hosts/host-node/src/cli/cli.ts sandbox verify --sandboxes <directory> --config <file>
```

It starts a realm from the configuration's own settings, as a session starts it, and tries from
inside it each of the things above: a request, a connection, listening, a name lookup, a worker's
request, a process, the configuration file, the repository, the filesystem's root, a file outside its
directory, the environment, the secrets and code from text. A check passes only when the permission
model refused; any other failure is a failed check. It exits 0 when every check passed
([30.7](DESIGN.md#307-what-replaces-approval-made-visible-y2)).

## Where the secrets are

- Only in the agent's process, read from the variables the configuration names under `secrets`. On
  Deno the launcher grants that process those variables, and for `serve` the one that holds its
  token, and no others.
- The egress proxy attaches a secret to a request when an egress binding says that secret goes to
  that host, for that role. Nothing else sees the value: not the model, the event log, the realm, or
  a tool's result.
- Node starts the realm with an empty environment. On macOS a preload removes the
  system-supplied `__CF_USER_TEXT_ENCODING` before the realm or the verification probe loads.
  The realm refuses to start if any variable remains. Deno denies environment reads.
- The scan of outbound requests for secret values (E6) is a last check against a mistake, such as a
  key pasted into a prompt. It finds a value as it is, percent-encoded, JSON-escaped, in hexadecimal
  and inside base64 or base64url, and nothing else, so it is not a boundary
  ([L2](SECURITY-REVIEW.md#l2-the-outbound-secret-scan-matches-three-encodings-low-open)).

`fwa policy --config <file>` prints which secret goes to which host, by its id, never its value.

## What a configuration must say

Nothing has a default. A configuration states:

- **Roles.** For each role, its tools and its path rules. A child a role starts gets the
  intersection of its own role and its parent's grants (requirement L4,
  [3.14](DESIGN.md#314-sandbox-parameters)).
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

A named sandbox ([section 28](DESIGN.md#28-shared-sandboxes-d49)) is kept under a directory of
sandboxes that belongs to the user who runs it and that others cannot write. Each sandbox's
directory is checked to be that user's alone (mode 0700) before it is used.

## What is not protected

- **Agents that share a workspace share a trust domain (D15).** A program one agent runs can change
  what a later program of another agent sees in the same realm, the lead's included, and so act with
  that agent's tool grants. Sessions in one named sandbox are in one trust domain too. To keep
  agents apart, run them in separate sessions, each with its own sandbox.
- **A Python program can leave the interpreter**
  ([H1](SECURITY-REVIEW.md#h1-a-program-that-leaves-pyodide-speaks-for-every-later-program-in-the-realm-high-closed-in-part-the-rest-accepted-by-the-owner)).
  Pyodide is not confined by WebAssembly: Python can reach the realm's JavaScript. The realm's own
  confinement still holds it, and code cannot be made from text, but values it writes onto shared
  objects persist into later programs in the realm. The owner accepted this as part of D15.
- **Side channels** between programs in one realm, such as timing, are out of scope.
- **The agent's own process is not confined** on Node. The vendors' SDKs could read variables of
  their own from its environment, such as custom headers, which would reach the model host without
  passing through the configuration. Every option they read is passed, and the custom-header
  variables, which no option overrides, are removed before any client is made
  ([C1.3](SECURITY-REVIEW.md#c13-the-vendors-sdks-read-variables-of-their-own-low-fixed)). On Deno
  those variables read as unset.
- **The operator's grants.** A tool, a destination or a secret the configuration grants is used as
  granted. `git_push` will not move a branch it did not create, but a repository the egress rules
  allow and the credential may write is written.

## Remote private realms on Node

The [worker supervisor](../packages/hosts/host-node/src/sandbox/fleet/worker.ts)
runs the same permission-confined Node child as a local session. The supervisor
has its own authenticated channel, scratch directory and SQLite reader. Trust
the operator with workspace contents and execution integrity. A worker does
not need model credentials. Use the [deployment guidance](SANDBOXES.md) for
TLS, key separation, quotas, placement and the remote commit boundary.

## Docker shell

The [optional Docker environment](SANDBOXES.md#workspaces-and-environments)
extends the trusted computing base to the Docker CLI, its configuration,
the daemon, Linux container isolation and the chosen image. Use a dedicated
trusted engine and an image free of secrets. A remote Docker context sends
commands and readable project data to that daemon. The command appears in
container arguments. Keep credentials out of commands and image metadata.

The host resolves an installed Linux image once per session open. It starts
a [disposable container](https://docs.docker.com/reference/cli/docker/container/run/)
as UID and GID 65534 with a read-only root, dropped capabilities, no new
privileges, no health check, one CPU, a memory limit and at most 128 processes.
[Network mode none](https://docs.docker.com/engine/network/drivers/none/)
leaves loopback. The launcher clears both cases of the
[Docker proxy variables](https://docs.docker.com/engine/cli/proxy/).
The agent supplies no bind mount, daemon socket or model key. It uses a fresh
[anonymous volume](https://docs.docker.com/engine/storage/volumes/#named-and-anonymous-volumes)
with `volume-nocopy` for `/workspace`. On engines that create a root-owned
volume, the host runs one fixed `chmod 1777 /workspace` as container UID 0
with all capabilities dropped. This uses the trusted image before any
workspace files arrive. The bridge checks writability as UID 65534 before
checkout. All agent commands run as UID and GID 65534. Docker removes
the volume with the disposable container. Only `/tmp` uses
[tmpfs](https://docs.docker.com/engine/storage/tmpfs/) for program scratch.

For large files a second offline container holds one anonymous volume
at `/fwa-base`. It uses the same pinned image, user, network and capability
restrictions, including the fixed volume setup above for `/fwa-base`.
The loader opens numeric slots and a fixed scratch file. It receives
file bytes, lengths, block positions, checksums and a base64-encoded
path prefix used only as checksum input. It never interprets that prefix
as a file name or runs an agent command. The command container can read the entire
[shared volume](https://docs.docker.com/reference/cli/docker/container/run/#mount-volumes-from-container---volumes-from).
Between commands the loader removes unused slots and can reassign a slot
to a readable file with the same size and workspace content hash. It
checks the raw checksum and computes a fresh checksum bound to the new
path. Before attaching it the host checks every slot against the current filtered
tree, including the path, size and content hash. The bridge checks for a
read-only mount, rejects extra entries including dotfiles, and verifies
both checksums of each copy before `RUN`. On return a byte checksum
can select only a cached input from this command's filtered checkout.
The host supplies the source path and the store checks its original version
and the destination write guard in the publication transaction. Writes to the base occur
between commands only. After a lost command connection the host retires
the volume even if the command might still be running. A partial refresh
or a failed digest check retires it too.
The trusted engine must isolate volumes and enforce read-only mounts.
The loader exits on stdin closure and has an independent five-minute timeout.

Set a disk quota on the dedicated engine. The file size limit and the
publication limits do not bound aggregate temporary disk use during a command.
The engine volumes and unlinked response file in the private session directory
can contain readable project data. Use encrypted storage where required.
Removal does not guarantee secure erasure.

Policy filters the input tree and checks proposed changes before publication.
The container can read its image and modify temporary copies of read-only
files. A forbidden change prevents the whole batch from being saved.
A Docker command can invoke `fwa-fetch`. Its only host call is the
session's existing `web_fetch` tool. The host chooses the tool name, execution
identity and call index. Only the tool result goes back across the pipe.
[Configure credential bindings](USAGE.md#authenticated-requests-from-programs)
on the host. The realm's WebAssembly guarantees and `fwa sandbox verify` cover only the
built-in executor. Container isolation depends on the operator's engine.
