# Mixing and matching with other harnesses

For someone who uses another agent: how this harness combines with opencode, pi, Qwen Code, Codex
CLI and Claude Code, in both directions, with the set-up for each, what was verified and the gaps.
[HARNESS](HARNESS.md#mix-and-match) says which part each combination uses, and
[USAGE](USAGE.md#with-other-agents-and-programs) lists the commands and their options.

- **Its loop over our parts**: our sandbox as its tool executor, our egress proxy as its model
  endpoint, our skills and AGENTS.md, our protected paths and policy.
- **Our loop with its parts**: its skills and instructions, its sessions, and its front ends or
  editors driving `fwa acp`.

The [comparison table](#comparison) sums up each combination. The worked configurations are in
[examples/interop](../examples/interop/README.md).

## How this was checked

- **Versions.** opencode 1.19.6 (`opencode-ai` on npm), pi 1.7.0
  (`@earendil-works/pi-coding-agent`), Qwen Code 0.29.3 (`@qwen-code/qwen-code`), Codex CLI
  0.173.0 (`@openai/codex`) and Claude Code 2.1.335 (`@anthropic-ai/claude-code`), installed
  outside the repository, on Linux with Node 26, on 2026-12-03.
- **Libraries in the tests.** The protocols' own libraries, and pi 1.9.1, are test-only
  dependencies at exact versions, and `pnpm test` runs them against our side on every run
  ([below](#the-protocols-own-libraries)). Those runs are dated by the tests, not by this page.
- **No real model.** Every run used the scripted vendors of
  `packages/hosts/host-node/test-node/fake-vendor.ts`, loaded into `fwa egress serve` in place of
  api.anthropic.com and api.openai.com. The fake model asks for one call of the served
  `write_file`, then says back what the tool answered and the key it was sent.
- **Works and verified**: a run of the other harness's real binary did it, or, for our side alone,
  our tests show it. [`examples/interop/try.sh`](../examples/interop/try.sh) repeats the runs
  marked "by `try.sh`"; the others were by hand, and say so.
- **Works and documented only**: the other harness's documentation (cited at the end of its
  section) or its `--help` says it works, and no run here tried it. Its documentation can change
  after this date.

## The boundaries

Another loop can take our sandbox and our egress path through two commands; an editor can drive our
own loop through a third.

```mermaid
flowchart LR
  accTitle: The boundaries another harness can swap
  accDescr {
    Another harness's loop sends model calls and tool calls.
    Its tool calls can go over MCP on standard input and output to fwa mcp serve, which runs one role's tools in this harness's sandbox, checked by the role's policy, hooks and protected paths and written to a session log.
    Its model calls can go over HTTP to fwa egress serve at its custom base URL, with a token in place of a key; the proxy applies the role's rules and budgets, attaches the real key and calls the vendor.
    The other harness's own tools should be turned off, since nothing here contains them.
    An editor that speaks the Agent Client Protocol drives this harness's own loop through fwa acp, which uses the same sandbox and calls the vendor through an egress proxy in its own process, with the same rules.
  }
  subgraph theirs["Another harness: opencode, pi, Qwen Code, Codex CLI, Claude Code"]
    loop["Its loop"]
    own["Its own tools: turn them off"]
  end
  editor["An ACP client, such as Zed"]
  subgraph ours["This harness"]
    acp["fwa acp: our loop"]
    mcp["fwa mcp serve"]
    sandbox["The sandbox: one role's tools, policy, hooks, protected paths, session log"]
    egress["fwa egress serve: token in, key out, rules, budgets, redaction, ledger"]
    inproc["The egress proxy in fwa acp's process"]
  end
  model["Model vendor: Anthropic Messages or OpenAI Responses"]
  loop -- "tool calls over MCP (stdio)" --> mcp
  mcp --> sandbox
  loop -- "model calls at its base URL" --> egress
  loop -.- own
  editor -- "ACP (stdio)" --> acp
  acp --> sandbox
  acp --> inproc
  inproc -- "with the real key" --> model
  egress -- "with the real key" --> model
```

| Harness | Tools and sandbox (MCP client) | Its own tools off | Model endpoint (custom base URL) | Its loop as ACP agent | Drives `fwa acp` |
|---|---|---|---|---|---|
| opencode 1.19.6 | Yes, `mcp` in `opencode.json` | Yes, `permission` | Yes, `provider.<id>.options.baseURL` | Yes, `opencode acp` | No: it is an agent, not a client |
| pi 1.7.0 | Yes, `mcp.json` | Yes, `--no-builtin-tools` | Yes, `models.json` `baseUrl` | No (RPC mode instead) | No |
| Qwen Code 0.29.3 | Yes, `mcpServers` | Yes, `permissions.deny` | Yes, `modelProviders[].baseUrl` | Yes, `qwen --acp` | No |
| Codex CLI 0.173.0 | Yes, `mcp_servers` | Yes, `[features]` | Yes, `model_providers.<id>.base_url` | No (app server instead) | No |
| Claude Code 2.1.335 | Yes, `--mcp-config` | Yes, `--tools ""` | Yes, `ANTHROPIC_BASE_URL` | Through an adapter only | No |

## Comparison

Terms as in [How this was checked](#how-this-was-checked); "Not possible" says why. "Our" is this
harness.

| Combination | opencode | pi | Qwen Code | Codex CLI | Claude Code |
|---|---|---|---|---|---|
| Its loop, our sandbox (`fwa mcp serve`) | Works and verified | Works and verified | Works and verified | Works and verified | Works and verified |
| Its loop, our egress proxy, Anthropic route | Works and verified | Works and verified | Works and verified | Not possible: Codex speaks only the Responses API | Works and verified |
| Its loop, our egress proxy, OpenAI Responses route | Works and documented only | Works and verified | Works and documented only (`wireApi: "responses"`) | Works and verified: Codex sends no `max_output_tokens`, and the proxy inserts the configured one | Not possible: it speaks only the Anthropic API |
| Its loop, a project in and out (`mcp serve --project`, `fwa export`) | Works and verified | Works and verified | Works and verified | Works and verified | Works and verified |
| Its loop, our protected paths and role policy | Works and verified (checked in the served tools) | Works and verified (the same) | Works and verified (the same) | Works and verified (the same) | Works and verified (the same) |
| Its loop, its own tools off | Works and verified | Works and verified | Works and verified | Works and verified | Works and verified |
| Its loop, our skills (SKILL.md) | Works and verified: found in `.agents/skills` | Works and documented only | Works and documented only | Works and documented only | Works and documented only (`.claude/skills`) |
| Its loop, our AGENTS.md | Works and documented only | Works and documented only | Works and documented only (from its bundled source) | Works and documented only | Works and documented only (through `@AGENTS.md` in a `CLAUDE.md`) |
| Our loop, its skills | Works and verified (open format, opencode's optional keys) | Works and verified (open format); not possible with `disable-model-invocation` | Not possible with `allowedTools` or its other keys; open format works | Works and documented only, in the open format | Not possible with its keys or tool names in `allowed-tools`; open format works |
| Our loop, its instruction files | Works and verified: `AGENTS.md` | Works and verified: `AGENTS.md` | `AGENTS.md` works and verified; `QWEN.md` only if named in `instructionFiles.names` | Works and verified: `AGENTS.md` | `AGENTS.md` works and verified; `CLAUDE.md` only if named in `instructionFiles.names` |
| Our loop, its sessions | Not possible: no importer | Ours out to pi only, works and verified: pi 1.9.1 opened an export (`fwa export --pi-session`) with its library and its program; not possible the other way | Not possible: no importer | Not possible: no importer | Not possible: no importer |
| Its front end driving our loop | Not possible: it is an ACP agent, not a client | Works and verified with pi 1.9.1's own RPC client (`fwa rpc --dialect pi`); pi's interactive front end not run | Not possible: it is an ACP agent, not a client | Not possible: it has no ACP client | Not possible: it has no ACP client |

- "Checked in the served tools": `fwa mcp serve` applies the role's policy and protected paths on
  every call, whatever the client ([below](#protected-paths-and-policy)).
- Skills rows: our SKILL.md parser was run on the front matter each harness documents
  ([below](#skills-and-instructions)).
- Instruction files, our loop: `AGENTS.md` is read by `instructionFiles`
  (`packages/agent/core/test/project.test.ts`), the same file each of them reads.

## Common set-up

Paths in the examples are placeholders: `/path/to/fun-with-agents` is this checkout,
`/path/to/sessions` a directory for session logs, `/path/to/project` the project the other agent
works on. All commands need Node 26 as `node`.

**1. The egress proxy.** One per configuration, since each shipped configuration holds one vendor's
key. The token must be at least 32 characters.

```bash
export FWA_EDGE_TOKEN=$(openssl rand -hex 24)
ANTHROPIC_API_KEY=sk-ant-... node /path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts \
  egress serve --config /path/to/fun-with-agents/examples/config.claude.json --role implementer \
  --dir ./edge-anthropic --listen 127.0.0.1:8411 --token-env FWA_EDGE_TOKEN \
  --max-request-bytes 4000000 --max-concurrent 4
OPENAI_API_KEY=sk-... node /path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts \
  egress serve --config /path/to/fun-with-agents/examples/config.openai.json --role implementer \
  --dir ./edge-openai --listen 127.0.0.1:8412 --token-env FWA_EDGE_TOKEN \
  --max-request-bytes 4000000 --max-concurrent 4
```

- Routes: `POST /anthropic/v1/messages` and `POST /openai/v1/responses` only. Others, such as
  `/v1/messages/count_tokens`, `/v1/models` and `/v1/chat/completions`, get 404.
- A call must name a model the configuration prices (`claude-opus-5-5`, `gpt-5.2`).
- A call with no `max_tokens` (Anthropic) or `max_output_tokens` (OpenAI) is refused, or given one,
  as `egressServe.missingOutputLimit` says for the role and route. The number must be on a route
  the role reaches with a key, and no more than the output limit of any priced model of that
  vendor. The shipped configurations give the agent roles 16000 on their vendor's route and refuse
  elsewhere. The ledger records an inserted limit as `OutputLimitInserted`, and the call is charged
  up to it.
- Loopback only; a request with an `Origin` header is refused.
- Spend is in `<dir>/egress-ledger.jsonl`.

**2. The served tools.** The other harness starts this itself, from its MCP settings:

```bash
node /path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts mcp serve \
  --config /path/to/fun-with-agents/examples/config.claude.json --role implementer \
  --dir /path/to/sessions/<name> --project /path/to/project
```

- It serves the role's tools (28 for `implementer` in the Claude example) over MCP on standard input and output. Each
  call runs in the sandbox, is checked by the role's policy, hooks and bounds, and is written to the
  session log (`fwa log --config <file> --dir <dir>`).
- It needs no key: it never calls a model. A role that holds `spawn`, `spawn_workflow` or `plan` is
  refused, since a child agent would need a model.
- It takes about 2.5 seconds to start; give the other harness a startup timeout of several seconds.
- `--sandbox <name> --sandboxes <dir>` serves the role in a named sandbox ([USAGE](USAGE.md#named-sandboxes)). A
  named sandbox has no other way in for another harness: there is no `fwa sandbox exec`.

**3. A project in and out.** The served tools work in the session's `/workspace`, not in the other
harness's working directory. `--project <dir>` imports the project before the first call, once: a
later start serves the session as it is. After the run:

```bash
F="node /path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts"
C=/path/to/fun-with-agents/examples/config.claude.json
# ... run the other harness, whose MCP settings serve /path/to/sessions/app with --project ~/code/app ...
$F diff --stat --config $C --dir /path/to/sessions/app
$F export --to ~/code/app --config $C --dir /path/to/sessions/app    # or --patch changes.patch
```

- `export` compares with what was imported, and names a file changed on disk since rather than
  writing over it.
- `mcp serve` refuses a session whose latest import is another directory, and a session that
  `fwa import` made ("was not made by fwa mcp serve"): that session's agent has the root role.
- `try.sh` does this for every harness and checks that `hello.txt` comes back to the project.

**4. Contain the other agent.** `fwa egress serve` protects the keys and the budgets, and nothing
else. The other harness's own tools (shell, edit, fetch) still run on the host with your
permissions. Turn them off, as each example does, and keep the vendor keys out of its environment.

### Protected paths and policy

Checked inside `fwa mcp serve`, on every call, whoever the client is.

- By hand on 2026-12-03, a scripted MCP client against `examples/config.claude.json`, role
  `implementer`:
  - `write_file` of `CODEOWNERS` (a `ReadOnly` protected path) was refused: "denied:
    /workspace/CODEOWNERS is read-only: project.protectedPaths protects it".
  - `write_file` of a new `notes.txt` was allowed: "added /workspace/notes.txt".
  - An existing file not read first was refused ("you have not read it in this layer").
- `Hidden` paths act at `fwa import` and `fwa export`. By hand on 2026-12-03, a served role could
  still create `/workspace/.env` (`**/.env` is `Hidden` in the shipped configurations), and
  `fwa export --to` left it out: "left out, hidden by project.protectedPaths: .env".
- `test-node/cli-mcp.test.ts` covers the role's path rules refusing a write, containment (no
  network, no host files), named sandboxes, and the refusal of a role that can spawn.
- Limitation: the other harness's own tools, if left on, are checked by none of this.

### Skills and instructions

| Harness | Skill folders | Instruction files | Front matter beyond the open format |
|---|---|---|---|
| Ours | The configuration's `extensions.skills.roots`, paths inside the sandbox (the shipped ones: `/workspace/skills`, `/memory/skills`) | `instructionFiles`: `AGENTS.md`, walking up to `/workspace` | Refused. `allowed-tools` must name our tools (`read_file`) |
| opencode | `.opencode/skill` or `skills`, `.claude/skills`, `.agents/skills`; `skills.paths` (from its built-in text at 1.19.6) | `AGENTS.md`, `CLAUDE.md` (unless turned off) and `CONTEXT.md`; `instructions` in `opencode.json` (the same) | Ignored |
| pi | `~/.pi/agent/skills`, `.pi/skills`, `~/.agents/skills`, `.agents/skills`; `--skill <path>` | `AGENTS.md` and `CLAUDE.md` (`--no-context-files` turns them off, from its `--help` at 1.7.0) | `disable-model-invocation`; `allowed-tools` parsed but ignored |
| Qwen Code | `.qwen/skills`, `.agents/skills`, `~/.qwen/skills`, `~/.agents/skills`, `skills.directories` | `QWEN.md` and `AGENTS.md` (from its bundled source at 0.29.3); `context.fileName` | `allowedTools`, `hooks`, `paths` and others |
| Codex CLI | `.agents/skills` (project) and `~/.agents/skills`, by its documentation as found by search; `skills.config` entries by SKILL.md path (its config schema) | `AGENTS.md`, walking up; `project_doc_fallback_filenames` | Not checked here |
| Claude Code | `.claude/skills`, `~/.claude/skills`, plugins | `CLAUDE.md`; `@AGENTS.md` in it imports one | `disable-model-invocation`, `argument-hint`, `hooks`; `allowed-tools` with its own tool names (`Read`, `Bash(git *)`) |

What our parser (`agentSkillMatter` in `packages/agent/ext`) made of each kind of front matter, by
hand on 2026-12-03:

| Front matter | Result |
|---|---|
| `name`, `description` (the open format; pi, opencode) | Accepted, all the role's tools |
| `license`, `compatibility`, `metadata` (opencode's optional keys) | Accepted |
| `allowed-tools: read_file write_file` (ours) | Accepted, only those two tools |
| `allowed-tools: Read, Bash(git *)` (Claude Code) | Refused: "names of this harness's tools, such as read_file" |
| `disable-model-invocation`, `argument-hint` (Claude Code, pi) | Refused: "only the keys name, description, license, compatibility, metadata, allowed-tools" |
| `allowedTools` (Qwen Code) | Refused, the same way |

The other way: opencode 1.19.6 found our skill (with `allowed-tools: read_file write_file`) in a
project's `.agents/skills/release-notes/SKILL.md`, by `opencode debug skill`. Pi documents that it
parses and ignores `allowed-tools`.

To share one skill:

- Keep to `name`, `description` and, if needed, `license`, `compatibility` and `metadata`. Leave
  `allowed-tools` out: our parser and Claude Code read it differently.
- Put it in `.agents/skills/<name>/SKILL.md` for the others (opencode, pi and Qwen Code document
  that folder; Codex's documentation is reported to), and under a folder of
  `extensions.skills.roots` for ours. A root is a path in the sandbox, so
  `"roots": ["/workspace/.agents/skills"]` reads an imported project's folder (not run here).
- The `name` must be the folder's name (ours refuses a mismatch).

Instructions: we read `AGENTS.md` walking up from the working directory to `/workspace`, so an
imported project's `AGENTS.md` serves Codex, opencode, pi, Qwen Code and us. A `CLAUDE.md` or
`QWEN.md` is read here only if added to `instructionFiles.names`.

Limitations, for every harness below:

- The other harness reads its skills and `AGENTS.md` from its own working directory on the host;
  our tools work in `/workspace`. After `--project` both hold the same files; changes made through
  the served tools reach the host only at `fwa export`.
- A skill's scripts run with the other harness's own shell if it has one on; with its tools off, a
  skill can only use the served tools.

## OpenCode 2

The [V2 example](../examples/interop/opencode-v2/opencode.json) connects OpenCode
to the served tools and routes its selected model through the Anthropic proxy.

1. Start the [Anthropic proxy](#common-set-up) on port 8411. Give OpenCode the
   same `FWA_EDGE_TOKEN` in its environment. Keep the vendor key in the proxy process.
2. Merge the V2 example into the client project's `opencode.json`. Replace the three
   path prefixes with absolute paths for this checkout, the sessions directory and
   the project to import. Keep the sessions outside the imported project.
3. Use `opencode debug config --standalone` in that project to check the resolved
   settings. The command can show private settings, so keep its output local.
4. With the proxy running, try an unattended run. This command uses your configured
   model and can incur charges.

```bash
opencode run --standalone --auto --model fwa-edge/claude-opus-5-5 \
  "Use fwa_read_file to read README.md and summarize the project."
```

The [MCP configuration](https://opencode.ai/docs/mcp-servers/) places the command
under `mcp.servers.fwa`. Setting `codemode` to `false` exposes individual tools.
The [permission rules](https://opencode.ai/docs/permissions/) deny other tools and
then allow `fwa_*`. Check any agent-specific overrides. The
[custom provider](https://opencode.ai/docs/providers/) reads the proxy token from
the environment. If you already have a provider, you can copy just `mcp` and
`permissions` and select your own model. Only calls routed through the proxy
receive its egress checks and accounting.

On macOS with OpenCode 2.5.1, `mcp list --standalone` reported no servers even
when `run --standalone` connected. Verify with a tool call and `fwa log` for the
served directory. With a scripted local model the client received all 28
`fwa_*` tools and read an imported file. The [interop script](../examples/interop/try.sh)
also verified a write, export and key redaction through the proxy without paid inference.

## opencode

**Its extension points** (opencode 1.19.6, the `opencode-ai` package; a V2 with a different
configuration format is published as `@opencode/cli`):

| Point | What it offers |
|---|---|
| MCP client | `mcp.<name>` with `type: "local"` and a `command` list, or `"remote"` with a `url` |
| ACP | `opencode acp` makes opencode an ACP agent for an editor (from its `--help` at 1.19.6) |
| Plugins and custom tools | JavaScript or TypeScript plugins with hooks such as `tool.execute.before` and `permission.ask`; custom tools |
| Permissions | `permission` per tool, with `allow`, `ask`, `deny` and patterns |
| Custom base URL | `provider.<id>.options.baseURL` and `apiKey`, with `{env:VAR}` |
| Sandbox | None of its own for tools (no sandbox option in its `--help` at 1.19.6) |
| AGENTS.md and skills | `AGENTS.md` rules; skills as above |
| Sessions, SDK, headless | `opencode run` (one prompt), `opencode serve` (HTTP), `opencode export` and `import` of its own JSON session format, a JavaScript SDK |

### Its loop over our parts: verified

[examples/interop/opencode/opencode.json](../examples/interop/opencode/opencode.json), in the
project directory:

- `provider.anthropic.options`: `baseURL` `http://127.0.0.1:8411/anthropic/v1`, `apiKey`
  `{env:FWA_EDGE_TOKEN}`; the model `claude-opus-5-5` with `limit` `context` 200000, `output`
  16000.
- `model` and `small_model` both `anthropic/claude-opus-5-5`, so every call names a priced model.
- `mcp.fwa`: `type: "local"`, `command` running `cli.ts mcp serve` as in [step 2](#common-set-up).
- `permission`: `"*": "deny"`, `"fwa_*": "allow"`.

```bash
cd ~/code/app
FWA_EDGE_TOKEN=... opencode run "write hello.txt"
```

Verified (by `try.sh`, opencode 1.19.6):

- Model calls went through the proxy with the token; the key the fake vendor said back reached
  opencode as `[REDACTED:model-key]`.
- It started `fwa mcp serve`, called `fwa_write_file`, and the file was written in the sandbox;
  `fwa export --to` brought it back.
- The request declared only the role's `fwa_*` tools: none of opencode's own.

Not verified:

- The OpenAI route (`"openai"` provider with `baseURL` at `http://127.0.0.1:8412/openai/v1`).
- Its interactive mode, `opencode serve`, and its plugins.

Limitations:

- A plugin or a later configuration layer can turn its tools back on. Check the request (or
  `opencode debug config`) after changes.
- MCP tools are named `fwa_<tool>`; a skill or prompt that names `write_file` means the served one
  only when opencode's own `write` is denied.

### Our loop with its parts

As in the [comparison](#comparison). Its skills load here: copy `.opencode/skills/<name>` into a
skills root of the workspace, or import the project and add the folder as a root.

Sources (V1 pages where V1 and V2 differ): [config](https://opencode.ai/v1/docs/config/),
[providers](https://opencode.ai/v1/docs/providers/),
[MCP servers](https://opencode.ai/v1/docs/mcp-servers/),
[permissions](https://opencode.ai/v1/docs/permissions/), [skills](https://opencode.ai/v1/docs/skills/),
[rules](https://opencode.ai/v1/docs/rules/), [ACP](https://opencode.ai/docs/acp/),
[plugins](https://opencode.ai/docs/plugins/), [V2 config](https://opencode.ai/v2/docs/config/),
[README](https://github.com/anomalyco/opencode); its `--help` and built-in `customize-opencode`
skill (`opencode debug skill`) at 1.19.6.

## pi

**Its extension points** (pi 1.7.0):

| Point | What it offers |
|---|---|
| MCP client | `mcp.json` in the agent directory; `exposure: "direct"` or behind its `codemode` tool; `protocol: "2026-07-28"` or `"auto"` |
| ACP | None in its `--help` at 1.7.0 |
| Extensions and custom tools | TypeScript extensions that register tools, commands, flags and event handlers |
| Hooks | Through extensions' event handlers |
| Custom base URL | `models.json` providers with `baseUrl`, `api` (`anthropic-messages`, `openai-responses`, ...) and `apiKey` |
| Sandbox | None built in; its containerization guide runs pi in a container |
| AGENTS.md and skills | `AGENTS.md` and `CLAUDE.md`; skills as above |
| Sessions, SDK, headless | JSONL session files (version 3), `--mode json` and `--mode rpc`, `-p`, a TypeScript SDK |

### Its loop over our parts: verified

Two files in pi's agent directory (`~/.pi/agent`, or `--agent-dir`):

- [examples/interop/pi/models.json](../examples/interop/pi/models.json): providers `fwa-anthropic`
  (`baseUrl` `http://127.0.0.1:8411/anthropic`, `api` `anthropic-messages`) and `fwa-openai`
  (`http://127.0.0.1:8412/openai/v1`, `openai-responses`), each with `apiKey` `$FWA_EDGE_TOKEN`
  and one model (`claude-opus-5-5`, `gpt-5.2`) with `maxTokens` 16000 and a `cost`.
- [examples/interop/pi/mcp.json](../examples/interop/pi/mcp.json): `mcpServers.fwa` with
  `exposure: "direct"`, running `cli.ts mcp serve` as in [step 2](#common-set-up).

```bash
cd ~/code/app
FWA_EDGE_TOKEN=... pi --provider fwa-anthropic --model claude-opus-5-5 --no-builtin-tools -p "write hello.txt"
FWA_EDGE_TOKEN=... pi --provider fwa-openai --model gpt-5.2 --no-builtin-tools -p "write hello.txt"
```

Verified (by `try.sh`, pi 1.7.0):

- Both providers: model calls through the proxy, the key back redacted, a call of
  `mcp__fwa__write_file`, the file in the sandbox and back on disk after `fwa export`.
- `--no-builtin-tools` leaves only the served tools. By hand on 2026-12-02, a call of pi's own
  `bash` was answered "Tool bash not found".
- By hand on 2026-12-02: pi connected with `"protocol": "2026-07-28"` as well.

Not verified:

- MCP tools behind `codemode` (pi's default exposure).
- Its interactive mode, extensions, and its container set-up with our tools.

Limitations:

- `--no-builtin-tools` keeps extension tools, which are not contained. `--no-extensions` turns
  those off (from its `--help` at 1.7.0).
- `maxTokens` in `models.json` is what pi sends as the output cap; the proxy needs one.

### Our loop with its parts

As in the [comparison](#comparison), and:

- **Its sessions**: `fwa export --pi-session <file>` writes our main conversation as a pi session
  file, version 3. `test-node/cli-interop.test.ts` checks it against pi's documented format, and
  `test-node/pi-rpc-client.test.ts` has pi 1.9.1 open one:
  - pi's `SessionManager` reads the header as its current version (so it migrates nothing), builds
    the same four messages our RPC gave, with the model `anthropic/claude-opus-5-5`, and leaves the
    file as it was.
  - The `pi` program, `--offline` with a made-up key and never prompted, resumes the file in its
    RPC mode: the same messages, the last reply, one tool call and one result in its statistics,
    and the model restored from its own list. Run by hand with no Anthropic key at all, it warned
    that it could not restore the model and picked another provider's.
  - The export names no thinking level, since ours is configured, not set in the session
    ([DESIGN 29.5](DESIGN.md#295-the-interfaces-for-other-programs-as-built-f3)). pi, resuming,
    appends a `thinking_level_change` entry with its own default, `medium`; our RPC reports `high`.
    That is the only line pi adds.
  - A pi session cannot be imported.
- **Its front ends**: `fwa rpc --dialect pi` speaks pi's RPC mode (`prompt`, `steer`, `follow_up`,
  `abort`, the state queries, model changes and pi's events); commands with no counterpart
  (`bash`, `fork`, `set_thinking_level`) fail with the reason. `test-node/cli-rpc.test.ts` tests it
  against exchanges transcribed from pi's RPC documentation. `test-node/pi-rpc-client.test.ts`
  drives it with pi 1.9.1's own `RpcClient`, which pi's front ends and SDK users use: a prompt's
  events in pi's order to `agent_settled`; a tool call as `tool_execution_start` and `_end` with
  its arguments and result; `get_state`, `get_messages`, `get_last_assistant_text` and
  `get_session_stats` parsed by pi's types; a prompt while running refused without
  `streamingBehavior`, and a follow-up queued; `abort`; `set_model` to a configured model and
  refused for another; `bash` refused with the reason.
  - `RpcClient` always starts its program with `--mode rpc`, so the test points it at
    `test-node/pi-rpc-launcher.ts`, which loads the scripted model and starts `fwa rpc --dialect
    pi`. To drive `fwa` from pi's client, use a launcher like it.
  - Not verified: pi's interactive front end on `fwa`; pi with a real model (prompting pi itself
    needs a key and the vendor's host, which this environment refuses).

Sources: [README](https://github.com/earendil-works/pi),
[MCP](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md),
[models](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md),
[skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md),
[extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md),
[containerization](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/containerization.md),
[RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md),
[SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md); its
`--help` at 1.7.0.

## Qwen Code

**Its extension points** (Qwen Code 0.29.3):

| Point | What it offers |
|---|---|
| MCP client | `mcpServers` in `.qwen/settings.json`, `--mcp-config`; tools deferred behind `tool_search` unless `alwaysLoadTools` or `tools.visible` |
| ACP | `qwen --acp` makes it an ACP agent (from its `--help` at 0.29.3) |
| Extensions and custom tools | `qwen extensions`; `tools.discoveryCommand` |
| Hooks | `hooks` in settings (`PreToolUse` and others), `disableAllHooks` |
| Permissions | `permissions.allow`, `ask`, `deny`; a whole-tool deny removes a built-in tool |
| Custom base URL | `modelProviders.<anthropic or openai>[].baseUrl` with `envKey`; `--openai-base-url` |
| Sandbox | A Linux tool execution sandbox (bubblewrap), or the whole CLI in Docker, Podman or Seatbelt |
| AGENTS.md and skills | `QWEN.md` and `AGENTS.md`; skills as above |
| Sessions, SDK, headless | One-shot by default, `-o json` and `stream-json`, `qwen serve` (HTTP), `--resume` |

### Its loop over our parts: verified

[examples/interop/qwen-code/settings.json](../examples/interop/qwen-code/settings.json), as
`.qwen/settings.json` in the project:

- `modelProviders.anthropic[]`: `claude-opus-5-5`, `envKey` `FWA_EDGE_TOKEN`, `baseUrl`
  `http://127.0.0.1:8411/anthropic`, `generationConfig.samplingParams.max_tokens` 16000;
  `security.auth.selectedType` `anthropic`; `model.name` `claude-opus-5-5`.
- `mcpServers.fwa` running `cli.ts mcp serve` as in [step 2](#common-set-up), with
  `"alwaysLoadTools": true` and `"trust": true`.
- `permissions.deny`: `edit`, `write_file`, `read_file`, `glob`, `grep_search`, `notebook_edit`,
  `run_shell_command`, `web_fetch`, `web_search`, `todo_write`, `save_memory`, `agent`, `skill`.

```bash
cd ~/code/app
FWA_EDGE_TOKEN=... qwen "write hello.txt" --approval-mode yolo
```

Verified (by `try.sh`, Qwen Code 0.29.3):

- Model calls through the proxy (the Anthropic SDK adds `/v1/messages`), with `max_tokens` from
  `samplingParams`; the key back redacted.
- A call of `mcp__fwa__write_file`; the file in the sandbox and back on disk.
- The request declared the role's `mcp__fwa__*` tools, Qwen's `tool_search` and `tool_call`,
  and none of its file or shell tools.
- Without `alwaysLoadTools` the served tools were deferred behind `tool_search`, and the fake
  model's call found nothing to call.
- `--approval-mode yolo` is needed for a one-shot run; it approves only what is declared, which is
  the served tools.
- The positional prompt must come before an array option such as `--exclude-tools`, which otherwise
  takes it as a value.

Not verified:

- The OpenAI Responses route (`modelProviders.openai[]` with `"wireApi": "responses"`, `baseUrl`
  `http://127.0.0.1:8412/openai/v1`, and `samplingParams.max_tokens`), and whether Qwen sends it as
  `max_output_tokens`.
- Its interactive mode, where project MCP servers can wait for approval.
- `qwen --acp` with our tools.

Limitations:

- Its default `openai` wire is Chat Completions, which `fwa egress serve` does not serve; use the
  `anthropic` provider, or `wireApi: "responses"`.
- Its Linux tool execution sandbox refuses to start when an MCP server is configured, so it cannot
  be combined with ours. With its tools denied it is not needed.
- A deny rule cannot hide one of the served tools (MCP tools are exempt); use the server's
  `excludeTools`.

Sources: [settings](https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/settings.md),
[model providers](https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/model-providers.md),
[MCP](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/mcp.md),
[skills](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/skills.md),
[hooks](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md),
[sandbox](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/sandbox.md); its
`--help` and bundled source at 0.29.3.

## Codex CLI

**Its extension points** (Codex CLI 0.173.0):

| Point | What it offers |
|---|---|
| MCP client | `[mcp_servers.<name>]` with `command`, `args`, `required`, `startup_timeout_sec`, `default_tools_approval_mode`; `codex mcp add` |
| ACP | None; `codex app-server` (experimental) is its own protocol (from its `--help` at 0.173.0) |
| Plugins and hooks | `plugins`, `hooks` in `config.toml` |
| Custom base URL | `[model_providers.<id>]` with `base_url`, `env_key`, `wire_api = "responses"` (the only wire) |
| Sandbox | Its own (bubblewrap on Linux), `sandbox_mode`; `codex sandbox` runs a command in it |
| AGENTS.md and skills | `AGENTS.md`, walking up; `project_doc_fallback_filenames`; skills |
| Sessions, SDK, headless | `codex exec` (`--json` for events), `resume`, `fork`, an SDK |

### Its loop over our parts: verified

[examples/interop/codex/config.toml](../examples/interop/codex/config.toml), as
`$CODEX_HOME/config.toml` (by default `~/.codex/config.toml`):

- `model = "gpt-5.2"`, `model_provider = "fwa"`, `approval_policy = "never"`,
  `sandbox_mode = "read-only"`, `web_search = "disabled"`.
- `[model_providers.fwa]`: `base_url = "http://127.0.0.1:8412/openai/v1"`,
  `env_key = "FWA_EDGE_TOKEN"`, `wire_api = "responses"`.
- `[mcp_servers.fwa]` running `cli.ts mcp serve` with `config.openai.json` as in
  [step 2](#common-set-up); `default_tools_approval_mode = "approve"`, `required = true`,
  `startup_timeout_sec = 60`.
- `[features]`: `shell_tool`, `unified_exec`, `view_image`, `apps`, `browser_use`, `computer_use`,
  `image_generation` and `plugins` all `false`; `[agents] enabled = false`.

```bash
cd ~/code/app
FWA_EDGE_TOKEN=... codex exec --strict-config --skip-git-repo-check "write hello.txt"
```

Codex sends no output limit and has no key for one; `config.openai.json` sets
`egressServe.missingOutputLimit` so that the proxy inserts `"max_output_tokens": 16000` into the
implementer's calls on the OpenAI route.

Verified by `try.sh` on 2026-12-03, Codex 0.173.0:

- Model calls reached the fake vendor through the proxy, which wrote `OutputLimitInserted` in its
  ledger for each; the key came back redacted.
- `--project` imported the project, and `fwa export --to` brought `hello.txt` back.
- `--strict-config` accepted every key above.
- Codex declared the served tools as one Responses `namespace` tool, `mcp__fwa`; the fake model's
  call ran as `mcp: fwa/write_file (completed)`, and the file was written in the sandbox.

Verified by hand on 2026-12-03, before the inserted limit, with a local shim that added the field:

- With the `[features]` above, its other declared tools were only `list_mcp_resources`,
  `list_mcp_resource_templates`, `read_mcp_resource`, `request_user_input` and the goal tools: no
  shell, no patch tool.
- `required = true` and `startup_timeout_sec` are needed: an optional server gets a short grace
  (`mcp_optional_startup_grace_ms`, default 1000 ms), shorter than `fwa mcp serve`'s start.
- Project trust is not needed for a server in `$CODEX_HOME/config.toml`.

Not verified:

- How a real vendor answers a call whose output limit the proxy inserted.
- Codex's interactive mode; its hooks, plugins and skills with our tools.

Limitations:

- A call whose usage cannot be read is charged up to the inserted limit, so a smaller number holds
  the budget more closely and cuts long answers short.
- Codex speaks only the Responses API, so the Anthropic route is not possible.
- `model_providers` cannot be set in a project's `.codex/config.toml`, only in `$CODEX_HOME`.
- Codex shows "Model metadata for `gpt-5.2` not found" and uses fallback metadata.
- Its tool result wraps ours ("Wall time: ... Output:").

Sources: [configuration reference](https://developers.openai.com/codex/config-reference),
[advanced configuration](https://developers.openai.com/codex/config-advanced),
[CLI reference](https://developers.openai.com/codex/cli/reference),
[Codex as an MCP server](https://developers.openai.com/codex/guides/agents-sdk),
[config.schema.json](https://github.com/openai/codex/blob/main/codex-rs/core/config.schema.json);
its `--help` at 0.173.0.

## Claude Code

**Its extension points** (Claude Code 2.1.335):

| Point | What it offers |
|---|---|
| MCP client | `.mcp.json`, `--mcp-config` and `--strict-mcp-config`; MCP tools deferred behind tool search unless `ENABLE_TOOL_SEARCH=false` |
| ACP | None built in; Zed's adapter (`claude-agent-acp`) makes it an ACP agent |
| Plugins and hooks | `--plugin-dir`, plugins; hooks (`PreToolUse` and others) in settings |
| Custom base URL | `ANTHROPIC_BASE_URL` with `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` (an LLM gateway) |
| Sandbox | Its own Bash sandbox, in settings |
| AGENTS.md and skills | `CLAUDE.md` (which can import `@AGENTS.md`); skills in `.claude/skills` |
| Sessions, SDK, headless | `-p` with `--output-format json` or `stream-json`, `--resume`, `--session-id`, the Agent SDK |

### Its loop over our parts: verified

[examples/interop/claude-code/.mcp.json](../examples/interop/claude-code/.mcp.json):
`mcpServers.fwa`, `type: "stdio"`, running `cli.ts mcp serve` as in [step 2](#common-set-up).

```bash
cd ~/code/app
ANTHROPIC_BASE_URL=http://127.0.0.1:8411/anthropic ANTHROPIC_API_KEY=$FWA_EDGE_TOKEN \
ANTHROPIC_MODEL=claude-opus-5-5 ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-opus-5-5 \
ENABLE_TOOL_SEARCH=false \
claude -p --mcp-config /path/to/.mcp.json --strict-mcp-config \
  --tools "" --allowedTools mcp__fwa__write_file -- "write hello.txt"
```

Verified (by `try.sh`, Claude Code 2.1.335, and again with 2.1.346 on 2026-12-12 after the change to `--tools ""`):

- Model calls through the proxy; the key back redacted; a call of `mcp__fwa__write_file`; the file
  in the sandbox and back on disk.
- `--tools ""` removed every built-in tool from the request: with Claude Code 2.1.346 (2026-12-12)
  it declared only the served `mcp__fwa__*` tools. The `--disallowedTools` list used before left
  `Agent`, `Skill`, `Workflow` and others declared (security review R7.3).
- Without `ENABLE_TOOL_SEARCH=false`, 2.1.335 declared none of the served tools, only its own
  (`Agent`, `ListAgents`, `ReportFindings`, `ScheduleWakeup`, `Skill`, `ToolSearch`,
  `DeferredToolPlaceholder`, `Workflow`), and the fake model found nothing to call.

Not verified:

- Its interactive mode, and whether it asks to approve a custom key there.
- What it does when the proxy answers 404 to a route it uses (such as `count_tokens`).
- Which MCP revision it chose.

Limitations:

- `--tools ""` is an allowlist of built-in tools: a tool a later version adds stays off. A denylist
  (`--disallowedTools`) lets it through.
- Every model variable it uses must name a priced model, or the proxy refuses that call.
- Anthropic API only: the OpenAI route is not possible.

Sources: [LLM gateway](https://code.claude.com/docs/en/llm-gateway),
[MCP](https://code.claude.com/docs/en/mcp),
[tool search](https://code.claude.com/docs/en/agent-sdk/tool-search),
[skills](https://code.claude.com/docs/en/skills), [hooks](https://code.claude.com/docs/en/hooks),
[headless](https://code.claude.com/docs/en/headless),
[settings](https://code.claude.com/docs/en/settings),
[memory](https://code.claude.com/docs/en/memory),
[ACP agents](https://agentclientprotocol.com/overview/agents); its `--help` at 2.1.335.

## Editors driving our loop

None of the five is an ACP client. Zed is: it starts an external agent from its `agent_servers`
setting. In Zed's `settings.json`:

```json
{
  "agent_servers": {
    "fwa": {
      "command": "node",
      "args": [
        "/path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts",
        "acp",
        "--config", "/path/to/fun-with-agents/examples/config.claude.json",
        "--dir", "/path/to/sessions/zed",
        "--follow-queue", "10000"
      ],
      "env": { "ANTHROPIC_API_KEY": "sk-ant-..." }
    }
  }
}
```

- `fwa acp` speaks ACP version 1 with `loadSession`. It refuses MCP servers from the editor,
  `additionalDirectories` and `systemPrompt`, never asks the editor for permission, files or a
  terminal, and answers `authenticate`, `session/set_mode`, `session/set_model` and a few others
  with "method not found" and the reason.
- Verified: `test-node/cli-acp.test.ts` drives it as a scripted ACP client, and
  `test-node/acp-sdk-client.test.ts` with the ACP library's own client
  ([below](#fwa-acp-and-the-acp-library)).
- Not verified: Zed itself, or any other editor. The settings follow the `command`, `args` and
  `env` shape of Zed's documentation; check its page for any further key your version wants.
- Limitation: the editor's `cwd` is checked but not used; the agent works in its session's
  `/workspace`. Import the project into a session first, and export after.
- The key is in `fwa acp`'s environment, not the editor's model settings, as for `fwa chat`.

Sources: [Zed external agents](https://zed.dev/docs/ai/external-agents),
[ACP agents](https://agentclientprotocol.com/overview/agents).

## The protocols' own libraries

Our own tests of `fwa mcp serve`, `fwa acp` and our MCP client write the protocols by hand, so they
can only show that we agree with ourselves. These tests put the protocols' published libraries on
the other side. Each library is a test-only dependency, at an exact version, of the package whose
tests use it; nothing outside the tests loads it. The model is scripted and every key is made up.

| Library | Version | Our side | Test |
|---|---|---|---|
| `@modelcontextprotocol/server-everything`, the MCP reference server | 2.4.1, and 2026.1.26 as `mcp-server-everything-2025` | The agent's MCP client, through the egress proxy | `packages/evals/evals/test-node/mcp-real-server.test.ts` |
| `@modelcontextprotocol/client`, the MCP TypeScript SDK's client | 2.5.0 | `fwa mcp serve` | `packages/hosts/host-node/test-node/mcp-sdk-client.test.ts` |
| `@agentclientprotocol/sdk`, the ACP library | 2.14.0 (ACP version 1) | `fwa acp` | `packages/hosts/host-node/test-node/acp-sdk-client.test.ts` |
| `@earendil-works/pi-coding-agent`, pi | 1.9.1 | `fwa rpc --dialect pi`, `fwa export --pi-session` | `packages/hosts/host-node/test-node/pi-rpc-client.test.ts` ([under pi](#pi)) |

### Our MCP client and a real MCP server

The server runs as its launcher runs it (`streamableHttp`) on a loopback port. The session, the
tool search, the egress proxy's rules and credential binding and the client are all real. The
configuration names `https://mcp.example.com/mcp`, since it must name an HTTPS URL, and the proxy's
transport sends each request to the loopback port by plain HTTP instead.

Verified against 2.4.1, which serves revision 2026-07-28:

- The probe (`server/discover`) found 2026-07-28, so no handshake followed; then `tools/list`.
- The tools were deferred until the model searched for them, then called directly and from
  `run_code`.
- Every request carried `MCP-Protocol-Version: 2026-07-28`, no session id, the tool's name in
  `Mcp-Name`, and the credential the proxy attached; each made for a tool call is in the session log
  under the rule that let it out.
- Results: text; a structured result checked against the tool's declared output schema; an argument
  the tool asks to be mirrored into a header, sent base64-encoded because it was not plain ASCII,
  which the server said back; an image, named and not carried; arguments outside the server's
  schema, refused before anything was sent.

Verified against 2026.1.26, the last release before 2026-07-28: the server refused the probe, our
client set up a 2025-11-25 session with `initialize`, and sent the session id it was given on every
later request, with nothing of the body repeated in headers.

The [client tests](../packages/agent/ext/test/mcp.test.ts) simulate an expired
[legacy session](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).
HTTP 404 with a session ID triggers one reconnect and retry, including when the body
contains a JSON-RPC error. The restarted 2026.1.26 reference server returns HTTP 400
instead, so that call fails with its status. The tests also cover
[modern structured results](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
containing arrays, scalars and JSON null. Servers across a real network remain unverified.

### `fwa mcp serve` and the MCP SDK client

The SDK client starts `fwa mcp serve` with its stdio transport. Verified in each of its three ways
of choosing a revision: pinned to 2026-07-28; `legacy`, its default, which opened with the 2025
handshake at 2025-11-25; and `auto`, whose probe runs in a second, short-lived `fwa mcp serve` on
the same session directory before it connected at 2026-07-28. In each:

- Our name, version and instructions; in 2026-07-28 the four revisions we speak; in 2025-11-25 a
  `ping`.
- The role's tools only; a write and a read, both in the session log.

Also verified, pinned to 2026-07-28:

- Tool errors with the reason, which the SDK passes on: a path the policy refuses, a tool the role
  lacks, bad arguments, an unknown tool, a missing file. `resources/list` is a protocol error,
  -32601. The connection still serves after all of them.
- Pinned to a revision we do not speak, the client fails to connect with error -32022, told the
  revisions we do.
- A call the client gives up on, by its abort signal or by its timeout, is cancelled: the turn it
  ran in stops as a user's stop does, and the next call works. This found a fault, now fixed:
  a stop that came while the turn's opening snapshot was being taken left the session on the
  sealed layer, and every later write was refused "layer is sealed". The agent now moves to the
  layer the snapshot opened (`packages/agent/core/test/turn-snapshots.test.ts`).

Not verified: other MCP client libraries, and the clients of the five harnesses beyond what their
sections say. Over stdio there is no HTTP status, so the 404 still unverified for Claude Code is its
answer from `fwa egress serve` on a route the proxy does not serve, which no library here reaches.

### `fwa acp` and the ACP library

The library's client starts `fwa acp` and speaks to it through its own parsing and session helpers.
Verified:

- `initialize` at version 1, a new session, and a prompt with text and a resource link: the reply
  streams as agent message chunks before the prompt ends `end_turn`.
- A tool call arrives as a `tool_call` of kind `edit`, pending, with its title and raw input, then
  `in_progress` and `completed`.
- `session/cancel` ends the prompt under way `cancelled`.
- `session/load` in a new process replays the conversation before it is answered; a session that
  does not exist is error -32002.
- Refused with a reason: an MCP server from the editor and a relative directory (-32602),
  `authenticate` (-32601).
- `fwa acp` asked the editor nothing in any of them, and exits 0 when its input ends.

Not verified: an editor built on the library, Zed among them.

## What this harness does not take from others, and why

- **A library over many providers (such as pi's pi-ai) as a model provider.** Models come only from
  Claude and OpenAI through their official SDKs (D13, A7). A gateway library would put third-party
  code between the agent and the vendor, and its own connections beside the egress proxy (D42).
- **Another native agent (pi, or any of the five) as a subagent.** A native process with its own
  network and secrets would break the separation of brain and hands (D2), the one executor (D8) and
  the one way out (D42).
- **Extensions that run in-process with no sandbox, and hooks with side effects on the host.**
  Hooks here are pure functions, or commands inside the realm (D47, D52).
- **Permission prompts or modes.** The agent always runs without asking (D50); the sandbox, the
  egress proxy, sandbox parameters the agent cannot change, policy, budgets and hooks make that
  safe.
- **Branches inside one session** (pi's session trees). A session here is one log;
  `fwa sessions fork` copies a whole session instead.

## Gaps in our interfaces

Listed, not built.

- **A Chat Completions route.** Many OpenAI-compatible clients, Qwen Code's default among them,
  speak `/v1/chat/completions`, which the proxy does not serve.
- **`count_tokens` and `/v1/models`.** Clients that probe them get 404.
- **Serving a session `fwa import` made.** `fwa mcp serve` refuses one ([DESIGN 29.3](DESIGN.md#293-entry-points-for-other-programs) says why).
- **ACP `cwd` as the project.** `fwa acp` could import the editor's `cwd` into a new session, and
  export on request.
- **`fwa sandbox exec`.** A named sandbox is reachable by another harness only through
  `mcp serve --sandbox`.
- **Skill front matter.** Our parser refuses keys other harnesses use (`disable-model-invocation`,
  `argument-hint`, `allowedTools`). Ignoring unknown keys with a warning, and mapping tool names
  (`Read` to `read_file`), would let their skills load.
- **Session import.** Only our sessions out to pi, one way. No importer for pi, opencode, Qwen Code,
  Codex or Claude Code sessions.
- **MCP over HTTP.** `fwa mcp serve` speaks stdio only; a harness running in another container
  cannot reach it.
- **A thinking level in the pi export.** `fwa export --pi-session` could write the configured
  effort as a `thinking_level_change` entry, so pi resumes at it rather than at its own default.
- **A 2025 MCP server that forgets a session with 400.** Our client sets up a new session only on
  404, as the protocol says; against such a server, restarted, the call fails with the status
  (`mcp-real-server.test.ts`) and the stale session is kept.
