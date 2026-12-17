#!/bin/bash
# Runs the worked examples of this directory against the scripted vendors of
# packages/hosts/host-node/test-node/fake-vendor.ts, so that no real key and no
# network are needed: each agent calls the model through `fwa egress serve` and
# writes a file through `fwa mcp serve`, into a project that `mcp serve --project`
# brought in and `fwa export --to` takes the change back to. The fake model asks
# for one call of the served write_file (by whatever name the agent gives it),
# then says back what the tool said and the key it was sent, which the proxy
# must have redacted.
#
# Needs Node 26 as `node`. Each agent is looked for on PATH, or given as
# CLAUDE=..., PI=..., OPENCODE=..., QWEN=..., CODEX=...; a missing one is
# skipped and said so. Uses ports 8411 and 8412.
# Everything it makes is in one temporary directory, removed at the end.

set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
pids=()
# Invoked indirectly by the EXIT trap.
# shellcheck disable=SC2329
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

ANTHROPIC_FAKE_KEY=sk-ant-fake-key-for-try-sh-000000
OPENAI_FAKE_KEY=sk-openai-fake-key-for-try-sh-000000
TOKEN=$(node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))")
WRITE='{"name":"fwa:write_file","input":{"path":"hello.txt","content":"hello"}}'
failed=0

# One proxy per configuration: each holds one vendor's key.
edge() { # config port vendor-key-variable key
  env -i PATH="$PATH" HOME="$work" "$3=$4" FWA_FAKE_ANTHROPIC_KEY="$ANTHROPIC_FAKE_KEY" FWA_FAKE_OPENAI_KEY="$OPENAI_FAKE_KEY" \
    FWA_FAKE_ANTHROPIC_TOOL="$WRITE" FWA_FAKE_OPENAI_TOOL="$WRITE" FWA_EDGE_TOKEN="$TOKEN" \
    node --import "$root/packages/hosts/host-node/test-node/fake-vendor.ts" "$root/packages/hosts/host-node/src/cli/cli.ts" \
    egress serve --config "$root/examples/$1" --role implementer --dir "$work/edge-$2" --listen "127.0.0.1:$2" \
    --token-env FWA_EDGE_TOKEN --max-request-bytes 4000000 --max-concurrent 4 2>"$work/edge-$2.log" &
  pids+=($!)
  for _ in $(seq 1 100); do grep -q 'fwa egress serve:' "$work/edge-$2.log" 2>/dev/null && return 0; sleep 0.2; done
  cat "$work/edge-$2.log"; exit 1
}
edge config.claude.json 8411 ANTHROPIC_API_KEY "$ANTHROPIC_FAKE_KEY"
edge config.openai.json 8412 OPENAI_API_KEY "$OPENAI_FAKE_KEY"

# The examples, with this checkout's paths, session directories under $work, and the project of the session named.
fill() { # file session-name
  sed -e "s#/path/to/fun-with-agents#$root#g" -e "s#/path/to/sessions#$work/sessions#g" -e "s#/path/to/project#$work/app-$2#g" "$1"
}
mkdir -p "$work/sessions"
project() { mkdir -p "$work/project-$1" && echo "$work/project-$1"; }

fwa() { node "$root/packages/hosts/host-node/src/cli/cli.ts" "$@"; }
# A project on disk for each session: the agent's `mcp serve --project` imports it
# into the session when it starts, and `export --to` writes the change back after.
prepare() { # session-name
  mkdir -p "$work/app-$1"
  printf '# app\n' >"$work/app-$1/README.md"
}
check() { # name output [session-name config]
  local back=yes
  if [ $# -gt 2 ]; then
    fwa export --to "$work/app-$3" --config "$root/examples/$4" --dir "$work/sessions/$3" >/dev/null 2>&1 || true
    [ "$(cat "$work/app-$3/hello.txt" 2>/dev/null)" = hello ] || back=no
  fi
  if grep -q 'added /workspace/hello.txt' <<<"$2" && grep -q 'REDACTED:model-key' <<<"$2" && [ $back = yes ]; then echo "ok: $1"; else echo "FAILED: $1 (file exported back: $back)"; echo "$2"; failed=1; fi
}
found() { # variable default
  local bin=${!1:-$2}
  if command -v "$bin" >/dev/null; then echo "$bin"; else echo "skipped: $2 (no $bin on PATH)" >&2; fi
}

claude=$(found CLAUDE claude)
if [ -n "$claude" ]; then
  dir=$(project claude-code)
  fill "$here/claude-code/.mcp.json" claude-code-implementer >"$dir/mcp.json"
  prepare claude-code-implementer
  said=$(cd "$dir" && env -i PATH="$PATH" HOME="$work/claude-home" NO_PROXY=127.0.0.1 \
    ANTHROPIC_BASE_URL=http://127.0.0.1:8411/anthropic ANTHROPIC_API_KEY="$TOKEN" \
    ANTHROPIC_MODEL=claude-opus-5-5 ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-opus-5-5 ANTHROPIC_SMALL_FAST_MODEL=claude-opus-5-5 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 ENABLE_TOOL_SEARCH=false \
    "$claude" -p --mcp-config "$dir/mcp.json" --strict-mcp-config --tools "" --allowedTools mcp__fwa__write_file \
    -- "write hello.txt" 2>&1) || true
  check "Claude Code $("$claude" --version 2>/dev/null | head -1): model through egress serve, write_file through mcp serve" "$said" claude-code-implementer config.claude.json
fi

pi=$(found PI pi)
if [ -n "$pi" ]; then
  run_pi() { # agent-dir args...
    local agent=$1; shift
    (cd "$(project pi)" && env -i PATH="$PATH" HOME="$work/pi-home" PI_OFFLINE=1 NO_PROXY=127.0.0.1 FWA_EDGE_TOKEN="$TOKEN" \
      "$pi" --agent-dir "$agent" --no-session --no-builtin-tools "$@" 2>&1) || true
  }
  for api in anthropic openai; do
    mkdir -p "$work/pi-$api"
    fill "$here/pi/mcp.json" "pi-$api" | sed "s#pi-implementer#pi-$api#" >"$work/pi-$api/mcp.json"
    cp "$here/pi/models.json" "$work/pi-$api/models.json"
    prepare "pi-$api"
  done
  version=$("$pi" --version 2>/dev/null | head -1)
  check "pi $version (anthropic-messages): model through egress serve, write_file through mcp serve" \
    "$(run_pi "$work/pi-anthropic" --provider fwa-anthropic --model claude-opus-5-5 -p "write hello.txt")" pi-anthropic config.claude.json
  check "pi $version (openai-responses): model through egress serve, write_file through mcp serve" \
    "$(run_pi "$work/pi-openai" --provider fwa-openai --model gpt-5.2 -p "write hello.txt")" pi-openai config.claude.json
fi

opencode=$(found OPENCODE opencode)
if [ -n "$opencode" ]; then
  dir=$(project opencode)
  version=$(cd "$dir" && env -i PATH="$PATH" HOME="$work/opencode-home" "$opencode" --version 2>/dev/null | head -1)
  case "$version" in
    "opencode v2."*|v2.*|2.*)
      template="opencode-v2"
      run_args=(run --standalone --auto --model fwa-edge/claude-opus-5-5) ;;
    *)
      template=opencode
      run_args=(run) ;;
  esac
  fill "$here/$template/opencode.json" opencode-implementer >"$dir/opencode.json"
  prepare opencode-implementer
  said=$(cd "$dir" && env -i PATH="$PATH" HOME="$work/opencode-home" NO_PROXY=127.0.0.1 FWA_EDGE_TOKEN="$TOKEN" \
    "$opencode" "${run_args[@]}" "write hello.txt" </dev/null 2>&1) || true
  check "opencode ${version#opencode }: model through egress serve, write_file through mcp serve" "$said" opencode-implementer config.claude.json
fi

qwen=$(found QWEN qwen)
if [ -n "$qwen" ]; then
  dir=$(project qwen-code)
  mkdir -p "$dir/.qwen"
  fill "$here/qwen-code/settings.json" qwen-code-implementer >"$dir/.qwen/settings.json"
  prepare qwen-code-implementer
  said=$(cd "$dir" && env -i PATH="$PATH" HOME="$work/qwen-home" NO_PROXY=127.0.0.1 FWA_EDGE_TOKEN="$TOKEN" QWEN_CODE_SUPPRESS_YOLO_WARNING=1 \
    "$qwen" "write hello.txt" --approval-mode yolo </dev/null 2>&1) || true
  check "Qwen Code $("$qwen" --version 2>/dev/null | head -1): model through egress serve, write_file through mcp serve" "$said" qwen-code-implementer config.claude.json
fi

# Codex sends no max_output_tokens: the proxy inserts the configuration's, and says so in its ledger.
codex=$(found CODEX codex)
if [ -n "$codex" ]; then
  dir=$(project codex)
  mkdir -p "$work/codex-home"
  fill "$here/codex/config.toml" codex-implementer >"$work/codex-home/config.toml"
  prepare codex-implementer
  said=$(cd "$dir" && env -i PATH="$PATH" HOME="$work/codex-home-dir" CODEX_HOME="$work/codex-home" NO_PROXY=127.0.0.1 FWA_EDGE_TOKEN="$TOKEN" \
    "$codex" exec --strict-config --skip-git-repo-check --ephemeral -c model_providers.fwa.request_max_retries=0 \
    -c model_providers.fwa.stream_max_retries=0 "write hello.txt" </dev/null 2>&1) || true
  if ! grep -q '"kind":"OutputLimitInserted".*"field":"max_output_tokens"' "$work/edge-8412/egress-ledger.jsonl" 2>/dev/null; then
    echo "FAILED: Codex: the proxy's ledger records no output limit it inserted"; failed=1
  fi
  check "Codex $("$codex" --version 2>/dev/null | head -1): model through egress serve, write_file through mcp serve" "$said" codex-implementer config.openai.json
fi

# Neither the vendors' keys nor the token is in anything the proxies or the sessions wrote.
for secret in "$ANTHROPIC_FAKE_KEY" "$OPENAI_FAKE_KEY" "$TOKEN"; do
  if grep -rqF -- "$secret" "$work/edge-8411" "$work/edge-8412" "$work/sessions" 2>/dev/null; then echo "FAILED: a secret is in what was written"; failed=1; fi
done
echo "calls charged: $(grep -hc '"kind":"Spent"' "$work/edge-8411/egress-ledger.jsonl" "$work/edge-8412/egress-ledger.jsonl" 2>/dev/null | tr '\n' ' ')"
echo "output limits inserted: $(grep -hc '"kind":"OutputLimitInserted"' "$work/edge-8411/egress-ledger.jsonl" "$work/edge-8412/egress-ledger.jsonl" 2>/dev/null | tr '\n' ' ')"
exit $failed
