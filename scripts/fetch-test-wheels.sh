#!/usr/bin/env bash
# Downloads the wheels the Python tests install, into the cache directory the
# tests read, and checks each against its pinned hash. The tests themselves
# never download anything; they fail loudly if the cache is missing.
set -euo pipefail

version="314.0.8"
cache="${FWA_PYODIDE_WHEEL_CACHE:-/opt/toolchains/pyodide-cache/v${version}}"
mkdir -p "$cache"

fetch() { # file sha256
  local file="$1" expected="$2"
  if [ ! -f "$cache/$file" ]; then
    curl --fail --silent --show-error --location --output "$cache/$file" "https://cdn.jsdelivr.net/pyodide/v${version}/full/$file"
  fi
  echo "$expected  $cache/$file" | sha256sum --check --quiet
}

fetch "numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl" "a292c1f5d7d8a2208cd5e94fc467604c131cabcd2fc14fed6eefde121e7fabdf"
echo "wheels are in $cache"
