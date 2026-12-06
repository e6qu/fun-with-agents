#!/usr/bin/env bash
#
# Writes what GNU diff prints for each run of runs.txt to expected/, so that
# the diff of the WASI tools can be held to it (host-node/test/wasi-diff.test.ts).
#
# A line of runs.txt is a pair of pairs/, a name, and the arguments, which
# name paths inside the pair. Each expected file is the standard output of
# `diff <arguments>` run in the pair, without the timestamps GNU diff writes
# after the paths of `---` and `+++`, then a last line with the exit status.
# Error messages are not kept: they are the test's to check.
#
# Needs GNU diffutils. Written with 3.10.

set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
diff --version | head -n 1 | grep -q 'GNU diffutils' || { echo "expect.sh: needs GNU diff" >&2; exit 1; }
rm -rf "$here/expected"
mkdir "$here/expected"
while read -r pair run args; do
  [ -n "$pair" ] || continue
  out="$here/expected/$pair.$run.txt"
  status=0
  # shellcheck disable=SC2086 # the arguments are words without spaces
  (cd "$here/pairs/$pair" && LC_ALL=C diff $args) > "$out.raw" 2> /dev/null || status=$?
  sed -E $'s/^((---|\\+\\+\\+) [^\t]*)\t.*$/\\1/' "$out.raw" > "$out"
  rm "$out.raw"
  echo "[exit $status]" >> "$out"
done < "$here/runs.txt"
