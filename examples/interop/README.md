# Another agent's loop with this harness's sandbox and keys

Two commands let an agent with a loop of its own, such as pi or Claude Code, use parts
of this harness (DESIGN 29.3 and 29.4):

- `fwa mcp serve` gives it one role's tools over MCP on stdio: files, shell, JavaScript
  and Python, in this harness's sandbox, each call checked against that role's policy,
  hooks and bounds and recorded in a session log.
- `fwa egress serve` is a local HTTP proxy in front of the Anthropic Messages API and the
  OpenAI Responses API. It holds the keys, applies the role's egress rules, hooks and
  budgets, scans what is sent and redacts what comes back. The other agent is given a
  token in place of an API key.

**What `fwa egress serve` does not do.** It protects the keys and the budgets, and
nothing else. The other agent's own tools still run on the host with that agent's
permissions: pi's `bash` and Claude Code's `Bash` can reach the network, read your files
and run anything. Only the tools served by `fwa mcp serve` are contained. To contain an
agent, turn its own tools off and give it the served ones (see below).

Both commands need Node 26 as `node` (it runs the TypeScript sources directly). The
paths in the files here are placeholders: replace `/path/to/fun-with-agents` with this
checkout and `/path/to/sessions` with a directory for session logs.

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
  vendor's usage cannot be read, the call is charged its upper bound.
- It answers only `POST /anthropic/v1/messages` and `POST /openai/v1/responses`. Other
  routes, such as `/v1/messages/count_tokens` and `/v1/models`, get a 404.
- It listens on a loopback address only, refuses any request that carries an `Origin`
  header (a web page), and needs the token in `x-api-key` or `Authorization: Bearer`.
- It counts tokens only. A vendor-side tool billed per use, such as web search, is not
  in the spend.

## pi

`pi/models.json` adds two providers whose `baseUrl` is the proxy and whose `apiKey` is the
token, read from `FWA_EDGE_TOKEN`. `pi/mcp.json` starts `fwa mcp serve` for the
`implementer` role, with `"exposure": "direct"` so that the tools are declared to the
model as ordinary tools (pi's default puts MCP tools behind its codemode tool). Put both
in pi's agent directory (`~/.pi/agent`, or `--agent-dir`), then:

```bash
FWA_EDGE_TOKEN=... pi --provider fwa-anthropic --model claude-opus-5-5 --no-builtin-tools
```

`--no-builtin-tools` turns off pi's own `read`, `bash`, `edit` and `write`, so that the
only tools are the served ones (`mcp__fwa__read_file`, `mcp__fwa__shell`, and so on).
Without it pi keeps its own tools, which are not contained.

## Claude Code

`claude-code/.mcp.json` starts `fwa mcp serve` the same way. The proxy is set in the
environment:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:8411/anthropic ANTHROPIC_API_KEY=$FWA_EDGE_TOKEN \
ANTHROPIC_MODEL=claude-opus-5-5 ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-opus-5-5 \
claude --mcp-config claude-code/.mcp.json --strict-mcp-config
```

Claude Code also uses a smaller model for some work; the proxy refuses a model the
configuration does not price, so both model variables name one it does. To leave only
the served tools, deny Claude Code's own with `--disallowedTools` (for example
`Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch`) or its permission settings.

`fwa mcp serve` needs no key: it never calls a model. Each MCP call becomes one turn of
the served role's agent in the session in `--dir`, so
`node packages/hosts/host-node/src/cli/cli.ts log --config <file> --dir <dir>` shows every
call, its policy decision and its result. A directory keeps the role it
was first served with.

## What was verified, and how

`try.sh` runs both examples against the scripted vendors in
`packages/hosts/host-node/test-node/fake-vendor.ts`, with no real key and no network.
The fake model asks for one `write_file` call, then says back the tool's answer and the
key it was sent. It was run on 2026-12-02 with Claude Code 2.1.334 and pi 1.7.0
(`@earendil-works/pi-coding-agent`) on Linux and Node 26, and passed:

- Claude Code (`claude -p`): its model calls went through `fwa egress serve`, it
  connected to `fwa mcp serve` and listed the role's 23 tools, called
  `mcp__fwa__write_file`, and the file was written in the sandbox and the call recorded
  in the session log. The key the fake vendor said back reached Claude Code redacted.
- pi (`pi -p`, `anthropic-messages`): the same. pi connected both with its default
  protocol setting (the `initialize` handshake) and, in a run by hand, with
  `"protocol": "2026-07-28"` (the stateless revision).
- pi (`pi -p`, `openai-responses`): a text answer through the proxy, charged in the
  ledger from the usage in the stream. No tool call was tried on this path.
- No key and no token was in the proxies' ledgers or the session directories.
- By hand, the same day: pi with `--no-builtin-tools` still called `mcp__fwa__write_file`,
  and a call of its own `bash` was answered "Tool bash not found".

The proxy's behaviour (both vendors, streamed and not, the token, the loopback rule,
budgets across a restart, hooks, the secret scan) is covered by
`packages/egress/egress/test/edge.test.ts` and
`packages/hosts/host-node/test-node/cli-egress.test.ts`; `fwa mcp serve` by
`packages/hosts/host-node/test-node/cli-mcp.test.ts`, which includes a containment test.

Not verified:

- Any real vendor. The fake vendors follow the documented shapes of the two APIs; they
  are not recordings of real traffic.
- Claude Code in its interactive mode, whether it asks to approve a custom API key
  there, and what it does when the proxy answers 404 to a route it uses (such as
  `count_tokens`).
- Which MCP revision Claude Code chose.
- pi with MCP tools behind codemode (its default exposure), and pi's interactive mode.
- Claude Code with `--disallowedTools` as described above.
- macOS and Windows.
