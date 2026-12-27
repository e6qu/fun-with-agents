#!/usr/bin/env bash
set -euo pipefail
image=$(docker build -q -f scripts/sandbox.Dockerfile .)
FWA_SANDBOX_TOKEN=$(openssl rand -hex 32)
export FWA_SANDBOX_TOKEN
id=$(docker run -d --read-only --tmpfs /tmp:rw,nosuid,nodev,size=1g --cap-drop ALL \
  -p 127.0.0.1::8080 -e FWA_SANDBOX_TOKEN "$image")
cleanup() {
  result=$?
  if ((result)); then docker logs --tail 40 "$id" >&2 || true; fi
  docker rm -f "$id" >/dev/null
}
trap cleanup EXIT
address=$(docker port "$id" 8080/tcp)
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
# Docker can accept the TCP connection before Node starts listening and
# reset it immediately. Wait for a successful worker response.
for attempt in {1..30}; do
  if curl --noproxy '*' -fs --max-time 2 "http://$address/ready"; then break; fi
  if [[ "$attempt" == 30 ]]; then echo 'worker failed its readiness check' >&2; exit 1; fi
  sleep 1
done
FWA_SANDBOX_URL="ws://$address/realm" node scripts/with-temp.ts node scripts/smoke-sandbox.ts

# Native commands and the built-in shell share a workspace across two
# conversations. Use the local Linux image this job just built.
FWA_TEST_IMAGE="$image" pnpm run test:docker
