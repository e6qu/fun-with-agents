# Another agent's loop with this harness's sandbox and keys

The files here let five other agents use parts of this harness (DESIGN 29.3 and 29.4).
[docs/INTEROP.md](../../docs/INTEROP.md) explains each one in full, in both directions,
with what was verified and what was not.

- `fwa mcp serve` gives the agent one role's tools over MCP on stdio: files, shell,
  JavaScript and Python, in this harness's sandbox, each call checked against that
  role's policy, hooks and bounds and recorded in a session log.
- `fwa egress serve` is a local HTTP proxy in front of the Anthropic Messages API and the
  OpenAI Responses API. It holds the keys, applies the role's egress rules, hooks and
  budgets, scans what is sent and redacts what comes back. The agent is given a token
  in place of an API key.

**What `fwa egress serve` does not do.** It protects the keys and the budgets, and
nothing else. The agent's own tools still run on the host with its permissions. Each
file here turns them off, so that the served tools are the only ones.

Paths in the files are placeholders: replace `/path/to/fun-with-agents` with this
checkout, `/path/to/sessions` with a directory for session logs, and `/path/to/project`
with the project the agent works on. Everything needs Node 26 as `node`.

| Agent | Files | Where they go |
|---|---|---|
| Claude Code | `claude-code/.mcp.json` | `--mcp-config`; the proxy through `ANTHROPIC_BASE_URL` |
| pi | `pi/models.json`, `pi/mcp.json` | pi's agent directory (`~/.pi/agent`, or `--agent-dir`) |
| opencode (V1, `opencode-ai`) | `opencode/opencode.json` | The project directory |
| OpenCode 2 | [opencode-v2/opencode.json](opencode-v2/opencode.json) | The project directory |
| Qwen Code | `qwen-code/settings.json` | The project's `.qwen/settings.json` |
| Codex CLI | `codex/config.toml` | `$CODEX_HOME/config.toml` |

## The proxy

One proxy per configuration, since each shipped configuration holds one vendor's key:

```bash
export FWA_EDGE_TOKEN=$(openssl rand -hex 24)
ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts egress serve \
  --config examples/config.claude.json --role implementer --dir ./edge-anthropic \
  --listen 127.0.0.1:8411 --token-env FWA_EDGE_TOKEN --max-request-bytes 4000000 --max-concurrent 4
OPENAI_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts egress serve \
  --config examples/config.openai.json --role implementer --dir ./edge-openai \
  --listen 127.0.0.1:8412 --token-env FWA_EDGE_TOKEN --max-request-bytes 4000000 --max-concurrent 4
```

- The role's egress rules, key bindings and budgets apply, and so do the configuration's
  `BeforeEgress` and `AfterEgress` hooks. What was spent is in `<dir>/egress-ledger.jsonl`,
  and a restart continues from it, so a budget is not reset by restarting.
- A call must name a model the configuration prices (here `claude-opus-5-5` or `gpt-5.2`).
  It needs an output limit, `max_tokens` (Anthropic) or `max_output_tokens` (OpenAI):
  when the vendor's usage cannot be read, the call is charged its upper bound. A call
  that sets none is refused, or given one, as the configuration's
  `egressServe.missingOutputLimit` says for the role and the route. The shipped
  configurations give the agent roles 16000 tokens on their vendor's route; Codex sends
  no limit, so this is what lets its calls through. Each limit the proxy inserts is
  written in the ledger as `OutputLimitInserted`.
- It answers only `POST /anthropic/v1/messages` and `POST /openai/v1/responses`. Other
  routes, such as `/v1/messages/count_tokens`, `/v1/models` and `/v1/chat/completions`,
  get a 404.
- It listens on a loopback address only, refuses any request that carries an `Origin`
  header (a web page), and needs the token in `x-api-key` or `Authorization: Bearer`.
- It counts tokens only. A vendor-side tool billed per use, such as web search, is not
  in the spend.

## A project in and out

The served tools work in the session's `/workspace`, not in the agent's working
directory. Each file here passes `--project /path/to/project` to `fwa mcp serve`, which
imports that directory into the session before the first call. It imports it once: when
the agent starts the server again, the session's work is kept. After the agent, export:

```bash
node packages/hosts/host-node/src/cli/cli.ts export --to /path/to/project \
  --config examples/config.claude.json --dir /path/to/sessions/app
```

The export compares with what was imported, and names a file changed on disk since
rather than writing over it. `fwa mcp serve` refuses a session directory made by
`fwa import`, and one imported from another project. It needs no key: it never calls a
model. `fwa log --config <file> --dir <dir>`
shows every call, its policy decision and its result. A directory keeps the role it was
first served with.

## What each agent needs

- **Claude Code**: `ENABLE_TOOL_SEARCH=false`, or 2.1.335 declares no MCP tools in a
  one-shot run; `--tools ""`, so none of its own tools is available;
  every model variable it uses (`ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`) set
  to a model the configuration prices.
- **pi**: `"exposure": "direct"` in `mcp.json`, so the tools are declared as ordinary
  tools rather than behind pi's codemode tool; `--no-builtin-tools`.
- **OpenCode 2** uses `mcp.servers.fwa` with `codemode: false`, ordered permissions
  and a custom Anthropic-compatible provider. See [the V2 walkthrough](../../docs/INTEROP.md#opencode-2).
- **opencode V1** uses `"permission": {"*": "deny", "fwa_*": "allow"}` and `small_model` set to a
  priced model too.
- **Qwen Code**: `"alwaysLoadTools": true` on the server, or its tools sit behind
  `tool_search`; its own tools in `permissions.deny`; `--approval-mode yolo` for a
  one-shot run; the prompt before any array option.
- **Codex CLI**: `required = true` and `startup_timeout_sec` on the server (it waits
  about one second for an optional one, and `fwa mcp serve` takes about 2.5); its tools
  off in `[features]`; the OpenAI route of the proxy, with the inserted output limit.

## What was verified, and how

`try.sh` runs every agent it finds against the scripted vendors in
`packages/hosts/host-node/test-node/fake-vendor.ts`, with no real key and no network.
The fake model asks for one call of the served `write_file`, then says back the tool's
answer and the key it was sent. For each agent the served session imports a project
through `--project`, and the script exports it after, and checks that the file reached
the project on disk and that the key came back redacted.

The OpenCode 2 example passed with OpenCode 2.5.1 and Node 26 on macOS, including
the file export and credential redaction checks. `try.sh` selects the V1 or V2
example from the executable's version. Set `OPENCODE=opencode2` if needed.

It was run on 2026-12-03 on Linux and Node 26, and passed with:

- Claude Code 2.1.335 (`claude -p`);
- pi 1.7.0 (`@earendil-works/pi-coding-agent`), with `anthropic-messages` and with
  `openai-responses`;
- opencode 1.19.6 (`opencode-ai`, `opencode run`);
- Qwen Code 0.29.3 (`qwen` with a positional prompt);
- Codex CLI 0.173.0 (`codex exec`), on the OpenAI route with no shim: the proxy inserted
  `max_output_tokens`, which the script checks in its ledger.
- No key and no token was in the proxies' ledgers or the session directories.

The proxy's behaviour (both vendors, streamed and not, the token, the loopback rule,
budgets across a restart, hooks, the secret scan) is covered by
`packages/egress/egress/test/edge.test.ts` and
`packages/hosts/host-node/test-node/cli-egress.test.ts`; `fwa mcp serve` by
`packages/hosts/host-node/test-node/cli-mcp.test.ts`, which includes a containment test.

Not verified:

- Any real vendor. The fake vendors follow the documented shapes of the two APIs; they
  are not recordings of real traffic.
- Any agent's interactive mode.
- opencode and Qwen Code on the OpenAI route.
- How a real vendor answers a call whose output limit the proxy inserted.
- macOS and Windows.
