#!/bin/bash
# Runs the worked examples of this directory against the scripted vendors of
# packages/hosts/host-node/test-node/fake-vendor.ts, so that no real key and no
# network are needed: Claude Code and pi each call the model through
# `fwa egress serve` and write a file through `fwa mcp serve`. The fake model
# asks for one write_file call, then says back what the tool said and the key
# it was sent, which the proxy must have redacted.
#
# Needs Node 26 as `node`, and `claude` and `pi` on PATH (or CLAUDE=... PI=...);
# a missing one is skipped and said so. Uses ports 8411 and 8412.
# Everything it makes is in one temporary directory, removed at the end.

set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

ANTHROPIC_FAKE_KEY=sk-ant-fake-key-for-try-sh-000000
OPENAI_FAKE_KEY=sk-openai-fake-key-for-try-sh-000000
TOKEN=$(node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))")
failed=0

# One proxy per configuration: each holds one vendor's key.
edge() { # config port vendor-key-variable key tool
  env -i PATH="$PATH" HOME="$work" "$3=$4" FWA_FAKE_ANTHROPIC_KEY="$ANTHROPIC_FAKE_KEY" FWA_FAKE_OPENAI_KEY="$OPENAI_FAKE_KEY" \
    FWA_FAKE_ANTHROPIC_TOOL="$5" FWA_EDGE_TOKEN="$TOKEN" \
    node --import "$root/packages/hosts/host-node/test-node/fake-vendor.ts" "$root/packages/hosts/host-node/src/cli/cli.ts" \
    egress serve --config "$root/examples/$1" --role implementer --dir "$work/edge-$2" --listen "127.0.0.1:$2" \
    --token-env FWA_EDGE_TOKEN --max-request-bytes 4000000 --max-concurrent 4 2>"$work/edge-$2.log" &
  pids+=($!)
  for _ in $(seq 1 100); do grep -q 'fwa egress serve:' "$work/edge-$2.log" 2>/dev/null && return 0; sleep 0.2; done
  cat "$work/edge-$2.log"; exit 1
}
edge config.claude.json 8411 ANTHROPIC_API_KEY "$ANTHROPIC_FAKE_KEY" '{"name":"mcp__fwa__write_file","input":{"path":"hello.txt","content":"hello"}}'
edge config.openai.json 8412 OPENAI_API_KEY "$OPENAI_FAKE_KEY" ''

# The examples, with this checkout's paths and session directories under $work.
fill() { sed -e "s#/path/to/fun-with-agents#$root#g" -e "s#/path/to/sessions#$work/sessions#g" "$1"; }
mkdir -p "$work/claude-code" "$work/pi-agent" "$work/sessions" "$work/project"
fill "$here/claude-code/.mcp.json" >"$work/claude-code/mcp.json"
fill "$here/pi/mcp.json" >"$work/pi-agent/mcp.json"
cp "$here/pi/models.json" "$work/pi-agent/models.json"

check() { # name output
  if grep -q 'added /workspace/hello.txt' <<<"$2" && grep -q 'REDACTED:model-key' <<<"$2"; then echo "ok: $1"; else echo "FAILED: $1"; echo "$2"; failed=1; fi
}

claude=${CLAUDE:-claude}
if command -v "$claude" >/dev/null; then
  said=$(cd "$work/project" && env -i PATH="$PATH" HOME="$work/claude-home" NO_PROXY=127.0.0.1 \
    ANTHROPIC_BASE_URL=http://127.0.0.1:8411/anthropic ANTHROPIC_API_KEY="$TOKEN" \
    ANTHROPIC_MODEL=claude-opus-5-5 ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-opus-5-5 ANTHROPIC_SMALL_FAST_MODEL=claude-opus-5-5 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 \
    "$claude" -p --mcp-config "$work/claude-code/mcp.json" --strict-mcp-config --allowedTools mcp__fwa__write_file -- "write hello.txt" 2>&1) || true
  check "Claude Code $("$claude" --version 2>/dev/null | head -1): model through egress serve, write_file through mcp serve" "$said"
else
  echo "skipped: Claude Code (no $claude on PATH)"
fi

pi=${PI:-pi}
if command -v "$pi" >/dev/null; then
  run_pi() { (cd "$work/project" && env -i PATH="$PATH" HOME="$work/pi-home" PI_OFFLINE=1 NO_PROXY=127.0.0.1 FWA_EDGE_TOKEN="$TOKEN" \
    "$pi" --agent-dir "$work/pi-agent" --no-session "$@" 2>&1) || true; }
  check "pi $("$pi" --version 2>/dev/null | head -1) (anthropic-messages): model through egress serve, write_file through mcp serve" \
    "$(run_pi --provider fwa-anthropic --model claude-opus-5-5 -p "write hello.txt")"
  said=$(run_pi --no-mcp --provider fwa-openai --model gpt-5.2 -p "hello")
  if grep -q 'you sent Bearer \[REDACTED:model-key\]' <<<"$said"; then echo "ok: pi (openai-responses): model through egress serve"; else echo "FAILED: pi (openai-responses)"; echo "$said"; failed=1; fi
else
  echo "skipped: pi (no $pi on PATH)"
fi

# Neither the vendors' keys nor the token is in anything the proxies or the sessions wrote.
for secret in "$ANTHROPIC_FAKE_KEY" "$OPENAI_FAKE_KEY" "$TOKEN"; do
  if grep -rqF -- "$secret" "$work/edge-8411" "$work/edge-8412" "$work/sessions" 2>/dev/null; then echo "FAILED: a secret is in what was written"; failed=1; fi
done
echo "calls charged: $(grep -hc '"kind":"Spent"' "$work/edge-8411/egress-ledger.jsonl" "$work/edge-8412/egress-ledger.jsonl" 2>/dev/null | tr '\n' ' ')"
exit $failed
