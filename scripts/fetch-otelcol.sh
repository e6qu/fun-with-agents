#!/usr/bin/env bash
# Downloads the OpenTelemetry Collector that `pnpm run test:otel` runs (the
# contrib distribution, Linux x86-64), checks the archive and the binary
# against their pinned hashes in otelcol.json, and puts the binary in the
# directory the test reads. The test never downloads anything; it fails
# loudly if the binary is missing or does not match its pin.
set -euo pipefail

pin="$(dirname "$0")/otelcol.json"
field() { node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'))[process.argv[2]]" "$pin" "$1"; }
version="$(field version)"
url="$(field url)"
archive_sha256="$(field archiveSha256)"
binary="$(field binary)"
binary_sha256="$(field binarySha256)"

if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "the pinned Collector is the Linux x86-64 build; this machine is $(uname -sm)" >&2
  exit 1
fi

cache="${FWA_OTELCOL_CACHE:-/opt/toolchains/otelcol/v${version}}"
mkdir -p "$cache"
if [ -f "$cache/$binary" ] && echo "$binary_sha256  $cache/$binary" | sha256sum --check --quiet --status; then
  echo "the Collector is $cache/$binary"
  exit 0
fi

# Downloaded and unpacked beside the cache, and moved in only once both hashes
# match, so an interrupted or wrong download never stays under the binary's name.
work="$(mktemp -d "$cache/.fetch-XXXXXX")"
trap 'rm -rf "$work"' EXIT
curl --fail --silent --show-error --location --output "$work/archive.tar.gz" "$url"
if ! echo "$archive_sha256  $work/archive.tar.gz" | sha256sum --check --quiet; then
  echo "$url does not match its pinned hash" >&2
  exit 1
fi
tar --extract --gzip --no-same-owner --file "$work/archive.tar.gz" --directory "$work" "$binary"
if ! echo "$binary_sha256  $work/$binary" | sha256sum --check --quiet; then
  echo "$binary in $url does not match its pinned hash" >&2
  exit 1
fi
mv "$work/$binary" "$cache/$binary"
echo "the Collector is $cache/$binary"
