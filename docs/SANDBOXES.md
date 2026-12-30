# Scaling private conversation sandboxes

The Node agent can run on a laptop or server. Give each conversation a session
directory. Each private session has its own files, layers and confined process.
A worker can serve successive conversations without sharing a working tree.
The agent retains its log, workspace replica, policy, model credentials and egress
proxy. The model provider and worker location are independent choices.

## Workspaces and environments

A **workspace** is a durable file tree. A **session** is one conversation
with its own history, budget and selected shell. An **environment** specifies
how the agent runs the `shell` tool. Omit the workspace flags for a private tree.
New sessions default to the project's built-in Wasm sandbox.

### Share project files between two conversations

On macOS or Linux, use Node 26 and a Docker engine running Linux containers.
Run from the checkout after `pnpm install`. Set `ANTHROPIC_API_KEY` for these
two prompts or use another [configured model](USAGE.md#model-sources).

```bash
alias fwa='node packages/hosts/host-node/src/cli/cli.ts'
config=examples/config.claude.json
fwa workspace create app --workspaces ./projects --config "$config"
docker pull alpine:latest
fwa environment create alpine.json --image alpine:latest
fwa environment inspect alpine.json

fwa run --config "$config" --dir ./sessions --session builder \
  --workspace app --workspaces ./projects --environment alpine.json \
  'Use shell to run uname -s > platform.txt'
fwa run --config "$config" --dir ./sessions --session reader \
  --workspace app --workspaces ./projects --environment wasm \
  'Read platform.txt and tell me what it contains.'
fwa workspace list --workspaces ./projects
fwa workspace status app --workspaces ./projects
fwa workspace stop app --workspaces ./projects
```

The reader sees `platform.txt`. Each session has its own transcript in
`./sessions`. Files, imports and tree rewinds affect everyone in `app`.
Use a private tree for work that other members should never see. A workspace
uses the same storage and membership rules as a named sandbox. Create it with
a full session config and use compatible realm settings for all members.
Keep the session directories and workspace store separate. Stop disconnects
active clients and retains the data. Node starts a stopped workspace on demand.
On Deno run `fwa workspace start app --workspaces ./projects` before joining
and use the built-in environment.

To work on a checkout, use `fwa import ./repo` before the first prompt and
`fwa export --to ./repo` to take changes back. Pass the same configuration,
session, workspace and environment options as the builder to both commands.
The agent works on a copy. [Project commands](USAGE.md) describe diff and rewind.

### Select the execution environment

There are two sandbox snapshot kinds. Both attach to the same durable tree.
Switch between turns by reopening the same session with an explicit selection.
The transcript, workspace and spent budget carry over. Switching back uses
the latest files, including edits by other members.

```bash
fwa environment list --dir ./sessions --session builder
fwa run --config "$config" --dir ./sessions --session builder \
  --workspace app --workspaces ./projects --environment wasm \
  'Read platform.txt and write a summary to summary.txt'
fwa run --config "$config" --dir ./sessions --session builder \
  --workspace app --workspaces ./projects --environment docker \
  'Use shell to run wc -c summary.txt'
```

- `--environment wasm` uses the built-in WebAssembly shell. `sandbox` is an
  alias. Save a reusable profile with `fwa environment create builtin.json`.
- `--environment docker:alpine:latest` selects a local image. A Docker profile
  created with `--image` records its immutable ID. Keep that image installed.
  `--environment docker` restores the last selected ID for that conversation,
  even if a tag moved. Use a profile to retain additional image selections.
- A session last used in Docker requires an explicit selection. With a queued
  message, active turn or pending effect, resume using the original executor
  and finish the work before switching. Restart a long-running server
  to pick up a different launch selection.
- The Node API exposes `openNodeSessionInWorkspace(options, { name, workspaces })`
  from `@fwa/host-node`. Give each conversation a distinct `options.directory`.
  Set `options.executionEnvironment` to `{ kind: 'Docker', image: 'alpine:latest' }`
  or `{ kind: 'Wasm' }`. Use `{ kind: 'Docker' }` to restore the saved ID.
  The result exposes `sandboxSnapshot`. The existing `options.environment` supplies host
  variables for credentials and deployment.
- The same selection works with `chat`, `mcp serve`, `rpc`, `acp` and `serve`.
  A server operator can use `serve --sessions --workspaces ./projects` to
  expose workspaces. The launch option sets the environment for all sessions
  opened by that server. Clients cannot choose arbitrary host images.

### Where workspace files live

Use a disk-backed directory for `--workspaces` and `--dir`. The Node sandbox
stores files as content-addressed chunks in SQLite. A snapshot seals a layer
and opens a writable child. Both can read the original chunks. Changing a
file adds references to the pieces that stayed the same and stores new
chunks for the changed regions. The built-in shell reads through a bounded
page cache. Configure its size with `filesystem.pageCacheBytes`. Leave
room for at least four maximum-size chunks. The cache limit covers workspace
pages. Process memory, file metadata, tool output and SQLite have their own
costs.

The Docker shell uses the same durable copy-on-write store as Wasm. Switching
images or reopening a session requires no conversion. Every command gets
a fresh writable volume with the readable tree.

Within one open conversation, images with `sha256sum` can reuse files of
at least 4 MiB. On the first checkout the host streams those files into a
second disk volume. Later commands can copy them locally from `/fwa-base`
instead of sending them over the workspace connection again. The base is
read-only to commands and contains numbered copies of readable files.
Before each mount the loader drops obsolete slots, moves surviving files
into consecutive slots with `mv` and makes independent local copies for
duplicates. A rename, a new file or a change in read access can leave
other cached files usable. The host streams only missing versions.
Executable status comes
from the current checkout. The bridge checks for extra entries and
verifies each copy before the command starts. If the mount
is missing or verification fails, the host retries checkout once by
streaming the files. A command that may have started is never retried.

This saves transfer on repeated commands. Each checkout still copies and
hashes the large files inside Docker. The first checkout also starts an
offline loader with up to 16 MiB of additional memory. It stops on session
shutdown, after 60 seconds idle or at its five-minute timeout. A new
session reads from the workspace store.

On return, an image with `sha256sum` can send a short reference for each
unchanged file of at least 256 KiB. The host checks it against that path
in the filtered checkout. An executable-bit change reuses the same chunks
even when the file is inherited from a sealed snapshot.

For a modified file checked out from `/fwa-base`, Docker compares 256 KiB
blocks when at least 256 KiB remain. It sends changed blocks and references
to the rest. A one-byte edit normally transfers one block. Appending three
bytes at a block boundary sends three bytes plus metadata. Editing across
boundaries or shifting the rest of the file can change many blocks.

After the command exits and SQLite commits a partial write, the host
sends the changed blocks from the temporary result file to the loader.
It can then reuse the updated base on the next command without reading
the file from the workspace again. This costs local hashing and one
temporary block on the Docker engine. The loader uses `rm` to remove that
block and `truncate` when a file shrinks. If verification fails or the
two-second refresh budget expires, the host discards the cache. The saved
files and the command result survive. A full replacement or an uncached
edit is read from the workspace on the next checkout.

A copy or rename that matches a cached input can return its byte length
and checksum. The host matches these only against files the command
could read. The store shares the original chunks even when the command
also overwrites or removes the source. Later edits remain independent.

Other new files, small files and uncached edits return in full. Without
`sha256sum` the bridge sends the whole result. The tree size limit counts
all files including references. Update long-running sandbox workers
alongside the Node host before using block edits or copies. Older workers cannot
interpret the new publication request.

### What the Docker shell saves

Only the agent's `shell` uses native commands. File tools use the same tree.
Command hooks, the interactive terminal, `run_command`, `run_code` and
`run_python` keep their built-in executors. Use `shell` to invoke an image's
compiler or interpreter. Install dependencies in the image ahead of time.

Use [`fwa-fetch`](USAGE.md#authenticated-requests-from-programs) for HTTPS
requests through the agent's egress proxy. The container has no direct network.

Each call starts a fresh offline container with a policy-filtered copy under
`/workspace`. This must be the configured working directory. Use a trusted
Linux image without declared volumes, with `/bin/sh`, `timeout -k`, `base64`,
`find` supporting `-mindepth` and `-exec … {} +`, `mktemp`, `mkdir`, `chmod`,
`wc`, `cat`, `rmdir`, `mkfifo`, `base64 -w 0` and `dd` with
`iflag=fullblock`, `conv=fsync` and `status=none`. The Node host uses the configured Docker engine. Keep
`FWA_SANDBOX_URL` unset. See the [containment boundary](CONTAINMENT.md#docker-shell).

Regular files, executable status and directories under `/workspace` persist
even for a nonzero shell exit. Other permissions, environment variables,
processes and `/tmp` are ephemeral. Remove symbolic links and special files
before returning. The bridge limits a tree to 10,000 entries, 256 MiB of
file contents and 288 MiB of transfer per direction. Session limits also apply.
Budget for the checkout, a second copy of cached files and build products
on the daemon, plus one temporary response file in the session directory. The host checks complete file records
and sends changes to the workspace in batches of at most 256 KiB. Only one
upload can publish at a time. A new upload can supersede an unfinished one.
Review the tree before rerunning a command whose upload was superseded.
An invalid result, timeout before publication, policy denial or concurrent
tree change discards the batch. Inspect the current files before retrying.
After a lost response the files may already be saved. The host refuses
automatic replay of a dispatched native command.

## Rollout plan

1. Start locally with two disposable sessions. Set the agent limit from the memory
   available for active sandboxes. Exercise a long program and an idle restart.
2. Install a matching worker build on an SSH host or run the container smoke test.
   Check restart and recovery with a scratch project before sending private files.
3. Put workers behind private TLS ingress. Start with one realm per container.
   Set CPU, memory, scratch space, request timeouts and replica bounds, then run
   the scaling plan against a dedicated service. Increase capacity only after
   measuring peak memory, cold starts, transfer time and rejected connections.
4. Send new sessions to that endpoint. Drain old connections before rolling
   out a different build. Keep the previous worker image and agent backup until
   the replacement passes the recovery test.

## Local agent and local compute

Use the [Node installation](USAGE.md) on macOS or Linux. Private sessions are the
default. Supply the model credentials on the agent machine. For multiple conversations
use a different session name for each, or start the sessions server.

```sh
export FWA_SANDBOX_LIMIT=8 FWA_SANDBOX_IDLE_MS=60000
export FWA_TOKEN="$(openssl rand -hex 32)"
fwa serve --sessions --dir ./sessions --config config.json \
  --listen 127.0.0.1:8080 --token-env FWA_TOKEN --follow-queue 10000
```

| Setting | Default | Scope |
|---|---|---|
| `FWA_SANDBOX_URL` | unset, local child | Agent. `ssh://alias` or `wss://host/realm` enables remote compute |
| `FWA_SANDBOX_LIMIT` | 16 | Active and starting private realms per agent host, 1–1024 |
| `FWA_SANDBOX_IDLE_MS` | 60000 | Private idle time after readiness or the last completed request, 100–86400000 ms |
| `FWA_SANDBOX_TOKEN` | required for WebSocket | Separate shared worker credential, 32–256 token characters. Generate 32 random bytes in hex |
| `FWA_SANDBOX_CAPACITY` | 1 | Connections per WebSocket worker process, 1–1024, including connections awaiting authentication after upgrade |
| `FWA_SANDBOX_DRAIN_MS` | 8000 | WebSocket worker grace period after SIGTERM, 0–3600000 ms |
| `FWA_SANDBOX_BIND`, `PORT` | 127.0.0.1, 8080 | Worker listener. The container binds to 0.0.0.0 |

The same settings work for `fwa run`, `fwa serve` and `fwa mcp`. Embedders pass
them in `openNodeSession`'s `environment` and share that object across sessions
to share the limit. Set it before opening the first session. Unset the URL to
use local compute. `--local` selects local **inference** separately. Deno continues
to use local realms. Named sandboxes remain an explicit choice for sharing
and cannot be combined with remote placement.

The first open prepares the workspace. Idle compute drops to zero even with a
browser tab connected. A pending request, including a program waiting for a host
tool, keeps its realm alive. Concurrent requests after idle wait for the old
link to release its slot and share one start. A local wake fails if its workspace
file has disappeared, is empty or is no longer a regular file.
At capacity the agent returns an error. A full worker refuses the upgrade with
HTTP 503. The client retries a failed upgrade twice before sending credentials.
Provision headroom for bursts. A slow cloud scaling policy can take longer than
these retries. No request in flight is automatically replayed by the transport.
The [recovery path](ARCHITECTURE.md#one-workspace-failure-end-to-end) bounds
each wake to one shared start attempt. A link has two minutes by default to
announce readiness. A new private realm must reopen the previous root. A
fault invalidates the connection and discards any unacknowledged transfer.

Stopping a program before dispatch cancels just that program. A second request
waiting for the same worker can continue. In a named sandbox a queued stop removes
the program from the shared queue. Once the program has been sent, cancellation
depends on the executor and the configured grace period (design 7.1).

### Restarting a named sandbox

Restart the broker and reconnect clients on the same build. Protocol 11
adds `Slice` reads so transferring a byte range no longer needs a file-wide
line count. Partial slices report `PartialBytes`. The existing `Bytes` request
continues to include line counts for partial reads. Update remote workers alongside the broker.
Imported files arrive on a private fork. The workspace records unfinished
files on disk and verifies the scanned checksum before accepting the last
piece. If another member changes the tree while a copy runs, the import is
dropped. Retry when the tree is idle.
A pre-upgrade import interrupted during an in-place copy may have left some
files in the shared tree. The recovery message flags these for inspection.
Automatic rollback could erase another member's changes.
Keep its records and workspace together when moving or restoring a sandbox.
A shared snapshot changes which layer holds the writable tree. Startup checks
the recorded tree ID and rejects a missing or sealed tree. A failure during
[rewind recovery](ARCHITECTURE.md#shared-rewinds-across-two-databases)
prevents joins until the broker can read the workspace and write its records.
Check the sandbox log and available storage before restarting. A connection
lost while staging mounts must start the replacement again from the beginning.

## SSH or a single cloud VM

Use a dedicated unprivileged worker account on a trusted macOS or Linux host,
including EC2, Compute Engine or Azure VMs. Install the same checkout and Node
version as the agent (CI uses 26.15.0), then `pnpm install --frozen-lockfile`.
Install this executable as `fwa-sandbox-worker` on the remote noninteractive
PATH, adjusting the two absolute paths. Keep the checkout read-only to the worker.

```sh
#!/bin/sh
cd /opt/fwa || exit 1
exec /usr/local/bin/node scripts/sandbox-worker.ts --stdio
```

Set the user, host, port and key in the agent machine's SSH config. Verify the
server host key independently and provision known_hosts before running unattended.
Restrict the account's key to the worker command and disable forwarding and PTYs.
Keep login output off stdout. The client runs OpenSSH in batch mode, requires host
key checking, disables forwarding and uses the fixed command above.

```sh
export FWA_SANDBOX_URL=ssh://worker-east
node scripts/with-temp.ts node scripts/smoke-sandbox.ts
fwa run --dir ./sessions/one --config config.json "Create and test hello.py"
```

Each connection starts one worker. On a shared SSH machine also set OS resource
limits and a per-account session limit. The agent-side limit applies to one agent
host. Use a managed VM group and a WebSocket endpoint below to scale machine count.

## Containers and VM groups

Build the image from the repository root on the target architecture. Publish it
to your private registry and use the same immutable digest across replicas.
Run `bash scripts/test-sandbox-image.sh` to exercise two real connections locally.

```sh
docker build -f scripts/sandbox.Dockerfile -t fwa-worker .
export FWA_SANDBOX_TOKEN="$(openssl rand -hex 32)"
docker run --rm --read-only --mount type=volume,dst=/tmp --cap-drop ALL \
  -p 127.0.0.1:8181:8080 -e FWA_SANDBOX_TOKEN fwa-worker
```

For a local test, share the token with the agent and use
`ws://127.0.0.1:8181/realm`. Plaintext is accepted only on numeric loopback.
For a cloud deployment supply the token from the platform secret manager,
restrict ingress to agent networks, terminate TLS at the ingress and forward
HTTP/1.1 upgrades on `/realm`. The worker
authenticates the first WebSocket message before accepting workspace data.
An ingress requiring its own HTTP Authorization header needs a trusted gateway
or tunnel that supplies it. Keep the worker away from cloud management credentials,
host mounts, Docker sockets and other tenants. Treat it as trusted with every
file in the workspace, including deleted data retained in database pages.

### Readiness and scale-in

Use `GET /health` for liveness. It stays at 200 while the listener serves existing
sessions. Use `GET /ready` for routing new connections. It returns 200 with a free
slot and 503 at capacity or during drain. A probe reserves no slot. The worker
checks capacity again at upgrade and returns 503 if another client got there
first. Keep capacity probes separate from health checks that replace an instance
on failure, especially with a single slot.

On SIGTERM the worker refuses new sessions immediately. Existing connections
can finish requests and publish commits until they disconnect or the grace
period expires. Set `FWA_SANDBOX_DRAIN_MS` below the platform's shutdown limit,
leaving time for cleanup. A value of zero, SIGINT or a second SIGTERM forces
an immediate stop. The grace period covers whole connections, including idle
time. The default agent idle timeout exceeds the default drain period. At a
forced disconnect the agent keeps the last acknowledged replica. An in-flight
operation can fail with unknown outcome and is never automatically replayed.

### Deployment targets

| Platform | Dedicated deployment target and scaling signal |
|---|---|
| AWS ECS | Run the image as a service on Fargate or EC2, inject the worker token via task secrets and route the service through an [Application Load Balancer](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-listeners.html). Use HTTP/1.1 targets on port 8080. [Service scaling](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-auto-scaling.html) targets 55% CPU and memory. |
| Google Cloud Run | Deploy the image as a [WebSocket service](https://cloud.google.com/run/docs/triggering/websockets) with internal ingress and a secret environment reference. The plan selects one concurrent request per instance, HTTP/1.1 and the 3600 second request timeout. A connection can end at this limit even during a program. |
| Azure Container Apps (ACA) | Deploy the image with [internal HTTP ingress](https://learn.microsoft.com/en-us/azure/container-apps/ingress-overview), port 8080 and a secret reference. Use a single active revision. The [HTTP rule](https://learn.microsoft.com/en-us/azure/container-apps/scale-app) targets one concurrent request per replica. |
| AWS EC2 | Install the image in a launch template behind an ALB. An [Auto Scaling group](https://docs.aws.amazon.com/autoscaling/ec2/userguide/as-scaling-target-tracking.html) targets 55% CPU. |
| Google Compute Engine | Use a regional [managed instance group](https://cloud.google.com/compute/docs/autoscaler/scaling-cpu) behind an HTTPS load balancer, with a template starting the container. Target 55% CPU. |
| Azure VMs | Use a VM scale set behind an HTTPS gateway. The [Azure Monitor profile](https://learn.microsoft.com/en-us/rest/api/monitor/autoscale-settings/create-or-update?view=rest-monitor-2022-10-01) adds a VM above 55% average CPU over five minutes and removes one below 25% over fifteen minutes. |

Set `FWA_SANDBOX_URL=wss://workers.example.org/realm` on the agent and run
the smoke command above. It sends a disposable session including the build's
`/self` mount, writes a file, disconnects, reopens and checks the contents.

### Apply a scaling plan

Use existing dedicated services, load balancers, registries and network policies.
The [planner](../scripts/scale-sandboxes.ts) configures their autoscaling.
It never creates networks, supplies secrets or grants access. Save **one** line
as `fleet.json` with your resource names, region and limits.

```jsonl
{"kind":"ecs","cluster":"agents","name":"workers","region":"us-east-1","min":1,"max":8}
{"kind":"ec2","name":"worker-group","region":"us-east-1","min":1,"max":8}
{"kind":"run","project":"my-project","name":"workers","region":"us-central1","min":0,"max":8}
{"kind":"gce","project":"my-project","name":"worker-group","region":"us-central1","min":1,"max":8}
{"kind":"aca","subscription":"SUBSCRIPTION-ID","group":"agents","name":"workers","region":"eastus","min":0,"max":8}
{"kind":"vmss","subscription":"SUBSCRIPTION-ID","group":"agents","name":"workers","region":"eastus","min":1,"max":8}
```

```sh
node scripts/scale-sandboxes.ts fleet.json
node scripts/scale-sandboxes.ts fleet.json --apply
```

The first command prints argument arrays offline. The second runs the AWS CLI v2,
gcloud or Azure CLI in the operator's current account. ACA uses the resource group's
app location. Use explicit cloud profiles or service identities with scoped permissions.
Record existing policies before applying. This changes live limits, may create revisions
or replace policies, and can incur charges. Multiple calls are sequential and can
partially succeed. Inspect the provider's state after an error. Reapply the previous
plan or restore the original settings to roll back. Scale-to-zero is available in
the Run and ACA plans. A CPU threshold does not measure waiting connections.
Set enough minimum capacity for low-CPU traffic, monitor refusals and tune the
provider policies for your workload.

### Local cloud tests

`bash scripts/test-sandbox-aws.sh` runs both [sockerless-cloud](https://github.com/e6qu/sockerless-cloud)
and [Floci](https://github.com/floci-io/floci) serially with pinned images. To
reproduce a single failure pass `sockerless-cloud` or `floci`. CI runs both as
independent jobs with the same script and no fail-fast. Each starts a fresh
emulator on a random loopback port, provisions the same ECS service and EC2
group, applies the same scaling plans and reads back the replica bounds and
policy names. The AWS CLI uses fake credentials. No host files or Docker socket
are mounted. These tests cover control plane requests. The separate image test
runs the actual worker. Neither test measures live cloud scaling latency.

## Cloud inference on the agent

Start with the model JSON in [USAGE.md](USAGE.md#model-sources). Replace
`provider`, `model`, `baseUrl` and the prices. Use the actual model's input,
output and cache prices. Generate a complete policy using the variable **name**,
then supply its value to the agent only. The built-in proxy binds each credential
to the exact POST endpoint. Use models with tool calling and usage reporting.

| Provider | Example base URL and model | Authentication |
|---|---|---|
| [Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html) | `https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1` and a supported model ID such as `openai.gpt-oss-120b-1:0` | A Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`. This adapter does not sign SigV4 requests. |
| [Vertex AI](https://docs.cloud.google.com/gemini/platform/models/migrate/openai/auth-and-credentials) | `https://aiplatform.googleapis.com/v1/projects/PROJECT/locations/global/endpoints/openapi` and `google/MODEL-ID` | OAuth access token for a principal with inference permission on the project |
| [Azure OpenAI / Foundry](https://learn.microsoft.com/en-us/azure/foundry/openai/latest) | `https://RESOURCE.openai.azure.com/openai/v1` with the lowercase resource hostname and your deployment name | Resource API key or Entra bearer token |

```sh
node scripts/model-config.ts bedrock.json AWS_BEARER_TOKEN_BEDROCK bearer > bedrock.config.json
node scripts/model-config.ts vertex.json VERTEX_ACCESS_TOKEN bearer > vertex.config.json
node scripts/model-config.ts azure.json AZURE_OPENAI_API_KEY api-key > azure.config.json
node scripts/model-config.ts azure.json AZURE_ACCESS_TOKEN bearer > entra.config.json

export VERTEX_ACCESS_TOKEN="$(gcloud auth print-access-token)"
export AZURE_ACCESS_TOKEN="$(az account get-access-token --resource https://cognitiveservices.azure.com/ --query accessToken -o tsv)"
fwa policy --config vertex.config.json
fwa run --config vertex.config.json --dir ./sessions/vertex "Write hello.py and run it."
```

Run only the commands for the chosen provider. OAuth tokens expire. For unattended
operation use a launcher that renews credentials before reopening the session, or
an authenticated proxy that refreshes upstream credentials. The process reads its
own environment. Changing a parent shell's variables cannot rotate a running
server's tokens. Keep the model key, worker token and client server token distinct.

## Recovery and operational limits

- The agent keeps one authoritative replica per remote session under
  `workspace/workspace.sqlite`. It uses a different schema from a local realm.
  Placement is recorded. Reopening with the wrong mode or a missing workspace
  fails closed. A new endpoint can resume a remote session. A session fork
  copies the replica with the other databases. Back up the entire stopped session.
- A private session saves the original root ID in `session.sqlite`. The public
  ID of the current base can change during a depth merge. The stored root
  continues to identify the workspace across that change. A local realm
  verifies it on reopen. A remote session checks it against the replica before
  connecting. Older sessions save this ID on the first successful workspace open
  after upgrade. If you see `workspace root changed`, restore the matching session
  and workspace together. A fork or an older snapshot can share that root ID.
  This check cannot establish freshness or detect every possible file swap.
- Upgrade remote workers before upgrading agents. On restore the agent sends
  the saved identity in a `P` frame before the blocks. An old worker can
  reject that frame. The new realm checks the pin against the restored
  workspace. For legacy images with a different current base and no identity
  metadata, adoption requires a recorded depth merge of that exact ID.
- The worker restores into a fresh private directory and starts the same Node
  permission-confined realm as a local session, with an empty child environment.
  The supervisor uses [SQLite backup](https://nodejs.org/api/sqlite.html#sqlitebackupsourcedb-path-options)
  in a read transaction to copy a consistent image to disk. It releases the
  transaction before streaming changed 64 KiB blocks. The agent checks ordered indices, lengths
  and a SHA-256 manifest. The delta stays uncommitted until the agent validates
  the next reply. A disconnect even after the checksum rolls back that delta.
- On startup the agent requires a sealed image and a `Ready` reply reporting
  `Created` for a new workspace or `Opened` for an existing one. It saves the root
  layer ID with the image and checks it on every reopen. Older replicas acquire
  this ID on the first successful reopen. A root ID can repeat across databases.
  The digest detects corruption and the ID checks consistency. Both rely on a
  trusted worker to restore the requested workspace and execute correctly.
- Later replies must match a dispatched request ID and its expected reply type.
  A program sends `Started` at most once and must do so before any host call.
  A stop while queued can finish without `Started`. The agent commits any
  verified delta before delivering a matching reply, including a request fault
  since the operation may already have changed the workspace.
- A lost link fails outstanding requests. Check uncertain side effects before
  retrying. The next workspace request restores from the last local commit.
  A worker can lose unreplicated writes. There is no guarantee of exactly-once
  external effects. Budget for a full image upload on each wake and a full
  disk copy and scan after changes. Set the worker's `TMPDIR` to disk-backed
  scratch with room for the live database, its WAL and a snapshot per active
  workspace. Memory-backed scratch counts against the worker's RAM limit.
  Remote limits are 256 MiB per workspace image
  and 64 MiB per frame. Use local compute for larger workspaces.
- The worker removes scratch space on disconnect and kills abandoned realms
  after 90 seconds without traffic. The agent sends a heartbeat every 20 seconds.
  Use ephemeral local scratch, set OS or container quotas and arrange cleanup
  after a supervisor crash. A private session can keep its agent-side state and
  SQLite connections while the sandbox is asleep. Scaling compute does not
  provide high availability for the agent host.
