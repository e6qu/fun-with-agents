# Mixing and matching with other harnesses

How this harness combines with five others: opencode, pi, Qwen Code, Codex CLI and
Claude Code. For each one, in both directions:

- **Its loop over our parts**: our sandbox as its tool executor, our egress proxy as
  its model endpoint, our skills and AGENTS.md, our protected paths and policy.
- **Our loop with its parts**: its skills and instructions, its sessions, and its
  front ends or editors driving `fwa acp`.

Each combination has a worked example, what was verified and how, what was not, and
its limitations. The [comparison table](#comparison) sums them up.

## How this was checked

- **Versions.** opencode 1.19.6 (`opencode-ai` on npm), pi 1.7.0
  (`@earendil-works/pi-coding-agent`), Qwen Code 0.29.3 (`@qwen-code/qwen-code`),
  Codex CLI 0.173.0 (`@openai/codex`) and Claude Code 2.1.335
  (`@anthropic-ai/claude-code`), installed outside the repository, on Linux with
  Node 26, on 2026-12-03.
- **No real model.** Every run used the scripted vendors of
  `packages/hosts/host-node/test-node/fake-vendor.ts`, loaded into `fwa egress serve`
  in place of api.anthropic.com and api.openai.com. The fake model asks for one call
  of the served `write_file`, then says back what the tool answered and the key it was
  sent.
- **Works and verified** means a run of the other harness's real binary did the
  thing, or, for our side alone, our tests show it.
  [`examples/interop/try.sh`](../examples/interop/try.sh) repeats the runs marked
  "by `try.sh`"; the others were by hand, and say so.
- **Works and documented only** means the other harness's documentation (cited at the
  end of its section) or its `--help` says it works, and no run here tried it.
- Each claim about another harness is cited, or marked "from its `--help` at version
  X". Its documentation can change after this date.

## The boundaries

An agent harness has four boundaries: the loop that decides, the tools and the
sandbox that act, the egress path that holds the keys, and the model. This
harness lets another loop take the middle two through two commands, and lets an
editor drive its own loop through a third.

```mermaid
flowchart LR
  accTitle: The boundaries another harness can swap
  accDescr {
    Another harness's loop sends model calls and tool calls.
    Its tool calls can go over MCP on standard input and output to fwa mcp serve, which runs one role's tools in this harness's sandbox, checked by the role's policy, hooks and protected paths and written to a session log.
    Its model calls can go over HTTP to fwa egress serve at its custom base URL, with a token in place of a key; the proxy applies the role's rules and budgets, attaches the real key and calls the vendor.
    The other harness's own tools should be turned off, since nothing here contains them.
    An editor that speaks the Agent Client Protocol drives this harness's own loop through fwa acp, which uses the same sandbox and calls the vendor through the same egress rules.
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
  end
  model["Model vendor: Anthropic Messages or OpenAI Responses"]
  loop -- "tool calls over MCP (stdio)" --> mcp
  mcp --> sandbox
  loop -- "model calls at its base URL" --> egress
  loop -.- own
  editor -- "ACP (stdio)" --> acp
  acp --> sandbox
  acp -- "the same egress rules, in process" --> model
  egress -- "with the real key" --> model
```

Which boundary each harness lets you swap for ours:

| Harness | Tools and sandbox (MCP client) | Its own tools off | Model endpoint (custom base URL) | Its loop as ACP agent | Drives `fwa acp` |
|---|---|---|---|---|---|
| opencode 1.19.6 | Yes, `mcp` in `opencode.json` | Yes, `permission` | Yes, `provider.<id>.options.baseURL` | Yes, `opencode acp` | No: it is an agent, not a client |
| pi 1.7.0 | Yes, `mcp.json` | Yes, `--no-builtin-tools` | Yes, `models.json` `baseUrl` | No (RPC mode instead) | No |
| Qwen Code 0.29.3 | Yes, `mcpServers` | Yes, `permissions.deny` | Yes, `modelProviders[].baseUrl` | Yes, `qwen --acp` | No |
| Codex CLI 0.173.0 | Yes, `mcp_servers` | Yes, `[features]` | Yes, `model_providers.<id>.base_url` | No (app server instead) | No |
| Claude Code 2.1.335 | Yes, `--mcp-config` | Yes, `--disallowedTools` | Yes, `ANTHROPIC_BASE_URL` | Through an adapter only | No |

## Comparison

Values: **Works and verified** (a run here, or our own tests for our side), **Works
and documented only** (its docs or `--help` say so; not run here), **Not possible**
(with why). "Our" is this harness.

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
| Our loop, its sessions | Not possible: no importer | Ours out to pi only, works and verified against its documented format (`fwa export --pi-session`); not possible the other way | Not possible: no importer | Not possible: no importer | Not possible: no importer |
| Its front end driving our loop | Not possible: it is an ACP agent, not a client | Works and verified on our side (`fwa rpc --dialect pi`); no pi front end run | Not possible: it is an ACP agent, not a client | Not possible: it has no ACP client | Not possible: it has no ACP client |

- "Checked in the served tools": the role's policy and protected paths are applied
  inside `fwa mcp serve` on every call, so they hold for any client. A run by hand
  showed a `write_file` to a `ReadOnly` path refused
  ([below](#protected-paths-and-policy)).
- Skills rows: this harness's SKILL.md parser was run on the front matter each harness
  documents ([below](#skills-and-instructions)).
- Instruction files, our loop: `AGENTS.md` is read by `instructionFiles`, covered by
  `packages/agent/core/test/project.test.ts`; it is the same file each of them reads.

## Common set-up

Every worked example uses these pieces. Paths in the files are placeholders:
`/path/to/fun-with-agents` is this checkout, `/path/to/sessions` a directory for
session logs, `/path/to/project` the project the other agent works on. All commands
need Node 26 as `node`.

**1. The egress proxy.** One per configuration, since each shipped configuration holds
one vendor's key. The token must be at least 32 characters.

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

- Routes: `POST /anthropic/v1/messages` and `POST /openai/v1/responses` only. Others,
  such as `/v1/messages/count_tokens`, `/v1/models` and `/v1/chat/completions`, get 404.
- A call must name a model the configuration prices (`claude-opus-5-5`, `gpt-5.2`).
- A call that sets no `max_tokens` (Anthropic) or `max_output_tokens` (OpenAI) is
  refused, or given one, as the configuration's `egressServe.missingOutputLimit` says
  for the role and the route. The number is checked when the configuration is read: it
  must be on a route the role reaches with a key, and no more than the output limit of
  any model of that vendor the configuration prices. The shipped configurations give
  the agent roles 16000 on their vendor's route and refuse elsewhere. An inserted limit
  is written in the ledger as `OutputLimitInserted`, and the call is charged up to it.
- It listens on loopback only and refuses a request with an `Origin` header.
- What was spent is in `<dir>/egress-ledger.jsonl`.

**2. The served tools.** The other harness starts this itself, from its MCP settings:

```bash
node /path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts mcp serve \
  --config /path/to/fun-with-agents/examples/config.claude.json --role implementer \
  --dir /path/to/sessions/<name> --project /path/to/project
```

- It serves the role's tools (26 for `implementer`) over MCP on standard input and
  output. Each call runs in the sandbox, is checked by the role's policy, hooks and
  bounds, and is written to the session log (`fwa log --config <file> --dir <dir>`).
- It needs no key: it never calls a model. A role that holds `spawn` is refused.
- It takes about 2.5 seconds to start. Give the other harness a startup timeout of
  several seconds.
- `--sandbox <name> --sandboxes <dir>` serves the role in a named sandbox that other
  sessions share (`fwa sandbox create`, [USAGE](USAGE.md)). A named sandbox has no
  other way in for another harness: there is no `fwa sandbox exec`.

**3. A project in and out.** The served tools work in the session's `/workspace`, not
in the other harness's working directory. `--project <dir>` on `mcp serve` imports the
project into the session before the first call, once: when the other harness starts
the server again, the session is served as it is. After the run, take the change back:

```bash
F="node /path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts"
C=/path/to/fun-with-agents/examples/config.claude.json
# ... run the other harness, whose MCP settings serve /path/to/sessions/app with --project ~/code/app ...
$F diff --stat --config $C --dir /path/to/sessions/app
$F export --to ~/code/app --config $C --dir /path/to/sessions/app    # or --patch changes.patch
```

- `export` compares with what was imported, and names a file changed on disk since
  rather than writing over it.
- `mcp serve` refuses a session whose latest import is another directory, and a
  session that `fwa import` made ("was not made by fwa mcp serve"): such a session's
  agent was made with the configuration's root role.
- `try.sh` does this for every harness it runs and checks that `hello.txt` comes back
  to the project on disk.

**4. Contain the other agent.** `fwa egress serve` protects the keys and the budgets,
and nothing else. The other harness's own tools (shell, edit, fetch) still run on the
host with your permissions. Turn them off, as each example does, so the served tools
are the only ones, and keep the vendor keys out of its environment.

### Protected paths and policy

These are checked inside `fwa mcp serve`, on every call, whoever the client is.

- Verified by hand on 2026-12-03, with a scripted MCP client against
  `examples/config.claude.json`, role `implementer`:
  - `write_file` of `CODEOWNERS` (a `ReadOnly` protected path) was refused: "denied:
    /workspace/CODEOWNERS is read-only: project.protectedPaths protects it".
  - `write_file` of a new `notes.txt` was allowed: "added /workspace/notes.txt".
  - An existing file not read first was refused ("you have not read it in this layer").
- `Hidden` paths act at `fwa import` and `fwa export`: import leaves them out, and
  export never touches them. By hand on 2026-12-03, a served role could still create
  `/workspace/.env` (`**/.env` is `Hidden` in the shipped configurations), and `fwa
  export --to` left it out: "left out, hidden by project.protectedPaths: .env".
- `test-node/cli-mcp.test.ts` covers the role's path rules refusing a write,
  containment (no network, no host files), named sandboxes, and the refusal of a role
  that holds `spawn`.
- Limitation: the other harness's own tools, if left on, are checked by none of this.

### Skills and instructions

Where each harness looks, and whether the formats cross:

| Harness | Skill folders | Instruction files | Front matter beyond the open format |
|---|---|---|---|
| Ours | The configuration's `extensions.skills.roots`, paths inside the sandbox (the shipped ones: `/workspace/skills`, `/memory/skills`) | `instructionFiles`: `AGENTS.md`, walking up to `/workspace` | Refused. `allowed-tools` must name our tools (`read_file`) |
| opencode | `.opencode/skill` or `skills`, `.claude/skills`, `.agents/skills`; `skills.paths` (from its built-in text at 1.19.6) | `AGENTS.md`, `CLAUDE.md` (unless turned off) and `CONTEXT.md`; `instructions` in `opencode.json` (the same) | Ignored |
| pi | `~/.pi/agent/skills`, `.pi/skills`, `~/.agents/skills`, `.agents/skills`; `--skill <path>` | `AGENTS.md` and `CLAUDE.md` (`--no-context-files` turns them off, from its `--help` at 1.7.0) | `disable-model-invocation`; `allowed-tools` parsed but ignored |
| Qwen Code | `.qwen/skills`, `.agents/skills`, `~/.qwen/skills`, `~/.agents/skills`, `skills.directories` | `QWEN.md` and `AGENTS.md` (from its bundled source at 0.29.3); `context.fileName` | `allowedTools`, `hooks`, `paths` and others |
| Codex CLI | `.agents/skills` (project) and `~/.agents/skills`, by its documentation as found by search; `skills.config` entries by SKILL.md path (its config schema) | `AGENTS.md`, walking up; `project_doc_fallback_filenames` | Not checked here |
| Claude Code | `.claude/skills`, `~/.claude/skills`, plugins | `CLAUDE.md`; `@AGENTS.md` in it imports one | `disable-model-invocation`, `argument-hint`, `hooks`; `allowed-tools` with its own tool names (`Read`, `Bash(git *)`) |

What this harness's parser (`agentSkillMatter` in `packages/agent/ext`) made of each
kind of front matter, run by hand on 2026-12-03:

| Front matter | Result |
|---|---|
| `name`, `description` (the open format; pi, opencode) | Accepted, all the role's tools |
| `license`, `compatibility`, `metadata` (opencode's optional keys) | Accepted |
| `allowed-tools: read_file write_file` (ours) | Accepted, only those two tools |
| `allowed-tools: Read, Bash(git *)` (Claude Code) | Refused: "names of this harness's tools, such as read_file" |
| `disable-model-invocation`, `argument-hint` (Claude Code, pi) | Refused: "only the keys name, description, license, compatibility, metadata, allowed-tools" |
| `allowedTools` (Qwen Code) | Refused, the same way |

And the other way: opencode 1.19.6 found our skill (with `allowed-tools: read_file
write_file`) in a project's `.agents/skills/release-notes/SKILL.md`, by `opencode debug
skill`. Pi documents that it parses and ignores `allowed-tools`.

To share one skill between this harness and the others:

- Keep to `name`, `description` and, if needed, `license`, `compatibility` and
  `metadata`. Leave `allowed-tools` out, or our parser and Claude Code will read it
  differently.
- Put it in `.agents/skills/<name>/SKILL.md` for the other harness (opencode, pi and
  Qwen Code document that folder; Codex's documentation is reported to), and under a
  folder of `extensions.skills.roots` for ours. A root is a path in the sandbox, so
  `"roots": ["/workspace/.agents/skills"]` reads an imported project's folder (not run
  here).
- The `name` must be the folder's name (ours refuses a mismatch).

For instructions: this harness reads `AGENTS.md` files in the workspace, walking up
from the working directory to `/workspace`. An imported project's `AGENTS.md` is read
as it is. Codex, opencode, pi and Qwen Code read `AGENTS.md` too, so one file serves
all of them. A `CLAUDE.md` or `QWEN.md` alone is not read here: add `QWEN.md` or
`CLAUDE.md` to `instructionFiles.names` to read them.

Limitations, for every harness below:

- The other harness reads its skills and `AGENTS.md` from its own working directory
  on the host, and our tools work in `/workspace`. After the import (`--project`), both hold the
  same files; changes made through the served tools reach the host only at `fwa
  export`.
- A skill's scripts run with the other harness's own shell if it has one on; with its
  tools off as below, a skill can only use the served tools.

## opencode

**Its extension points** (opencode 1.19.6, the `opencode-ai` package; a V2 with a
different configuration format is published as `@opencode/cli`):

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

The model through `fwa egress serve` (Anthropic route), the tools through `fwa mcp
serve`, its own tools denied. `opencode.json` in the project directory
([examples/interop/opencode/opencode.json](../examples/interop/opencode/opencode.json)):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "anthropic": {
      "options": {
        "baseURL": "http://127.0.0.1:8411/anthropic/v1",
        "apiKey": "{env:FWA_EDGE_TOKEN}"
      },
      "models": {
        "claude-opus-5-5": {
          "name": "claude-opus-5-5 through fwa egress serve",
          "limit": { "context": 200000, "output": 16000 }
        }
      }
    }
  },
  "model": "anthropic/claude-opus-5-5",
  "small_model": "anthropic/claude-opus-5-5",
  "mcp": {
    "fwa": {
      "type": "local",
      "command": [
        "node",
        "/path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts",
        "mcp", "serve",
        "--config", "/path/to/fun-with-agents/examples/config.claude.json",
        "--role", "implementer",
        "--dir", "/path/to/sessions/opencode-implementer",
        "--project", "/path/to/project"
      ],
      "enabled": true
    }
  },
  "permission": {
    "*": "deny",
    "fwa_*": "allow"
  }
}
```

```bash
cd ~/code/app
FWA_EDGE_TOKEN=... opencode run "write hello.txt"
```

Verified (by `try.sh`, opencode 1.19.6):

- Its model calls went through the proxy with the token, and the key the fake vendor
  said back reached opencode as `[REDACTED:model-key]`.
- It started `fwa mcp serve`, called `fwa_write_file`, and the file was written in the
  sandbox; `fwa export --to` brought it back to the project.
- With `"*": "deny"` and `"fwa_*": "allow"`, the request declared only the role's 26
  `fwa_*` tools: none of opencode's own.
- `small_model` is set to the same model, so that any call opencode makes with its
  small model names one the configuration prices; the proxy refuses any other.

Not verified:

- The OpenAI route (`"openai"` provider with `baseURL` at
  `http://127.0.0.1:8412/openai/v1`): not run.
- opencode V2 (`@opencode/cli` 2.4.4): its documentation puts servers under
  `mcp.servers` and providers under `providers`. One attempt here ended in "No MCP
  servers configured" and was not pursued. Use V1 for now.
- Its interactive mode, `opencode serve`, and its plugins.

Limitations:

- The `permission` keys are opencode's: a plugin or a later configuration layer can
  turn its tools back on. Check the request (or `opencode debug config`) after changes.
- MCP tools are named `fwa_<tool>`; a skill or prompt that names `write_file` means
  the served one only when opencode's own `write` is denied.

### Our loop with its parts

- **Its skills**: verified accepted by our parser (the open format, plus `license`,
  `compatibility`, `metadata`). Copy `.opencode/skills/<name>` into a skills root of
  the workspace, or import the project and add the folder as a root.
- **Its instructions**: the same `AGENTS.md`, read by `instructionFiles` once imported.
- **Its sessions**: not possible. opencode exports its own JSON format; there is no
  importer here.
- **Its front end**: not possible. opencode is an ACP agent, not a client, so it
  cannot drive `fwa acp`.

Sources (V1 pages where V1 and V2 differ): [config](https://opencode.ai/v1/docs/config/),
[providers](https://opencode.ai/v1/docs/providers/),
[MCP servers](https://opencode.ai/v1/docs/mcp-servers/),
[permissions](https://opencode.ai/v1/docs/permissions/),
[skills](https://opencode.ai/v1/docs/skills/), [rules](https://opencode.ai/v1/docs/rules/),
[ACP](https://opencode.ai/docs/acp/), [plugins](https://opencode.ai/docs/plugins/),
[V2 config](https://opencode.ai/v2/docs/config/),
[README](https://github.com/anomalyco/opencode); its `--help` and built-in
`customize-opencode` skill (`opencode debug skill`) at 1.19.6.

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

The files go in pi's agent directory (`~/.pi/agent`, or `--agent-dir`).
[examples/interop/pi/models.json](../examples/interop/pi/models.json):

```json
{
  "providers": {
    "fwa-anthropic": {
      "baseUrl": "http://127.0.0.1:8411/anthropic",
      "api": "anthropic-messages",
      "apiKey": "$FWA_EDGE_TOKEN",
      "models": [
        {
          "id": "claude-opus-5-5",
          "contextWindow": 200000,
          "maxTokens": 16000,
          "cost": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5 }
        }
      ]
    },
    "fwa-openai": {
      "baseUrl": "http://127.0.0.1:8412/openai/v1",
      "api": "openai-responses",
      "apiKey": "$FWA_EDGE_TOKEN",
      "models": [
        {
          "id": "gpt-5.2",
          "contextWindow": 200000,
          "maxTokens": 16000,
          "cost": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5 }
        }
      ]
    }
  }
}
```

[examples/interop/pi/mcp.json](../examples/interop/pi/mcp.json):

```json
{
  "mcpServers": {
    "fwa": {
      "exposure": "direct",
      "command": "node",
      "args": [
        "/path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts",
        "mcp", "serve",
        "--config", "/path/to/fun-with-agents/examples/config.claude.json",
        "--role", "implementer",
        "--dir", "/path/to/sessions/pi-implementer",
        "--project", "/path/to/project"
      ]
    }
  }
}
```

```bash
cd ~/code/app
FWA_EDGE_TOKEN=... pi --provider fwa-anthropic --model claude-opus-5-5 --no-builtin-tools -p "write hello.txt"
FWA_EDGE_TOKEN=... pi --provider fwa-openai --model gpt-5.2 --no-builtin-tools -p "write hello.txt"
```

Verified (by `try.sh`, pi 1.7.0):

- Both providers: model calls through the proxy, the key back redacted, a call of
  `mcp__fwa__write_file`, the file in the sandbox and back on disk after `fwa export`.
- `--no-builtin-tools` leaves only the served tools. By hand on 2026-12-02, a call of
  pi's own `bash` was answered "Tool bash not found".
- By hand on 2026-12-02: pi connected with `"protocol": "2026-07-28"` as well.

Not verified:

- MCP tools behind `codemode` (pi's default exposure).
- Its interactive mode, extensions, and its container set-up with our tools.

Limitations:

- `--no-builtin-tools` keeps extension tools: an installed extension's tools are not
  contained. `--no-extensions` turns those off (from its `--help` at 1.7.0).
- `maxTokens` in `models.json` is what pi sends as the output cap; the proxy needs one.

### Our loop with its parts

- **Its skills**: verified accepted when they keep to the open format; refused with
  `disable-model-invocation`, which pi documents.
- **Its instructions**: the same `AGENTS.md`. A `CLAUDE.md` is not read unless named
  in `instructionFiles.names`.
- **Its sessions**: one way only. `fwa export --pi-session <file>` writes our main
  conversation as a pi session file, version 3, checked against pi's documented format
  by `test-node/cli-interop.test.ts`; no pi read one here. A pi session cannot be
  imported.
- **Its front ends**: `fwa rpc --dialect pi` speaks pi's RPC mode (`prompt`, `steer`,
  `follow_up`, `abort`, the state queries, model changes and pi's events); commands
  with no counterpart (`bash`, `fork`, `set_thinking_level`) fail with the reason.
  Driven as a child process in `test-node/cli-rpc.test.ts`, against exchanges
  transcribed from pi's RPC documentation; no pi front end was run against it.

Sources: [README](https://github.com/earendil-works/pi),
[MCP](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md),
[models](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md),
[skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md),
[extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md),
[containerization](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/containerization.md),
[RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md),
[SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md);
its `--help` at 1.7.0.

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

`.qwen/settings.json` in the project
([examples/interop/qwen-code/settings.json](../examples/interop/qwen-code/settings.json)):

```json
{
  "modelProviders": {
    "anthropic": [
      {
        "id": "claude-opus-5-5",
        "name": "claude-opus-5-5 through fwa egress serve",
        "envKey": "FWA_EDGE_TOKEN",
        "baseUrl": "http://127.0.0.1:8411/anthropic",
        "generationConfig": {
          "contextWindowSize": 200000,
          "samplingParams": { "max_tokens": 16000 }
        }
      }
    ]
  },
  "security": { "auth": { "selectedType": "anthropic" } },
  "model": { "name": "claude-opus-5-5" },
  "mcpServers": {
    "fwa": {
      "command": "node",
      "args": [
        "/path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts",
        "mcp", "serve",
        "--config", "/path/to/fun-with-agents/examples/config.claude.json",
        "--role", "implementer",
        "--dir", "/path/to/sessions/qwen-code-implementer",
        "--project", "/path/to/project"
      ],
      "alwaysLoadTools": true,
      "trust": true
    }
  },
  "permissions": {
    "deny": [
      "edit", "write_file", "read_file", "glob", "grep_search", "notebook_edit",
      "run_shell_command", "web_fetch", "web_search", "todo_write", "save_memory", "agent", "skill"
    ]
  }
}
```

```bash
cd ~/code/app
FWA_EDGE_TOKEN=... qwen "write hello.txt" --approval-mode yolo
```

Verified (by `try.sh`, Qwen Code 0.29.3):

- Model calls through the proxy at `http://127.0.0.1:8411/anthropic` (the Anthropic
  SDK adds `/v1/messages`), with `max_tokens` from `samplingParams`; the key back
  redacted.
- A call of `mcp__fwa__write_file`; the file in the sandbox and back on disk.
- The request declared the role's 26 `mcp__fwa__*` tools, Qwen's `tool_search` and
  `tool_call`, and none of its file or shell tools.
- Without `alwaysLoadTools`, the served tools were not declared at all (deferred
  behind `tool_search`), and the fake model's call found nothing to call.
- `--approval-mode yolo` is needed for a one-shot run with no prompt to answer; it
  approves only what is declared, which is the served tools.
- The positional prompt must come before an array option such as `--exclude-tools`,
  which otherwise takes it as a value.

Not verified:

- The OpenAI Responses route (`modelProviders.openai[]` with `"wireApi":
  "responses"`, `baseUrl` `http://127.0.0.1:8412/openai/v1`, and
  `samplingParams.max_tokens`): not run, and whether Qwen sends it as
  `max_output_tokens` was not checked.
- Its interactive mode, where project MCP servers can wait for approval.
- `qwen --acp` with our tools.

Limitations:

- Its default `openai` wire is Chat Completions, which `fwa egress serve` does not
  serve; use the `anthropic` provider, or `wireApi: "responses"`.
- Its Linux tool execution sandbox refuses to start when an MCP server is configured,
  so it cannot be combined with ours. With its tools denied it is not needed.
- MCP tools are exempt from `permissions.deny` removal; that is fine here, but a deny
  rule cannot hide one of the served tools (use the server's `excludeTools`).

### Our loop with its parts

- **Its skills**: refused when they use `allowedTools` (or other Qwen keys); accepted
  in the open format.
- **Its instructions**: `AGENTS.md` is shared. `QWEN.md` is read here only if added to
  `instructionFiles.names`.
- **Its sessions**: not possible; no importer.
- **Its front end**: not possible; Qwen is an ACP agent, not a client.

Sources: [settings](https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/settings.md),
[model providers](https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/model-providers.md),
[MCP](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/mcp.md),
[skills](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/skills.md),
[hooks](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md),
[sandbox](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/sandbox.md);
its `--help` and bundled source at 0.29.3.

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

`$CODEX_HOME/config.toml` (by default `~/.codex/config.toml`)
([examples/interop/codex/config.toml](../examples/interop/codex/config.toml)):

```toml
model = "gpt-5.2"
model_provider = "fwa"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"

[model_providers.fwa]
name = "fwa egress serve"
base_url = "http://127.0.0.1:8412/openai/v1"
env_key = "FWA_EDGE_TOKEN"
wire_api = "responses"

[mcp_servers.fwa]
command = "node"
args = [
  "/path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts",
  "mcp", "serve",
  "--config", "/path/to/fun-with-agents/examples/config.openai.json",
  "--role", "implementer",
  "--dir", "/path/to/sessions/codex-implementer",
  "--project", "/path/to/project",
]
default_tools_approval_mode = "approve"
required = true
startup_timeout_sec = 60

[features]
shell_tool = false
unified_exec = false
view_image = false
apps = false
browser_use = false
computer_use = false
image_generation = false
plugins = false

[agents]
enabled = false
```

```bash
cd ~/code/app
FWA_EDGE_TOKEN=... codex exec --strict-config --skip-git-repo-check "write hello.txt"
```

Codex sends no output limit, and its configuration schema has no key for one. The
shipped `config.openai.json` sets `egressServe.missingOutputLimit` so that the proxy
inserts `"max_output_tokens": 16000` into the implementer's calls on the OpenAI route.

Verified by `try.sh` on 2026-12-03, Codex 0.173.0:

- Model calls reached the fake vendor through the proxy, which wrote
  `OutputLimitInserted` in its ledger for each; the key came back redacted.
- `--project` imported the project, and `fwa export --to` brought `hello.txt` back to
  it.
- `--strict-config` accepted every key above.
- Codex declared the served tools as one Responses `namespace` tool, `mcp__fwa`,
  holding `write_file` and the rest; the fake model's call ran as
  `mcp: fwa/write_file (completed)`, and the file was written in the sandbox.

Verified by hand on 2026-12-03, before the inserted limit, with a local shim that added
the field:
- With the `[features]` above, its other declared tools were only
  `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`,
  `request_user_input` and the goal tools: no shell, no patch tool.
- `required = true` and `startup_timeout_sec` are needed: an optional server gets a
  short grace (`mcp_optional_startup_grace_ms`, default 1000 ms) and `fwa mcp serve`
  takes about 2.5 seconds, so without them the tools were not declared.
- Project trust is not needed for a server in `$CODEX_HOME/config.toml`.

Not verified:

- How a real vendor answers a call whose output limit the proxy inserted.
- Codex's interactive mode; its hooks, plugins and skills with our tools.

Limitations:

- Every call is charged up to the inserted limit when the vendor's usage cannot be
  read, so a smaller number holds the budget more closely and cuts long answers short.
- Codex speaks only the Responses API, so the Anthropic route is not possible.
- `model_providers` cannot be set in a project's `.codex/config.toml`, only in
  `$CODEX_HOME`.
- Codex shows "Model metadata for `gpt-5.2` not found" and uses fallback metadata.
- Its tool result wraps ours ("Wall time: ... Output:").

### Our loop with its parts

- **Its skills**: documented in `.agents/skills`; accepted here if they keep to the
  open format. Not run.
- **Its instructions**: the same `AGENTS.md`.
- **Its sessions**: not possible; no importer.
- **Its front end**: not possible; it has no ACP client.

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

```json
{
  "mcpServers": {
    "fwa": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/path/to/fun-with-agents/packages/hosts/host-node/src/cli/cli.ts",
        "mcp", "serve",
        "--config", "/path/to/fun-with-agents/examples/config.claude.json",
        "--role", "implementer",
        "--dir", "/path/to/sessions/claude-code-implementer",
        "--project", "/path/to/project"
      ]
    }
  }
}
```

```bash
cd ~/code/app
ANTHROPIC_BASE_URL=http://127.0.0.1:8411/anthropic ANTHROPIC_API_KEY=$FWA_EDGE_TOKEN \
ANTHROPIC_MODEL=claude-opus-5-5 ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-opus-5-5 \
ENABLE_TOOL_SEARCH=false \
claude -p --mcp-config /path/to/.mcp.json --strict-mcp-config \
  --allowedTools mcp__fwa__write_file \
  --disallowedTools Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch -- "write hello.txt"
```

Verified (by `try.sh`, Claude Code 2.1.335):

- Model calls through the proxy; the key back redacted; a call of
  `mcp__fwa__write_file`; the file in the sandbox and back on disk.
- `--disallowedTools` removed those tools from the request.
- Without `ENABLE_TOOL_SEARCH=false`, 2.1.335 declared none of the served tools,
  only its own (`Agent`, `ListAgents`, `ReportFindings`, `ScheduleWakeup`, `Skill`,
  `ToolSearch`, `DeferredToolPlaceholder`, `Workflow`), and the fake model found
  nothing to call. 2.1.334 declared them (a run on 2026-12-02).

Not verified:

- Its interactive mode, and whether it asks to approve a custom key there.
- What it does when the proxy answers 404 to a route it uses (such as
  `count_tokens`).
- Which MCP revision it chose.

Limitations:

- Claude Code still declares `Agent`, `Skill`, `Workflow` and a few others; add them to
  `--disallowedTools` if a subagent or skill must not run.
- Every model variable it uses must name a model the configuration prices, or the
  proxy refuses that call.
- Anthropic API only: the OpenAI route is not possible.

### Our loop with its parts

- **Its skills**: refused when they use its keys (`disable-model-invocation`,
  `argument-hint`) or its tool names in `allowed-tools`; accepted in the open format.
- **Its instructions**: `CLAUDE.md` is not read here unless added to
  `instructionFiles.names`; keep shared instructions in `AGENTS.md`.
- **Its sessions**: not possible; no importer.
- **Its front end**: not possible; it is not an ACP client.

Sources: [LLM gateway](https://code.claude.com/docs/en/llm-gateway),
[MCP](https://code.claude.com/docs/en/mcp),
[tool search](https://code.claude.com/docs/en/agent-sdk/tool-search),
[skills](https://code.claude.com/docs/en/skills),
[hooks](https://code.claude.com/docs/en/hooks),
[headless](https://code.claude.com/docs/en/headless),
[settings](https://code.claude.com/docs/en/settings),
[memory](https://code.claude.com/docs/en/memory),
[ACP agents](https://agentclientprotocol.com/overview/agents); its `--help` at 2.1.335.

## Editors driving our loop

None of the five is an ACP client. An editor is: Zed starts an external agent from its
`agent_servers` setting. In Zed's `settings.json`:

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

- `fwa acp` speaks ACP version 1 with `loadSession`. It refuses MCP servers from the
  editor, `additionalDirectories` and `systemPrompt`, never asks the editor for
  permission, files or a terminal, and answers `authenticate`, `session/set_mode`,
  `session/set_model` and a few others with "method not found" and the reason.
- Verified: `test-node/cli-acp.test.ts` drives it as a scripted ACP client.
- Not verified: Zed itself, or any other editor. The settings above follow the
  `command`, `args` and `env` shape of Zed's documentation; check its page for any
  further key your version wants.
- Limitation: the editor's `cwd` is checked but not used; the agent works in its
  session's `/workspace`. Import the project into a session first, and export after.
- The key is in `fwa acp`'s environment, not the editor's model settings: this process
  holds it, as `fwa chat` does.

Sources: [Zed external agents](https://zed.dev/docs/ai/external-agents),
[ACP agents](https://agentclientprotocol.com/overview/agents).

## What this harness does not take from others, and why

- **A library over many providers (such as pi's pi-ai) as a model provider.** Models
  come only from Claude and OpenAI through their official SDKs (D13, A7). A gateway
  library would put third-party code between the agent and the vendor, and its own
  connections beside the egress proxy (D42).
- **Another native agent (pi, or any of the five) as a subagent.** A native process
  with its own network and secrets would break the separation of brain and hands (D2), the one executor (D8)
  and the one way out (D42).
- **Extensions that run in-process with no sandbox, and hooks with side effects on the
  host.** Hooks here are pure functions, or commands inside the realm (D47, D52).
- **Permission prompts or modes.** The agent always runs without asking (D50); the
  sandbox, the egress proxy, sandbox parameters the agent cannot change, policy,
  budgets and hooks are what make that safe.
- **Branches inside one session** (pi's session trees). A session here is one log;
  `fwa sessions fork` copies a whole session instead.

## Gaps in our interfaces

Found while writing this; listed, not built, except the two marked closed.

- **An output cap the proxy supplies.** Closed: `egressServe.missingOutputLimit`
  refuses a call with no output limit, or inserts the configured one, per role and
  route. Codex works through the proxy with it.
- **A Chat Completions route.** Many OpenAI-compatible clients, Qwen Code's default
  among them, speak `/v1/chat/completions`, which the proxy does not serve.
- **`count_tokens` and `/v1/models`.** Clients that probe them get 404.
- **Serving an imported project.** Closed: `fwa mcp serve --project <dir>` imports the
  project into the session it makes. A session made by `fwa import` is still refused
  (DESIGN 29.3 says why).
- **ACP `cwd` as the project.** `fwa acp` could import the editor's `cwd` into a new
  session, and export on request.
- **`fwa sandbox exec`.** A named sandbox is reachable by another harness only through
  `mcp serve --sandbox`.
- **Skill front matter.** Our parser refuses keys other harnesses use
  (`disable-model-invocation`, `argument-hint`, `allowedTools`). Ignoring unknown keys
  with a warning, and mapping tool names (`Read` to `read_file`), would let their
  skills load.
- **Session import.** Only our sessions out to pi, one way. No importer for pi,
  opencode, Qwen Code, Codex or Claude Code sessions.
- **MCP over HTTP.** `fwa mcp serve` speaks stdio only; a harness running in another
  container cannot reach it.
