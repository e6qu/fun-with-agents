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
checkout and `/path/to/sessions` with a directory for session logs. Everything needs
Node 26 as `node`.

| Agent | Files | Where they go |
|---|---|---|
| Claude Code | `claude-code/.mcp.json` | `--mcp-config`; the proxy through `ANTHROPIC_BASE_URL` |
| pi | `pi/models.json`, `pi/mcp.json` | pi's agent directory (`~/.pi/agent`, or `--agent-dir`) |
| opencode (V1, `opencode-ai`) | `opencode/opencode.json` | The project directory |
| Qwen Code | `qwen-code/settings.json` | The project's `.qwen/settings.json` |
| Codex CLI | `codex/config.toml` | `$CODEX_HOME/config.toml`; its calls are refused for now, see below |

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
- A call must name a model the configuration prices (here `claude-opus-5-5` or `gpt-5.2`)
  and must set `max_tokens` (Anthropic) or `max_output_tokens` (OpenAI): when the
  vendor's usage cannot be read, the call is charged its upper bound. Codex sends
  neither, so the proxy refuses its calls.
- It answers only `POST /anthropic/v1/messages` and `POST /openai/v1/responses`. Other
  routes, such as `/v1/messages/count_tokens`, `/v1/models` and `/v1/chat/completions`,
  get a 404.
- It listens on a loopback address only, refuses any request that carries an `Origin`
  header (a web page), and needs the token in `x-api-key` or `Authorization: Bearer`.
- It counts tokens only. A vendor-side tool billed per use, such as web search, is not
  in the spend.

## A project in and out

The served tools work in the session's `/workspace`, not in the agent's working
directory. To work on a project on disk, make the session with `mcp serve`, import the
project, run the agent, and export:

```bash
F="node packages/hosts/host-node/src/cli/cli.ts"
C=examples/config.claude.json
$F mcp serve --config $C --role implementer --dir /path/to/sessions/app </dev/null
$F import ~/code/app --config $C --dir /path/to/sessions/app
# run the agent, whose MCP settings serve /path/to/sessions/app
$F export --to ~/code/app --config $C --dir /path/to/sessions/app
```

`fwa mcp serve` refuses a directory that `fwa import` made first, so the order matters.
`fwa mcp serve` needs no key: it never calls a model. `fwa log --config <file> --dir <dir>`
shows every call, its policy decision and its result. A directory keeps the role it was
first served with.

## What each agent needs

- **Claude Code**: `ENABLE_TOOL_SEARCH=false`, or 2.1.335 declares no MCP tools in a
  one-shot run; `--disallowedTools Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch`;
  every model variable it uses (`ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`) set
  to a model the configuration prices.
- **pi**: `"exposure": "direct"` in `mcp.json`, so the tools are declared as ordinary
  tools rather than behind pi's codemode tool; `--no-builtin-tools`.
- **opencode**: `"permission": {"*": "deny", "fwa_*": "allow"}`; `small_model` set to a
  priced model too.
- **Qwen Code**: `"alwaysLoadTools": true` on the server, or its tools sit behind
  `tool_search`; its own tools in `permissions.deny`; `--approval-mode yolo` for a
  one-shot run; the prompt before any array option.
- **Codex CLI**: `required = true` and `startup_timeout_sec` on the server (it waits
  about one second for an optional one, and `fwa mcp serve` takes about 2.5); its tools
  off in `[features]`. Its model calls are refused for want of `max_output_tokens`.

## What was verified, and how

`try.sh` runs every agent it finds against the scripted vendors in
`packages/hosts/host-node/test-node/fake-vendor.ts`, with no real key and no network.
The fake model asks for one call of the served `write_file`, then says back the tool's
answer and the key it was sent. For each agent the script imports a project into the
session first and exports it after, and checks that the file reached the project on
disk and that the key came back redacted.

It was run on 2026-12-03 on Linux and Node 26, and passed with:

- Claude Code 2.1.335 (`claude -p`);
- pi 1.7.0 (`@earendil-works/pi-coding-agent`), with `anthropic-messages` and with
  `openai-responses`;
- opencode 1.19.6 (`opencode-ai`, `opencode run`);
- Qwen Code 0.29.3 (`qwen` with a positional prompt);
- Codex CLI 0.173.0 (`codex exec`): it started `fwa mcp serve`, and the proxy refused its
  first call for want of `max_output_tokens`, which is what the script checks. By hand,
  with a local shim that added the field, Codex called the served `write_file` and the
  file was written.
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
- macOS and Windows.
