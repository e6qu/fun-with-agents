# Using fun-with-agents

How to run the agent, work on a project with it, and read what it did: the commands and options of
each host, checked against their option parsing. `fwa help` prints every command with its options;
DESIGN [28](DESIGN.md#28-shared-sandboxes-d49) to [31](DESIGN.md#31-observability-ob1-to-ob6-d55)
specify them. [HARNESS.md](HARNESS.md) says how the parts fit together, and
[INTEROP.md](INTEROP.md) how to use them with other agents. Try it in
[the demo](https://e6qu.github.io/fun-with-agents/demo/). Below, `fwa` is the Node host's CLI:

```bash
alias fwa='node packages/hosts/host-node/src/cli/cli.ts'
```

## Choosing a workspace and shell

Use `--workspace NAME --workspaces DIR` to share files. Give each conversation
a separate `--session` under `--dir`. On Node choose `--environment wasm`,
`--environment docker:IMAGE` or a profile file. The
[workspace walkthrough](SANDBOXES.md#workspaces-and-environments) shows how
to create, inspect, reopen and stop a workspace and switch toolchains while retaining the same conversation.

## Setting policy

The agent always works unattended, including in `chat`. There is no approval switch. Each call
runs if policy allows it. A denial names the rule, and the agent can continue with other work.
For a batch job, give `fwa run` its prompt on the command line and use its exit code.
A model refusal, a reply cut short by the model’s token limit, or an empty final answer
ends the run with exit code 3. With `--json-schema`, stdout stays empty even if the partial
text would pass validation. You can send a new prompt in the same session.

A transient provider error can trigger a retry until the first piece of reply text reaches
the client. If the stream fails after that, the turn fails so the client never receives
two answers joined together. Internal summaries stay in the session log.

A session that has exhausted a session-wide limit or halted during recovery refuses
new prompts immediately. Use a new session directory to continue. The CLI exits with
code 1 for a refused prompt, and the API and MCP return an error to the caller.

Set policy directly by editing the JSON file you pass to `--config`. Each role has tools and
path permissions. The `egress` rules control network requests and `project.protectedPaths`
protects specific files. Run `fwa policy --config <file>` to check the file and print the rules.

You can also ask the agent to edit a copy. For example, with `ANTHROPIC_API_KEY` set in the
environment, these commands prepare a configuration that makes `notes.txt` read-only for all roles.
Keep secret values out of the copy. The example uses environment variable names.

```bash
mkdir policy
cp examples/config.claude.json policy/config.json
fwa import ./policy --config examples/config.claude.json --dir ./editing
fwa run --config examples/config.claude.json --dir ./editing \
  "In config.json add notes.txt to project.protectedPaths as ReadOnly for all roles. Leave everything else unchanged."
fwa export --to ./policy --config examples/config.claude.json --dir ./editing
fwa policy --config ./policy/config.json
```

Editing a workspace file leaves the running agent's permissions unchanged. Select the exported
file for a new run with `fwa run --config ./policy/config.json --dir ./fresh "Write draft.txt"`.

## Local models

The Node CLI on macOS and Linux can discover running servers. Start the server with a
tool-capable model. Discovery only reads metadata. It never launches a server or downloads
weights. A server may load the selected model when it receives the first prompt.

```bash
fwa local
fwa local --json
fwa run --local --dir ./sessions --session work "Write hello.py and read it back."
fwa sessions fork work copy --dir ./sessions
fwa chat --local --dir ./sessions --session copy
```

`--local` selects the first available model in the following order. It saves the provider,
model ID and loopback address in `local-model.json` in the session directory. A fork
inherits its own copy even if the server is offline. On resume, `--local` checks only
the saved endpoint. If the ID is missing or now marked as remote, the run stops before
sending the conversation. Restore the model or start a new session. The agent never
prompts for a replacement or falls back to a hosted API. Sessions using `--config`
skip discovery and these catalog checks.

| Provider | Port | Discovery and selection |
| --- | --- | --- |
| [Ollama](https://docs.ollama.com/api/tags) (`ollama`) | 11434 | Prioritizes [running models](https://docs.ollama.com/api/ps). Skips models marked as remote or cloud in either catalog. When the [catalog reports capabilities](https://github.com/ollama/ollama/blob/main/api/types.go), requires both completion and tool calling. |
| [LM Studio](https://lmstudio.ai/docs/developer/rest/list) (`lmstudio`) | 1234 | Prefers loaded LLM instances and uses the model key if no instance ID is usable. Skips embeddings and models marked as lacking tool training. Falls back to the [OpenAI-compatible catalog](https://lmstudio.ai/docs/developer/openai-compat) on older servers. |
| [MLX LM](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/server.py) (`mlx`) | 8080 | Start `mlx_lm.server --model <model>` directly. The agent checks the Python server header, `/v1/models` and `/health`. It uses `default_model` to avoid loading a different model from the cache listing. |
| [puny-local-ai](https://github.com/e6qu/puny-local-ai) (`puny`) | 8081 | Start `./bin/serve-qwen` on Apple Silicon. The agent recognizes Puny's `default_model` entry in `/v1/models` and uses the guarded server directly. |

To choose a provider, model or custom port, generate a configuration. With multiple models
in the same group, IDs sort alphabetically. Use the ID printed by `fwa local`.

```bash
fwa local --provider ollama --model qwen3:8b --config > local.json
fwa policy --config local.json
fwa run --config local.json --dir ./chosen "Write a unit test."
fwa local --provider puny --port 8081 --config > puny.json
```

The local starter keeps the example's tool grants and adds `tool_search` to each role.
When every role uses a local model and has `tool_search`, the first request offers up to
eight tools. The model can load the rest by exact name or keyword within its role's grants.
The starter requests compaction at 4,096 tokens and limits replies to 2,048 tokens. For
MLX and Puny, `effort: "low"` asks the model template to turn off thinking. Set another
effort to use the template default. Edit the configuration to adjust policy, limits or
pricing. Local prices start at zero and the agent still counts tokens. Tool permissions, including separate package registry grants,
remain in effect. Choosing a local model does not make every tool offline.

Trust the processes listening on these ports before sending them workspace data.
Catalog checks cannot verify which weights a server uses for an ID such as `default_model`.
Raw MLX LM can report healthy even without a default model, so supply `--model` at startup.

Local inference uses keyless HTTP Chat Completions on `127.0.0.1` with a reported usage count.
Only a direct model POST can use the configured route. The egress policy and logs call it
`<provider>-<port>.fwa-local.invalid`. The host maps that name to loopback without DNS,
proxy settings, redirects or API keys. Tools cannot use the route to contact the server.
Servers requiring authentication need a separately configured HTTPS proxy.

## Model sources

Each role and the reviewer can use a different model. For direct Anthropic and OpenAI access,
start with the existing examples. To create a complete configuration for one source, save a model
as `model.json`. This example uses a custom OpenAI-compatible proxy. Replace the host, model ID
and **illustrative prices** before running. Prices are millionths of a US dollar per million tokens,
so `1000000` means $1 per million. These figures drive the agent's spending limits.

```json
{
  "provider": "chat-completions",
  "baseUrl": "https://proxy.example.net/team/v1",
  "model": "team/instruct",
  "maxOutputTokens": 4096,
  "effort": "medium",
  "pricing": {
    "inputPerMillion": 1000000,
    "outputPerMillion": 2000000,
    "cacheReadPerMillion": 500000,
    "cacheWritePerMillion": 1000000
  }
}
```

From the repository root, pass the **name** of an environment variable and the authentication
scheme. Only the run needs the secret in its environment.

```bash
node scripts/model-config.ts model.json TEAM_API_KEY bearer > config.json
fwa policy --config config.json
fwa run --config config.json --dir ./session "Write hello.py and run it."
```

The generator starts from `examples/config.claude.json`, sets every role and the reviewer to this
model, and binds the credential to POST requests on the exact model host and path. Review the
remaining tools, network rules and budgets before use. To mix sources, keep each role's model,
grant and credential binding together in the configuration.

| `provider` | `baseUrl` and model selection | Example variable and scheme |
| --- | --- | --- |
| `anthropic` | Omit the URL. Uses Anthropic Messages at `api.anthropic.com`. | `ANTHROPIC_API_KEY bearer` |
| `openai` | Omit the URL. Uses OpenAI Responses at `api.openai.com`. | `OPENAI_API_KEY bearer` |
| [`kimi`](https://www.kimi.com/en/help/kimi-code/membership-guide) | Defaults to `https://api.kimi.ai/coding` for Kimi Code with `kimi-for-coding`. For China use `https://api.kimi.com/coding`. | `KIMI_API_KEY bearer` |
| [`glm`](https://docs.z.ai/devpack/tool/others) | Defaults to `https://api.z.ai/api/anthropic` for Z.ai Coding Plan, for example `glm-5.3-flash`. | `ZAI_API_KEY bearer` |
| [`minimax`](https://platform.minimax.io/docs/api-reference/text-anthropic-api) | Defaults to `https://api.minimax.io/anthropic`. Use a MiniMax model available to your account. | `MINIMAX_API_KEY bearer` |
| [`qwen`](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope) | Use your Model Studio workspace and region, for example `https://workspace.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`. | `DASHSCOPE_API_KEY bearer` |
| [`bedrock`](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html) | Use the regional Amazon Bedrock endpoint, for example `https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1`, with a Chat Completions model ID. | `AWS_BEARER_TOKEN_BEDROCK bearer` |
| [`vertex`](https://docs.cloud.google.com/gemini/platform/models/migrate/openai/auth-and-credentials) | Use the Google Vertex AI project and location, for example `https://us-central1-aiplatform.googleapis.com/v1beta1/projects/PROJECT/locations/us-central1/endpoints/openapi`, with a model such as `google/gemini-2.5-flash`. | `VERTEX_ACCESS_TOKEN bearer` |
| [`azure`](https://learn.microsoft.com/en-us/azure/foundry/openai/latest) | Use `https://resource.openai.azure.com/openai/v1` or `https://resource.services.ai.azure.com/openai/v1`. Set `model` to the deployment name. | `AZURE_OPENAI_API_KEY api-key` or `AZURE_ACCESS_TOKEN bearer` |
| `messages` | Custom Anthropic-compatible proxy. The SDK appends `/v1/messages`. | `TEAM_API_KEY x-api-key` |
| `responses` | Custom OpenAI Responses proxy. Include the version prefix. The SDK appends `/responses`. | `TEAM_API_KEY bearer` |
| `chat-completions` | Custom OpenAI Chat Completions proxy. Include the version prefix. The SDK appends `/chat/completions`. | `TEAM_API_KEY bearer` |

For example, to switch the example to Kimi Code, set `provider` to `kimi`, set `model` to
`kimi-for-coding`, remove `baseUrl`, update the prices and regenerate with `KIMI_API_KEY bearer`.

- For remote models, supply an HTTPS base URL with a lowercase DNS host on the default port. Keep credentials,
  query strings and fragments out of it. The session log records model addresses.
- `bearer` sends an Authorization bearer token. `api-key` and `x-api-key` send the raw key in
  the named header. For Bedrock use a Bedrock API key. For Vertex AI or Microsoft Entra, have
  the launcher supply a valid OAuth access token for the run. The generator provides no AWS
  SigV4 signing or automatic cloud token renewal.
- Choose a model with tool calling and usage reporting. Kimi, GLM and MiniMax use streamed
  Messages. Qwen and `chat-completions` use streaming with `stream_options.include_usage`.
  Responses proxies must also stream. Bedrock, Vertex AI and Azure use complete Chat Completions
  replies to retain usage and tool metadata. Only direct Anthropic and OpenAI requests send
  the configured reasoning effort.
- These settings select upstream APIs for the agent. The separate `fwa egress serve` command
  still exposes its two fixed routes for external clients.

For runnable authentication examples see [cloud inference](SANDBOXES.md#cloud-inference-on-the-agent).

## Running a session

On Node, private sandboxes sleep after a minute of inactivity and wake on demand.
[Scaling private sandboxes](SANDBOXES.md) covers capacity, remote hosts over SSH,
ECS, Cloud Run, Azure Container Apps and VM groups. Set placement before creating
the session. Model selection is independent of sandbox placement.

```bash
ANTHROPIC_API_KEY=... fwa run --config examples/config.claude.json --dir ./session "Write hello.py and run it."
```

`chat` in place of `run` gives a prompt; `log` prints the session's events. The configuration names
the environment variable each secret is read from; only the egress proxy reads it. `examples/` holds
configurations for Claude, OpenAI, a small model, decision models, self-improvement and the browser.
They take from the project:

- **Instruction files**: every `AGENTS.md` from the working directory (`/workspace`) up to the
  walk's root (`instructionFiles`), read as data.
- **Skills**: a directory with only a `SKILL.md` is enough; its `allowed-tools` limits what the
  agent may call until the turn ends.
- **Prompt templates**: each `<name>.md` in `/workspace/prompts` (`promptTemplates`). `/name args`
  in `chat` or the web client sends it, with `$ARGUMENTS` or `$1` to `$9` filled in. An unknown
  command is refused with the list; a leading `//` sends one `/` as text.

In `chat`:

| Input | Effect |
|---|---|
| A line typed while a turn runs | Steers the turn |
| `/interrupt <text>` | Steers it, and skips the tool calls the turn has not run yet |
| `/later <text>` | Waits for the turn to end, then starts the next |
| `/stop` | Stops the turn |
| `/model` | Names the model and the others the configuration's roles name, of any provider the main agent's role may reach |
| `/model <name>` | Switches the main agent to one of them once no turn is running. `/model <provider>/<name>` when two providers have the name |
| `/usage` | Tokens and cost so far; `chat` also writes them after each turn |
| `/decisions` | The decision hooks and the judge's setting, changed for this session (`/decisions help`) |
| Ctrl-C | Stops the turn; a second ends the process. At the prompt, ends the chat |

`run` options:

- `--goal <file>`: the prompt is a goal; while a check in the file fails, the agent is told which
  and keeps working.
- `--json-schema <file>`: the final answer must be one JSON value conforming to the schema.
- `--image <file>`, once per image (also for `chat`'s first message; not with `--goal`).
- `--events jsonl`: every event as a line of JSON on standard output; not with `--json-schema`.
- Given no prompt, `run` reads it from standard input. It exits with a code for each way a turn ends
  (`fwa help` lists them).

Every session command also takes `--session <name>` (a named session in a directory of sessions),
`--sandbox <name> --sandboxes <directory>` ([below](#named-sandboxes)) and `--trace` (each signal to
standard error as well).

### Deno

A launcher starts the same command line with permissions worked out from the configuration: only the
directories and files the command names.

```bash
deno run --no-prompt --allow-read=examples/config.claude.json --allow-run="$(command -v deno)" packages/hosts/host-node/src/cli/deno-launch.ts run --config examples/config.claude.json --dir ./session "Add a test for parseDate"
```

For an external hooks file, set `hooksFile` to an object such as
`{"kind":"File","path":"/absolute/path/hooks.json"}`. Give the launcher read access
to both files, for example `--allow-read=examples/config.claude.json,/absolute/path/hooks.json`.
This applies to `policy`, `sandbox verify`, and commands that open a session. A missing
grant stops startup. The launcher passes the named file to the child without
granting its parent directory.

## Working on a project

Import a project, let the agent work, review its changes and take them out
([DESIGN 30](DESIGN.md#30-working-on-a-project-pj1-to-pj9-d56)):

```mermaid
flowchart LR
  accTitle: Working on a project
  accDescr: fwa import copies the project into the workspace, the agent works there, fwa diff shows the changes, and fwa export writes a patch or the files back unless the directory changed since the import.
  dir["Project directory"] -- "fwa import" --> ws["Session workspace"]
  ws -- "fwa chat or run" --> ws
  ws -- "fwa diff" --> review["Your review"]
  review -- "fwa export --patch" --> patch["A patch for git apply"]
  review -- "fwa export --to" --> changed{"Directory changed since the import?"}
  changed -- no --> dir
  changed -- "yes: nothing written, changes listed" --> review
```

The import leaves out what `.gitignore` files name, and refuses a symbolic link that leads out of
the directory. Only these commands touch the directory; the agent never does.

If the workspace adds both `Notes.txt` and `notes.txt`, `export --to` checks whether the destination
can store both names. On a case-insensitive volume it reports the collision before writing any
project files. Rename one file in the workspace or export a patch.

```bash
fwa import ~/code/app --config examples/config.claude.json --dir ./session
ANTHROPIC_API_KEY=... fwa chat --config examples/config.claude.json --dir ./session
fwa diff --stat --config examples/config.claude.json --dir ./session
fwa export --patch changes.patch --config examples/config.claude.json --dir ./session
fwa export --to ~/code/app --config examples/config.claude.json --dir ./session
```

`fwa import` and `fwa mcp serve --project` read regular file contents in
pieces of at most 256 KiB. They wait for each piece to reach the workspace
before reading more. Keep the source directory idle during the copy. If the
bytes or executable status differ from the scan, the import fails and the
previous workspace stays available. A restart discards a partial upload.
After an interruption, check `fwa diff` before starting another import.

An imported executable script such as `./build.sh` can run directly in a Docker image
that provides its interpreter. Running `chmod +x build.sh` in Docker also appears in
`fwa diff` and both export formats, even if the script text stays the same. Import
tracks the owner execute bit, as Git does. It does not copy ownership or ACLs.

Use `fwa diff --stat` for counts without building a patch. For a small edit
to a large file the comparison skips unchanged leading and trailing lines.
For edits far apart, it compares pages and loads the lines each hunk
needs. It may read parts of the file more than once. `fwa diff` and
`fwa turns <n>` stage the patch in a private, unlinked file before
printing. Leave room for the output on the session volume.
The agent can
also narrow its `diff` tool to `paths` globs. Hidden files, files outside
the globs and files the role cannot read are skipped before the tool asks
for contents. If another conversation changes the comparison during review,
retry the diff. The two conversations still have separate histories.

`export --to` reads changed files in pieces of at most 256 KiB and stages
them on disk. Leave room on the destination volume for the changed file
contents and one temporary copy of the largest file. `export --patch` uses
the same bounded reads to stream text and compressed binary changes into
a temporary file beside the requested patch. It replaces the patch only
after the workspace check succeeds. Patch and `--pi-session` outputs are
owner-only (`0600`). Use a new path or a readable regular file. Both commands
check for changes to the output and read back the staged bytes before rename.
The Deno launcher grants access to the named output and one randomly named
sibling. Upgrade long-running sandbox workers with the host for the
`DiffFiles` request used by both commands.

Keep the checkout and output paths idle during export. An external process
can still change a path between the final check and rename. Both `--patch`
and `--to` recheck the workspace
change list after reading the files. If a conversation changes a file, its
mode or the set of changed paths during staging, review `fwa diff` and retry.
The final check takes a snapshot of metadata and releases the workspace.
Later changes belong to a future export. Each checkout file is replaced
separately. After an interruption,
repeat the same command with the same session and destination. It skips completed
files and checks any recorded temporary file before removing it. If the file has
been replaced or linked elsewhere, the command leaves it alone. A nonempty
temporary file must match the recorded contents or a prefix verified against
the same workspace version. A retry leaves unverifiable data in place,
including nonempty files with older records that lack a content hash.
Inspect the reported path and move the unexpected file somewhere safe
before retrying. A killed patch or transcript writer can leave a private
`.fwa-export-…` file beside its output. Those files have no checkout record
and are never cleaned by guessing from the filename.

### npm packages

`npm_install` puts a directory's npm dependencies into its `node_modules`, from its lock file if it
has one, else resolved against the registry as `npm install` would ([DESIGN 7.6](DESIGN.md#76-npm-packages)). No install script
runs and nothing is linked into `node_modules/.bin`; the result names the packages that need a
native build, which cannot be used here. The registry is configuration, and nothing has a default:

```json
"npm": { "kind": "Registry", "url": "https://registry.npmjs.org/",
         "maxPackages": 2500, "maxDownloadBytes": 300000000, "maxUnpackedBytes": 1500000000 }
```

- `url` is an `https://` address ending in `/`. Every packument and tarball is fetched from it, even
  when a lock names another registry; the lock's integrity still decides what is accepted.
- `maxPackages` is the most packages one install may place, `maxDownloadBytes` what all its
  downloads together may come to, and `maxUnpackedBytes` the size of the files of `node_modules`.
  Each ends an install with a failure that says how far it got; calling it again continues.
- An egress rule must let the role reach the registry. The examples have one, for `lead` and
  `implementer`:

  ```json
  { "id": "npm-registry", "roles": ["lead", "implementer"], "host": "registry.npmjs.org",
    "methods": ["GET"], "pathPrefix": "/" }
  ```

- Each package is one request and each packument another, and both count against the egress
  budgets: the examples allow 6,000 requests a session, and a project as large as prettier's makes
  about 2,000. A private registry's token is a secret bound to its host, like any other.
- `"npm": { "kind": "Off" }` refuses the tool with a denial that says no registry is configured.

### Protected paths

`project.protectedPaths` lists the files the agent may not change or see; nothing else is protected.
Each entry has a pattern from the project's root (`*` within a segment, `**` across any), an effect
and roles. A pattern matches in any letter case, as on macOS or Windows: `.env` covers `.ENV` too.

| Effect | Meaning |
|---|---|
| `ReadOnly` | No tool or program of those roles, or of the agents they start, may write, rename, remove or change the mode of a matching file. The agent is told to put the change in its final answer as a suggested diff, and `export` refuses such a change should one get past. |
| `Hidden` | `import` leaves a matching file out and lists it, and `export` never touches it, so the agent never sees it. Its roles must be `{"kind": "All"}`. |

The examples protect only the `CODEOWNERS` files and hide secrets (`.env` files, keys, `.npmrc`,
`.pypirc`). To lock the CI pipelines against every agent, or against all roles but the lead:

```json
{ "pattern": ".github/workflows/**", "effect": "ReadOnly", "roles": { "kind": "All" } }
{ "pattern": ".github/workflows/**", "effect": "ReadOnly", "roles": { "kind": "Only", "names": ["implementer", "reviewer", "reader", "searcher", "test-runner"] } }
```

`fwa policy --config <file>` lists them with what each means. This repository's own protected paths
are a different list ([CONTRIBUTING.md](../CONTRIBUTING.md#classifying-a-new-path)).

### Snapshots and rewind

`project.turnSnapshots` says when a turn starts with a snapshot of the files: `Interval` (five
minutes) in the Node examples, `Off` in the browser ones (no `rewind` there). `retention` keeps the
newest `keepRecent`, thins older ones to one per `olderEveryMs`, and merges the oldest while all
hold more than `maxBytes`. Files are stored in content-defined chunks, so a small edit stores only
the chunks around it. `filesystem.chunking` sets their lengths in bytes (min < average < max, the
average a power of two).

```json
"turnSnapshots": { "kind": "Interval", "minIntervalMs": 300000 },
"turnSnapshots": { "kind": "EachTurn" },
"turnSnapshots": { "kind": "Off" },
"retention": { "keepRecent": 8, "olderEveryMs": 3600000, "maxBytes": 1073741824 },
"chunking": { "minBytes": 16384, "averageBytes": 65536, "maxBytes": 262144 },
```

| Command | What it does |
|---|---|
| `turns` | Lists the turns, each `kept` or `undone`, with its snapshot and what it changed. The snapshot is its size, or `no snapshot`, `compacted` (retention merged it), `merged` (the cap `filesystem.maxLayerDepth` merged it) or `gone` |
| `turns <n>` | Shows turn `n`'s diff |
| `rewind <n>` | Puts the files back as they were when turn `n` started and undoes the conversation from it on. Refused for a turn whose snapshot is not held (naming the nearest turns that have one), for a turn an earlier rewind undid, and while a turn, a subagent or a workflow is running |

```bash
fwa turns --config examples/config.claude.json --dir ./session
fwa turns 3 --config examples/config.claude.json --dir ./session
fwa rewind 3 --config examples/config.claude.json --dir ./session
```

In a named workspace, `fwa rewind` changes the files for every conversation.
Only the conversation that requested the rewind undoes its turns. An explicit
rewind can undo edits already present when it takes its snapshot. A peer
write or snapshot between that snapshot and the rewind stops the operation.
Review the shared files and retry if the rewind is still wanted.

After an interruption, reopening a shared conversation checks whether the
rewind committed. A committed rewind completes the history update without
touching later files. If it never committed, the session keeps the history
and files and records `RewindAbandoned`. A private workspace still finishes
the rewind on restart. Upgrade and restart long-running sandbox workers
with the host so they understand the `RewindShared` request.

### Python packages

The agent installs Python packages with the `install` tool; code in the sandbox cannot install
anything itself. A package built for the interpreter comes from the Pyodide release's lock file, at
`pythonWheels.baseUrl`. Any other comes from a package index, as a pure-Python wheel, if
`pythonWheels.index` names one. The examples use PyPI:

```json
"pythonWheels": {
  "baseUrl": "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/",
  "index": { "kind": "Simple", "url": "https://pypi.org/simple/", "filesUrl": "https://files.pythonhosted.org/packages/" }
},
```

`url` is the index's simple API, which must answer in JSON (PEP 691), as PyPI and most mirrors do.
`filesUrl` is where its wheels are; a wheel the index keeps anywhere else is refused. Both must be
`https://` addresses that end with `/`. `"index": { "kind": "None" }` turns the index off: then only
the lock file's packages can be installed.

The downloads go through the egress proxy, so each address also needs an egress rule for the roles
that may install. A role without one is told its request was denied:

```json
{ "id": "python-index", "roles": ["lead", "implementer"], "host": "pypi.org", "methods": ["GET"], "pathPrefix": "/simple/" },
{ "id": "python-index-files", "roles": ["lead", "implementer"], "host": "files.pythonhosted.org", "methods": ["GET"], "pathPrefix": "/packages/" }
```

For a private index, give its addresses and bind its token to its hosts in `egress.bindings`
(Secrets and tokens, below); the agent never sees the token.

What the agent can ask for:

| Call | What it does |
|---|---|
| `install {"packages": ["pytest-mock>=3", "requests[socks]"]}` | Installs each, with what it requires. A version from the lock file is taken when it satisfies the requirement |
| `install {"editable": ["repo[test]"]}` | Installs the checkout in `repo` as `pip install -e` does, from its `pyproject.toml`, with its dependencies and those of the extra `test` |
| `install {"packages": ["x"], "no_deps": true}` | Installs only what is named |

A package with compiled code that the lock file does not have cannot be installed: nothing is built
from source. Each install is recorded under `/.agent/site-packages/.installed-wheels`, with the
name, version, sha256 and source; a later install does not replace a package already there.

## Named sandboxes

Each session has a sandbox of its own unless it is put in a named one
([DESIGN 28](DESIGN.md#28-shared-sandboxes-d49)). Sessions in a
named sandbox share one realm, one database and one working tree, like terminals on one machine; a
rewind by one changes the tree for all and is announced to the rest. It is a long-lived process with
its own socket, made from realm settings alone (`examples/sandbox.json` holds those of
`examples/config.claude.json`). Its sessions must use the same settings, and a session stays in the
sandbox it was made in.

```bash
fwa sandbox create web --sandboxes ~/.fwa-sandboxes --config examples/sandbox.json
ANTHROPIC_API_KEY=... fwa chat --config examples/config.claude.json --dir ./frontend --sandbox web --sandboxes ~/.fwa-sandboxes
ANTHROPIC_API_KEY=... fwa chat --config examples/config.claude.json --dir ./backend --sandbox web --sandboxes ~/.fwa-sandboxes
fwa sandbox status web --sandboxes ~/.fwa-sandboxes
fwa sandbox list --sandboxes ~/.fwa-sandboxes
fwa sandbox stop web --sandboxes ~/.fwa-sandboxes
fwa sandbox start web --sandboxes ~/.fwa-sandboxes
fwa sandbox verify --sandboxes ~/.fwa-sandboxes --config examples/config.claude.json
# On Deno, `sandbox list` needs the launcher to read the sandboxes directory:
deno run --no-prompt --allow-read=$HOME/.fwa-sandboxes --allow-run="$(command -v deno)" packages/hosts/host-node/src/cli/deno-launch.ts sandbox list --sandboxes $HOME/.fwa-sandboxes
```

`sandbox verify` starts a realm as a session with the configuration would, with a probe in it, and
exits 0 only when the permission model refused every attempt: network, a process, a file outside its
directory, the environment, a secret, code made from text, and a start when not confined.

## Authenticated requests from programs

A program supplies the operation and URL. The host checks the calling role,
tool policy, hooks, budgets and egress rules. For a matching binding the
proxy attaches the credential just before the HTTPS request. It scans
responses before returning them. Never paste secrets into a prompt, command
or project file.

Add these entries to your existing config arrays. Use an actual trusted
endpoint in place of `service.example`. Keep the existing model rules and
secret names. Grant the calling role `web_fetch`.

```json
{
  "secrets": {
    "names": [{ "id": "account", "variable": "SERVICE_API_KEY" }]
  },
  "egress": {
    "rules": [{
      "id": "read-account", "roles": ["lead"], "host": "service.example",
      "methods": ["GET"], "pathExact": "/account"
    }],
    "bindings": [{
      "secret": "account", "hosts": ["service.example"], "roles": ["lead"],
      "requests": { "kind": "Only", "methods": ["GET"], "paths": [{ "pathExact": "/account" }] },
      "attach": { "kind": "Header", "header": "X-Api-Key", "prefix": "" }
    }]
  }
}
```

Supply `SERVICE_API_KEY` to the host. For a bearer token use
`{"kind":"Header","header":"Authorization","prefix":"Bearer "}`. For a
password use `{"kind":"Basic","username":"reader"}` and map the secret ID
to a password source. [HTTP Basic](https://www.rfc-editor.org/rfc/rfc7617)
needs TLS. The proxy accepts HTTPS. Keep hosts, paths and roles narrow
following [OWASP guidance](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html).
Only authorize services you trust with the credential and their response data.
Redaction cannot anticipate arbitrary transformations by a remote service.
For minted credentials use `handOut: { kind: "Never" }` to keep tokens out
of model context. Explicit token handout is a separate capability.

In Wasm, JavaScript submitted to `run_code` can call the tool directly.

```js
return await tools.web_fetch({ url: "https://service.example/account" })
```

In Docker the host supplies `fwa-fetch` on the shell PATH. It accepts a
single JSON argument or JSON on standard input, with the same `url` and
optional `method`, `headers` and string `body` as `web_fetch`.

```bash
fwa-fetch '{"url":"https://service.example/account"}'
```

The helper sends one request at a time through the tool channel. A tool
failure or policy denial yields a nonzero exit. Inspect the returned HTTP
status for application errors. Direct networking and transparent forwarding
of arbitrary SDK traffic are unavailable. A failed workspace publication
cannot undo an external request. Check the service before retrying a mutation.

### Programmatic policy and secret stores

A trusted Node application may supply `configureEgress` and `resolveSecret`
when opening a session or calling `startEgressServe` from `@fwa/host-node/egress`.
The first runs
once per open on decoded policy. The result goes through normal config
validation before use. The second replaces environment lookup for all declared
names, including model keys. The following example assumes `options` contains
the config above, `vault` is your secret manager and `allowed` is an operator
setting. No workspace code or model prompt selects these callbacks.

```ts
import { openNodeSession } from '@fwa/host-node'

const opened = await openNodeSession({
  ...options,
  configureEgress({ egress, secrets }) {
    const rules = egress.rules.filter(rule => rule.id !== 'read-account' || allowed)
    const bindings = egress.bindings.filter(binding => binding.secret !== 'account' || allowed)
    return { secrets, egress: { ...egress, rules, bindings } }
  },
  async resolveSecret(id) {
    return vault.read(id)
  }
})
```

Resolver values stay in host memory for that open so signal and proxy
redaction use the same bytes. Reopen after rotation. A missing value or
resolver error is treated as unavailable, with no environment fallback or
exception text returned. Sign-in records retain their separate file store.

## Secrets and tokens

The agent never holds a key: the egress proxy attaches it to the requests its binding covers
([DESIGN 24.3](DESIGN.md#243-secrets-e4-to-e7)). A binding's `requests` narrows that to some methods and paths on its hosts:

```json
{ "secret": "model-key", "hosts": ["api.anthropic.com"],
  "requests": { "kind": "Only", "methods": ["POST"], "paths": [{ "pathPrefix": "/v1/messages" }] },
  "attach": { "kind": "Header", "header": "x-api-key", "prefix": "" }, "roles": ["lead"] }
```

For a short-lived token in place of a static key, list a credential in `egress.credentials` and bind
its id. The proxy mints the token from a secret only it reads, renews it before it expires, and
records each request for one. A GitHub App installation token for one repository:

```json
{ "kind": "GitHubAppInstallation", "id": "github-app", "apiHost": "api.github.com",
  "appId": "123456", "installationId": "7890123", "privateKey": "github-app-key",
  "repositories": ["app"], "permissions": [{ "name": "contents", "access": "write" }],
  "handOut": { "kind": "Never" } }
```

`github-app-key` is a secret of the store (the App's PEM key, in `secrets.names`); a binding names
`github-app`. An OAuth 2.0 client is `OAuthClientCredentials`, with `tokenUrl`, `clientId`,
`clientSecret`, `clientAuthentication` (`Basic` or `Body`), `scopes` and `unstatedLifetimeMs`. No rule
may let a role reach a credential's token endpoint, and no binding may name what it is minted from.

### OpenAI models on a ChatGPT plan

With a ChatGPT plan that allows it, the OpenAI models can be paid for by the plan in place of an API
key (OpenAI's Sign in with ChatGPT, [DESIGN 24.3](DESIGN.md#243-secrets-e4-to-e7)). Sign in once, on
the machine that runs the session:

```bash
node packages/hosts/host-node/src/cli/cli.ts login chatgpt --sign-in ~/.config/fwa/chatgpt-sign-in.json
```

It prints an address to open in a browser. Sign in to ChatGPT there and allow the application to use
your plan (token sharing); the browser returns to `http://127.0.0.1:1455/auth/callback`, or, when it
runs on another machine, paste the address it ends at into the terminal (`--port` moves the
listener). The sign-in is kept in the file, mode 600; keep it outside every session directory. The
command prints the client ID OpenAI issued. Put it, and the file, in the configuration, as
`examples/config.chatgpt.json` does:

```json
"credentials": [{ "kind": "ChatGptSignIn", "id": "chatgpt", "clientId": "<the client ID>",
                  "signIn": "chatgpt-sign-in", "handOut": { "kind": "Never" } }]
"signIns": [{ "id": "chatgpt-sign-in", "file": "/home/you/.config/fwa/chatgpt-sign-in.json" }]
```

The binding for `api.openai.com` names `chatgpt` where it would name the API key. The egress proxy
renews the access token from the sign-in, about hourly, and rewrites the file with the refresh token
OpenAI replaces it with. A session whose sign-in is missing or was issued another client ID does
not start, and says why. `logout chatgpt --sign-in <file>` revokes the sign-in at OpenAI when
OpenAI's discovery document names where, and removes the file. What the session spends is still
counted at the model's API prices, against the budgets; the plan's own limits are OpenAI's to apply.

A program that must hold the token itself gets it when the credential says
`"handOut": { "kind": "ToRoles", "roles": ["implementer"] }` and the role has the `credential_token`
tool. The token lives at most an hour; a stored secret is never handed out. The agent may then send
it to the model and where the credential's bindings go, and nowhere else.

## Decision models

A decision model ([DESIGN 27](DESIGN.md#27-decision-models-dm1-to-dm9)) screens tool calls, tool output and stops, and settles judged
acceptance checks without a call to the judge model. `examples/config.decisions.json` puts every
decision point in shadow mode: answers are recorded, nothing changes. `decisions` reports what was
asked, decided and spent, and shadow answers against the judge; fit thresholds from it before
switching a point to act.

```bash
fwa decisions --config examples/config.decisions.json --dir ./session
```

## Plans

Asked for work of several parts, the lead writes a plan with the `plan` tool: a graph of tasks, each
its own or delegated to a role of the catalogue (`reader`, `searcher`, `test-runner` in the economy
tier; `implementer`, `reviewer` in the lead's; or a role of your own in `roles`). A delegated task is
handed on once the lead's own tasks before it are done, and each one's end comes back to the lead as
it happens; the lead writes the plan again to add or change what is still to come, or to cancel a
task that is running and hand its work to another. The Review side bar shows the plan by stage. A role that should not delegate leaves `plan` out of its tools, as it
does `spawn` and `spawn_workflow`.

## Other hosts

**The web client.** `serve` runs the session behind an HTTP and WebSocket server and the web client,
on Node or, through the launcher, on Deno:

```bash
export FWA_TOKEN=$(openssl rand -hex 24)
fwa serve --config examples/config.claude.json --dir ./session --listen 127.0.0.1:8080 --token-env FWA_TOKEN --follow-queue 10000
```

Open `http://127.0.0.1:8080/#token=<the token>`, or the page without it and give it the token. It is
plain HTTP: put it behind TLS before listening anywhere but loopback. The server holds at most
`server.maxConnections` connections at once (64 in the examples), each tab's WebSocket and idle
connections included; one more is answered 503 and logged, so raise it if many pages share one
server. The same setting limits `fwa relay`, `fwa egress serve` and `fwa-browser serve`. The page
is one workbench: the side bar shows the agents as a tree (Alt+1) or the files (Alt+2); the centre has the open agent's
chat and tabs for diffs, files, the Graph, Logs, Traces, Metrics and Decisions; the Review side bar
(Ctrl+Alt+B) has Changes, Turns and the Plan; the bottom panel (Ctrl+\`) has the agent's runs and
your shells. Each has an address, such as `#agent/<id>` or `#agent/<id>/graph`.

**HTTP API.** Set the model credentials required by your configuration before starting
the server. In a client shell with the same `FWA_TOKEN` (at least 32 characters), read
the session or follow the main conversation. The last command sends a real prompt and
can incur provider charges.

```bash
api=http://127.0.0.1:8080/v3
curl -fsS -H "Authorization: Bearer $FWA_TOKEN" "$api/session"
curl -fsS -H "Authorization: Bearer $FWA_TOKEN" "$api/conversations/main/events?from=0&limit=10"
curl -fsS -H "Authorization: Bearer $FWA_TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"List the workspace files.","images":[],"priority":"Next"}' "$api/messages"
```

A successful send returns HTTP 204. Read `GET /v3/conversations/main/follow?from=0`
with `curl -N` and the same header for server-sent events. Resume at the next sequence
number. The [HTTP handler](../packages/agent/runtime/src/client/client-http.ts) lists
the routes and the [client codecs](../packages/agent/codec/src/client/client.ts) define
their payloads. In multi-session mode use `/v3/home` for the index and
`/sessions/<name>/v3/` for each session.

**Many sessions.** With `--sessions`, `serve` serves every session in `--dir`, each at
`/sessions/<name>/`, and lists them at `/`. With `--sandboxes <directory>`, its named
sandboxes are offered as workspaces: one working tree that the sessions made in it share.

```bash
FWA_TOKEN=$(openssl rand -hex 24) ANTHROPIC_API_KEY=... fwa serve --sessions --config examples/config.claude.json --dir ./sessions --sandboxes ./workspaces --listen 127.0.0.1:8080 --token-env FWA_TOKEN --follow-queue 10000
```

The list at `/` and the **Sessions** side bar of each session's page (Alt+3) show each session's
first message, when it was last at work, and its workspace, pinned ones first. **New session** and
**New workspace** make one; a pin is kept in `./sessions/pins.json`, so every page shows the same
ones. A session is opened when a page first asks for it, and a stopped workspace is started then.
Node only.

**Shells.** In the bottom panel, **New shell** (Ctrl+Shift+\`) opens a tab under Shells, beside the
agent's Runs, where you type commands for the sandbox's shell, the one the agent's `shell` tool
uses: the same commands, files and limits, and no network. Each tab keeps its own directory and
variables; Up and Down step through its history and Ctrl+C stops a command. It is not a real
terminal, so an editor or a pager does not run. The agent never sees these commands, only the files
they change. `"userShell": "off"` in the configuration turns shells off, and the panel says why. The
same tabs are in the browser host and the demo.

**The browser host.** `fwa-browser serve` (`packages/hosts/host-browser/src/node/cli.ts`) builds and
serves the agent's Worker and the sandbox's origin. The key is held by a relay (`fwa relay`, with
`examples/config.browser-relay.json` and `examples/relay.json`) or in the page
(`examples/config.browser-local-key.json`). The page at `http://127.0.0.1:8787/` asks for the
relay's token once; the `browser` setting names the two origins and the way to the model.

```bash
node packages/hosts/host-browser/src/node/cli.ts serve --config examples/config.browser-relay.json --session main --app-listen 127.0.0.1:8787 --sandbox-listen 127.0.0.1:8788 --follow-queue 1000
RELAY_TOKEN=... ANTHROPIC_API_KEY=... fwa relay --config examples/relay.json --listen 127.0.0.1:8789 --token-env RELAY_TOKEN --max-request-bytes 4000000 --max-concurrent 8
```

**wasmtime** (a stretch, design P5). Agent and realm are two WebAssembly components under a Python
host. File tools and shell built-ins run; programs do not (the components' engine has no Wasm):

```bash
npm ci --ignore-scripts --prefix packages/hosts/host-wasmtime/toolchain
pip install --require-hashes -r packages/hosts/host-wasmtime/host/requirements.txt
node packages/hosts/host-wasmtime/src/components/cli.ts ./wasmtime-out
ANTHROPIC_API_KEY=... python3 packages/hosts/host-wasmtime/host/host.py session --build ./wasmtime-out --dir ./session --config examples/config.claude.json --session main --secret ANTHROPIC_API_KEY --send "List the files here."
```

**Cloudflare.** Built and tested in local workerd (`pnpm run test:cloudflare`); a deployment is
written and dry-run, but none has been made yet (facets and the Worker loader are a beta on Workers
Paid).
The build writes the agent's Worker, the egress Worker and an `assets` directory: the web client's
files, for the agent's Worker's static assets (`"assets": { "directory": "assets", "binding":
"ASSETS", "run_worker_first": ["/sessions/*"] }`). A session's page is at `/sessions/<name>/`; it
asks for the client token (the Worker's `CLIENT_TOKEN`), or takes it from `#token=` in the address,
and keeps it for the tab.

A deployment is written by `deploy-cli.ts`. Every option is required: two Worker names, the address
(`workers.dev`, or `custom-domain:<hostname>` for a hostname in a zone of the account), the
configuration, the wheels of the shipped packages (`bash scripts/fetch-test-wheels.sh` fetches
them), and the egress Worker's limits. It deploys nothing.

```bash
node packages/hosts/host-cloudflare/src/bundle/deploy-cli.ts --out ./cloudflare --config my-config.json --agent-name fwa-agent --egress-name fwa-egress --address workers.dev --wheels /opt/toolchains/pyodide-cache/v314.0.8 --follow-queue 1000 --max-request-bytes 4000000 --max-concurrent 8
```

It prints a `wrangler deploy` command for each Worker, the egress Worker first, using the Wrangler
this repository pins. Run them with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` set. Each
command takes a JSON file of that Worker's secrets, which you write: `EGRESS_TOKEN` and the
configuration's `secrets.names` for the egress Worker, `CLIENT_TOKEN` and `EGRESS_TOKEN` for the
agent's. Each token is at least 32 characters, and `EGRESS_TOKEN` is the same value in both files.
Keep the files out of the repository, and remove them afterwards. The configuration must name only
tools this host has, so not `run_command`. A session is then at
`https://<agent name>.<your subdomain>.workers.dev/sessions/<name>/`.

## Demo in the browser

https://e6qu.github.io/fun-with-agents/demo/ runs the browser host from static files.

- **Scripted demo.** A fixed script, not a model, with no key and no network: it writes `hello.py`
  and runs it, then works through a plan. A reader subagent reads the program, the agent edits it
  itself, and a reviewer subagent checks the change; the Review side bar's Plan shows the graph.
  It runs the program again with the shell beside it and shows the diff.
- **Your API key.** Claude or OpenAI through their official SDKs; the key goes to
  `api.anthropic.com` or `api.openai.com` only. It is held in memory, or in the origin private file
  system if "Remember key" is ticked. Any script the page runs can read it: use a key
  with low limits. An optional Claude "Workspace ID"
  (https://platform.claude.com/settings/workspaces) is sent as the `anthropic-workspace-id` header.
- **CORS.** The page calls the vendor's API from the browser, which works only where that API
  allows a call from another origin: it must answer the preflight `OPTIONS` with
  `Access-Control-Allow-Origin` (the page's origin or `*`), `Access-Control-Allow-Methods: POST` and
  `Access-Control-Allow-Headers` listing what the call sends (`content-type`, `x-api-key` or
  `authorization`, the version and idempotency headers). Anthropic's API does so for a call marked
  `anthropic-dangerous-direct-browser-access: true`, which the page sends. A gateway or API that
  does not answer so fails with a network error. In practice, put a backend between: a proxy that
  holds the key and answers CORS for the page alone, such as `fwa relay` (Browser host above). The
  chooser says this under "Needs CORS".
- A reload continues the session, asking for the key again unless it is remembered. Past the stored
  workspace's size limit the page says so and goes on in memory until the next reload. "Clear data",
  in the chooser's footer or the session's top bar, deletes the demo's sessions and keys after
  asking.
- **Sessions.** The Sessions side bar (Alt+3) lists the sessions kept in this browser, pins them and
  makes a new one, each with a workspace of its own. A new session is named for you and started as
  the one before it, without a reload and, with the scripted demo or a remembered key, without a
  question. "Use your API key" or "Scripted demo" in the top bar starts a session the other way.
  Back and Forward move between sessions. `?session=<name>` opens one, and `?sessions` lists them.
  Shared workspaces need `fwa serve --sessions --sandboxes`.
- Static hosting cannot send headers, so the sandbox is an opaque frame on the same site, not a
  second origin, the page stores the workspace, and the policy is a `<meta>` tag, which cannot stop
  other sites from framing the page.
- `pnpm run demo:build` builds it into `build/demo`; `pnpm run site:build` copies it to
  `build/site/demo/`.

## With other agents and programs

[HARNESS.md](HARNESS.md#mix-and-match) says which part each combination uses, and
[INTEROP.md](INTEROP.md) gives the set-up for each other agent and what was verified.

```bash
fwa mcp serve --config examples/config.claude.json --role implementer --dir ./served
FWA_EDGE_TOKEN=$(openssl rand -hex 24) ANTHROPIC_API_KEY=... fwa egress serve --config examples/config.claude.json --role implementer --dir ./edge --listen 127.0.0.1:8411 --token-env FWA_EDGE_TOKEN --max-request-bytes 4000000 --max-concurrent 4
ANTHROPIC_API_KEY=... fwa rpc --dialect pi --config examples/config.claude.json --dir ./sessions --session work --follow-queue 10000
ANTHROPIC_API_KEY=... fwa acp --config examples/config.claude.json --dir ./sessions --follow-queue 10000
cat task.md | ANTHROPIC_API_KEY=... fwa run --events jsonl --config examples/config.claude.json --dir ./sessions --session review
fwa export --pi-session work.jsonl --config examples/config.claude.json --dir ./sessions --session work
fwa sessions list --dir ./sessions
fwa sessions fork work try-other --dir ./sessions
```

| Command | What it is |
|---|---|
| `mcp serve` | One role's tools, over MCP on standard input and output, for another agent; `--project <dir>` imports a project first |
| `egress serve` | A local proxy in front of the Anthropic and OpenAI APIs that holds the keys |
| `rpc` | The client protocol (`--dialect fwa`) or pi's RPC mode (`--dialect pi`) on standard input and output |
| `acp` | An agent for an editor that speaks the Agent Client Protocol, such as Zed |
| `export --pi-session` | The main agent's conversation as a pi session file |
| `sessions` | Lists and forks the sessions in a directory of sessions |

`mcp serve`, `egress serve`, `rpc`, `acp`, `sessions` and `relay` run on Node only.

Use the exact session name shown by `sessions list`, including case. The sessions
API, ACP loader and `sessions` commands ignore symbolic links in place of session
directories or their `session.sqlite` files. If a store is unreadable, `sessions list`
prints the other sessions, reports the affected name on stderr and exits with code 1.
Empty path options are rejected.
For scripts that close stdin after sending a request, `acp` and `rpc` finish pending
replies before exiting. Keep reading stdout until it closes. All stdio protocols
require UTF-8. Invalid byte sequences or oversized lines end the connection.

### Serving tools over MCP

Point an MCP client at the `mcp serve` command above. It uses standard input and
output for JSON-RPC, with diagnostics on standard error. Use absolute paths and add
`--project /path/to/project` to import a project once. Keep the session directory
outside the project. The served role runs under its tool grants, path rules, hooks
and limits without approval prompts. It needs no model key. A role with `spawn`,
`spawn_workflow` or `plan` cannot be served.

Close the client before using `fwa sessions fork served copy --dir .` on the example
above. Serve the copy with `--dir ./copy` and the same role. To connect OpenCode 2,
see the [verified configuration](INTEROP.md#opencode-2).

### Using remote MCP tools

The agent can call selected tools on an HTTPS Streamable HTTP server. This example
uses `jq` to add one tool to the lead role, which already has `tool_search`. Replace
the example host, path and remote name with those of your server. Running `policy`
checks the configuration offline.

```bash
jq '
  .sources += [{source:"tracker", style:"Direct"}] |
  .extensions.mcp.servers += [{
    name:"tracker", url:"https://mcp.example.com/mcp", source:"tracker", listAs:"lead",
    tools:[{name:"issue_get", remote:"issues.get", access:"ReadOnly"}]
  }] |
  (.roles[] | select(.name == "lead").tools) += ["issue_get"] |
  .egress.rules += [{
    id:"tracker", roles:["lead"], host:"mcp.example.com", methods:["POST"], pathExact:"/mcp"
  }]
' examples/config.claude.json > tracker.json
fwa policy --config tracker.json
```

The server name, source and local tool name must be unique in their respective
lists. Declare one calling style per source. With `Direct`, search for `issue_get`
using `tool_search` to load its definition. `CodeMode` makes calls available through
the generated programming interface. Grant the listing role and each caller an
egress rule for the endpoint. If credentials are needed, configure a secret binding
restricted to those roles, host, method and path.

The agent saves a valid catalog and reuses it on resume. Changing the endpoint
or `listAs` requires a fresh listing, as does a missing or ambiguous configured tool.
Start a fresh session to pick up other schema changes. An unavailable or ambiguous
configured tool stops creation. If a legacy session expires with HTTP 404, the
agent reconnects once and retries the call or restarts the listing at page one.
Each attempt counts against the original caller's budget. A request for interactive
input fails the call.

## The coding benchmark

Thirteen coding tasks on pinned commits of three real Python repositories (more-itertools,
simplejson, tomli), nine development and four held-out. Each task is a bug to fix (an upstream fix
commit reverted), a small feature or function to write from its docstring with its tests hidden, or
a refactor. Each is graded in the sandbox by its hidden tests, the repository's whole suite, and a
check that the repository's own tests were left alone. The tasks, and how they were made and
proved, are in [`packages/evals/evals/protected/README.md`](../packages/evals/evals/protected/README.md#the-coding-benchmark).

The live run, with Claude Haiku 5.5, three runs of each task:

```bash
ANTHROPIC_API_KEY=... pnpm run bench:live --config examples/config.haiku.json \
  --set all --tasks all --arm baseline --runs 3 \
  --results bench-haiku.jsonl --work /tmp/bench-haiku --isolation none
```

It prints the estimate first and runs only when the estimate is within the configuration's budget:

```
Estimate for 39 run(s) on anthropic/claude-haiku-5-5, at the prices in the configuration:
  ...
Expected: $0.94 (943500 micro-dollars, 30600000 tokens).
Ceiling, every run at its cap: $117.00. The evaluation's budget, evaluation.spendBudget: $20.00; the run stops there.
OK: the estimate is within the budget ($0.94 of $20.00).
```

- **What it costs.** About $0.94 at the estimate. The estimate is the number of tasks × runs × arms
  × the tokens each task expects (`expected` in its `task.json`) × the model's prices in the
  configuration. The expected tokens are a guess, not a measurement: 20,000 to 25,000 input, 8,000
  to 15,000 output, and 600,000 to 900,000 read from the cache, for a run of about twenty turns.
  What is enforced is the caps. Each run may spend at most $3.00 (the task's `limits.spend`, or the
  configuration's `bounds.spendPerSession` when that is lower) and may use at most 3,000,000 tokens
  and 20 minutes. The whole run stops at `evaluation.spendBudget`, $20.00 in the example. So
  **the most it can cost is $20.00**.
- **A larger model.** With `examples/config.claude.json` (Claude Opus 5.5), three runs are estimated
  at $32.52, over the $20.00 budget, so the command refuses to start and exits with 2. One run
  (`--runs 1`) is $10.84 and starts. To run three, copy the configuration and raise
  `evaluation.spendBudget`, for example to `40000000` ($40).
- **What it produces.** Each run adds one record to `--results`: the task, arm, outcome, the checks
  that failed, tokens, money, time and tool calls. The work directory holds each run's session.
  Last, it prints a report by task (solved n of 3 for each arm, and the checks that failed) and by
  arm (solved, money, tokens and tool calls per solved task). Why a held-out task failed stays in
  the result log. The command exits with 0 when every run was made, and with 1 when the budget
  stopped it.
- **A key not scoped to a workspace.** The API refuses its every call with a 400 until each carries
  the header `anthropic-workspace-id`. Send the ID beside the key from a copy of the configuration:
  change the key's binding to `"attach": {"kind": "HeaderAndFixed", "header": "authorization",
  "prefix": "Bearer ", "fixed": [{"name": "anthropic-workspace-id", "value": "wrkspc_..."}]}`. The
  ID is not a secret.
- **A refused key stops the run.** A run whose model call failed is recorded as failed for that
  reason and is not graded. When the provider refuses a run's first call with a client error
  (other than 408, 409 or 429), every run would be refused the same way, so the command stops there
  with the provider's answer; the records made so far stay in `--results`.
- `--arm` takes the names of arms in `protected/arms.json`, comma separated. Each arm multiplies
  the estimate, and an arm that does not apply to Python tasks is refused. `baseline` is the one
  tried with the benchmark. The decision arms (`decisions-off`, `decisions-shadow`,
  `decisions-act`) apply too, and need a configuration with a decision service, such as
  `examples/config.decisions.json`.

Without a key, the same command with `--dry-run` proves the pipeline. The scripted model applies
the reference fix to every other task and changes nothing in the rest, and the run fails unless
each is graded as its script says:

```bash
pnpm run bench:live --config examples/config.haiku.json --set all --tasks all --arm baseline \
  --runs 1 --results /tmp/dry.jsonl --work /tmp/dry-work --isolation none --dry-run
```

The other commands:

```bash
pnpm run bench estimate --config <file> --set all --tasks all --arm baseline --runs 3
pnpm run bench verify --config examples/config.haiku.json --set all --tasks all --out <empty directory>
pnpm run bench report --results bench-haiku.jsonl,bench-claude-code.jsonl
pnpm run bench snapshot --repository all
```

- `estimate` prints the estimate and exits with 2 when it is over the budget.
- `verify` proves each task in the sandbox: the reference must pass every check, and the starting
  state must fail the task's own check. On four cores it takes about 10 minutes for all thirteen.
- `snapshot` downloads each repository at its pinned commit from codeload.github.com again, and
  rewrites its snapshot.

### Another agent on the same tasks

`bench baseline` runs another agent, such as Claude Code, on the same tasks, with the same caps and
the same graders. Its records go in a result log of the same format, under the arm
`agent-<name>`, so that `bench report` compares the two:

```bash
ANTHROPIC_API_KEY=... pnpm run bench baseline --config examples/config.haiku.json \
  --agent packages/evals/evals/protected/coding/agents/claude-code.json \
  --set all --tasks all --runs 3 --results bench-claude-code.jsonl --work /tmp/bench-claude-code
```

- The agent's model calls go through `fwa egress serve`, which holds the key, refuses a call over
  the run's spending cap and counts every call. The record's tokens and money come from that count.
- The agent's tools are the served role's, through `fwa mcp serve`, in a session whose `/workspace`
  is the task's starting state. The graders run on that session.
- The agent is given `PATH` and the variables its definition lists, and nothing else. It is killed
  when it outlives the task's time, or when its calls use more than the task's tokens.
- A definition (`agents/claude-code.json`) names the command, its arguments and its environment,
  with placeholders the runner fills: `{prompt}`, `{mcpConfig}`, `{egressUrl}`, `{egressToken}`,
  `{model}`, `{home}` and `{task}`. It must turn off the agent's own tools, as the Claude Code one
  does with `--tools ""` (an allowlist of none, so a tool a later version adds stays off), so that
  it works only through the served ones.
- The agent runs as the operator's user, with its working directory and `HOME` moved and nothing
  else confined, so a tool it keeps could read that user's files, the held-out tasks among them.
  To rule that out, run the benchmark as a user, or in a container, that cannot read the repository
  or anything else of the operator's. Its role's model is the one it is priced at
  and told to use.

## Reading what it did

Every process (a session, a server, a named sandbox, a relay) writes logs, traces and metrics as
OTLP/JSON lines files. Nothing is sent anywhere.

They go in `observability.directory`, relative to the directory of what writes, so the session above
writes to `./session/signals`. A file past `observability.maxFileBytes` is renamed to the next
numbered file (`…logs.1.jsonl`); past `observability.maxFiles` of those, the oldest are deleted.

```bash
fwa logs --signals ./session/signals --limit 50 --level warn
fwa traces --signals ./session/signals --limit 50 --agent main
fwa metrics --signals ./session/signals --limit 100000 --since 2026-12-02T09:00:00Z
```

Each reader also takes `--session`, `--component`, `--until` and `--json`, and reads the numbered
files in order. A served session gives the same through `POST /v3/signals`; the agent reads its own
with `self_traces` and `self_metrics`. The browser, Cloudflare and wasmtime hosts write each signal
to the console as a line of JSON instead.

To ship the files to a tracing or metrics backend, run an OpenTelemetry Collector (the contrib
build) beside the agent, with its `otlp_json_file` receiver:

```yaml
receivers: { otlp_json_file: { include: ["/path/to/session/signals/*.jsonl"], start_at: beginning } }
exporters: { otlp_http: { endpoint: "https://otel.example.com:4318" } }
service:
  pipelines:
    logs: { receivers: [otlp_json_file], exporters: [otlp_http] }
    traces: { receivers: [otlp_json_file], exporters: [otlp_http] }
    metrics: { receivers: [otlp_json_file], exporters: [otlp_http] }
```

`*.jsonl` takes the rotated files too: the receiver knows a renamed file by its first bytes and reads
on from where it was. It cannot read a file the agent has deleted, so keep `observability.maxFiles`
high enough that the Collector reads a rotated file before it goes. A test runs Collector 0.166.0
with this receiver on a session's files (`pnpm run test:otel`).

The Collector is the only thing that sends them, and it is outside the agent and its egress rules. A
secret's value never reaches the files: every signal passes the egress redaction first.
