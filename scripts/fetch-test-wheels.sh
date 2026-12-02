#!/usr/bin/env bash
# Downloads the wheels the Python tests install, into the cache directory the
# tests read, and checks each against its pinned hash. The tests themselves
# never download anything; they fail loudly if the cache is missing.
set -euo pipefail

# The Pyodide release is pinned once, by the package that carries it (packages/sandbox/python checks that its pins match).
# Read as a file, not with require(): require() takes a relative path that does not start with ./ for a package name.
version="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).dependencies.pyodide" "$(dirname "$0")/../packages/sandbox/python/package.json")"
cache="${FWA_PYODIDE_WHEEL_CACHE:-/opt/toolchains/pyodide-cache/v${version}}"
mkdir -p "$cache"

fetch() { # file sha256
  local file="$1" expected="$2"
  if [ -f "$cache/$file" ] && echo "$expected  $cache/$file" | sha256sum --check --quiet --status; then
    return
  fi
  # Downloaded beside the cache and moved in only once it matches its hash, so an
  # interrupted or wrong download never stays in the cache under the wheel's name.
  rm -f "$cache/$file.part"
  curl --fail --silent --show-error --location --output "$cache/$file.part" "https://cdn.jsdelivr.net/pyodide/v${version}/full/$file"
  if ! echo "$expected  $cache/$file.part" | sha256sum --check --quiet; then
    rm -f "$cache/$file.part"
    echo "$file does not match its pinned hash" >&2
    exit 1
  fi
  mv "$cache/$file.part" "$cache/$file"
}

fetch "numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl" "a292c1f5d7d8a2208cd5e94fc467604c131cabcd2fc14fed6eefde121e7fabdf"
# scipy carries its own OpenBLAS (scipy.libs/libopenblas.so), loaded by its compiled modules.
fetch "scipy-1.18.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl" "17ee329a957863516d1bb6a6aaa0c60576fac027e9cd3d43de27f58b5b599b50"
# A wheel the lock file marks as a shared library (install_dir "dynlib").
fetch "libopenblas-0.3.31.zip" "5749b13537da6f03343c34269eb3e922349910883bf90895df0533ab95de9d96"
echo "wheels are in $cache"
