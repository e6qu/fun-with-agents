#!/usr/bin/env bash
# Builds the test plugins with wasi-sdk's clang. No libc and no WASI: the
# plugin interface is the only thing they link against.
set -euo pipefail
SDK="${WASI_SDK_PATH:-/opt/toolchains/wasi-sdk-25.0-x86_64-linux}"
cd "$(dirname "$0")"
CFLAGS=(--target=wasm32-unknown-unknown -O2 -nostdlib -ffreestanding -Wall -Wextra -Wl,--no-entry -Wl,--strip-all)
"$SDK/bin/clang" "${CFLAGS[@]}" -Xlinker --import-memory=fwa,memory -o plugin.wasm plugin.c
# The same code linked wrongly, for the refusals: a memory of its own, and a memory that starts at 64 MiB.
"$SDK/bin/clang" "${CFLAGS[@]}" -o plugin-own-memory.wasm plugin.c
"$SDK/bin/clang" "${CFLAGS[@]}" -Xlinker --import-memory=fwa,memory -Wl,--initial-memory=67108864 -o plugin-large.wasm plugin.c
