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

# Use the same digest implementation on macOS and Linux. Older macOS releases
# lack sha256sum, and newer ones do not accept GNU's long check flags.
matches_pin() {
  node -e '
    const hash = require("node:crypto").createHash("sha256");
    process.stdin.on("data", chunk => hash.update(chunk));
    process.stdin.on("end", () => { if (hash.digest("hex") !== process.argv[1]) process.exitCode = 1; });
  ' "$2" < "$1"
}

fetch() { # file sha256
  local file="$1" expected="$2"
  if [ -f "$cache/$file" ] && matches_pin "$cache/$file" "$expected"; then
    return
  fi
  # Downloaded beside the cache and moved in only once it matches its hash, so an
  # interrupted or wrong download never stays in the cache under the wheel's name.
  rm -f "$cache/$file.part"
  curl --fail --silent --show-error --location --output "$cache/$file.part" "https://cdn.jsdelivr.net/pyodide/v${version}/full/$file"
  if ! matches_pin "$cache/$file.part" "$expected"; then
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
# pytest and what it needs, from the lock file: its METADATA asks for packaging, which the lock file's list of its dependencies leaves out.
fetch "atomicwrites-1.4.1-py2.py3-none-any.whl" "18fdd95649db5939bbf2b214302282b6a00aba8b76265db459e95dbb32e22561"
fetch "attrs-26.1.0-py3-none-any.whl" "0506ebb8e46c83017941a7239eecb2f74420d332cf1f341bddc43a217ab0bb66"
fetch "exceptiongroup-1.3.1-py3-none-any.whl" "15c063c35d433d28df83fa51f897619583ad3d6b43a5c58e44737afb3fe46dfc"
fetch "iniconfig-2.3.0-py3-none-any.whl" "7a5425ae2eda9988c8a841e386dd74f4ce6333bbba40e926cb7ad5153396c077"
fetch "more_itertools-11.0.1-py3-none-any.whl" "f969b7b2dac6c78a527430279d5a56fc7ef61c2ccd2b4f0e817c3d79e3894ba0"
fetch "packaging-26.1-py3-none-any.whl" "565acbbea54da30348b6d68b6a54373e6f777987db9f1db6966b4b3a5060d303"
fetch "pluggy-1.6.0-py3-none-any.whl" "d9d6b776793b43137ea724291c466154764491db5fe6a4d8197a84b0cf592c7d"
fetch "py-1.11.0-py2.py3-none-any.whl" "6b0bb803b77d41978a0fb477125ae0a171c202f37c1cc025d40b4d10b2da488b"
fetch "pygments-2.20.0-py3-none-any.whl" "6e0fd0e83d3e725a668aa73110112ffe67e59feb4516eeff3a0b8c12a236462f"
fetch "pyparsing-3.3.2-py3-none-any.whl" "f0dd8225b5f8e945980b400bd465b4b90cb0498a2eede0d9dbea98372f6110c5"
fetch "pytest-9.0.2-py3-none-any.whl" "88b9f5fbf0e425844c0909772952a8c43d5aacbd33e5b9ef821bc6a4c7e53b82"
fetch "setuptools-82.0.1-py3-none-any.whl" "f411555185daefde67e99bec050782a5390ea62270ac6cddc2dab7bea70e53b1"
fetch "six-1.17.0-py2.py3-none-any.whl" "228c50f73aa7addf2c2ccf2979c256802a59ab69cad8152b31b9443cc8140f42"
echo "wheels are in $cache"
