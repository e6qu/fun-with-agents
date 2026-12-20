#!/usr/bin/env bash
set -euo pipefail
image=$(docker build -q -f scripts/sandbox.Dockerfile .)
FWA_SANDBOX_TOKEN=$(openssl rand -hex 32)
export FWA_SANDBOX_TOKEN
id=$(docker run --rm -d --read-only --tmpfs /tmp:rw,nosuid,nodev,size=1g --cap-drop ALL \
  -p 127.0.0.1::8080 -e FWA_SANDBOX_TOKEN "$image")
trap 'docker stop "$id" >/dev/null' EXIT
address=$(docker port "$id" 8080/tcp)
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
curl -fsS --retry 8 --retry-connrefused --retry-max-time 30 "http://$address/health"
FWA_SANDBOX_URL="ws://$address/realm" node scripts/with-temp.ts node scripts/smoke-sandbox.ts
