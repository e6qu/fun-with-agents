#!/usr/bin/env bash
# Builds the test programs for the WASI host with wasi-sdk's clang. The built
# files are committed with their sources, so the tests need no toolchain.
set -euo pipefail
SDK="${WASI_SDK_PATH:-/opt/toolchains/wasi-sdk-25.0-x86_64-linux}"
cd "$(dirname "$0")"
CC=("$SDK/bin/clang" --sysroot="$SDK/share/wasi-sysroot")
"${CC[@]}" --target=wasm32-wasip1 -O2 -Wall -Wextra -Wl,--strip-all -o probe.wasm probe.c ../../../build/wasi/cwd.c
# The same program with a memory that starts at 64 MiB, to be refused under a lower ceiling.
"${CC[@]}" --target=wasm32-wasip1 -O2 -Wall -Wextra -Wl,--strip-all -Wl,--initial-memory=67108864 -o probe-large.wasm probe.c ../../../build/wasi/cwd.c
BARE=(--target=wasm32-unknown-unknown -O2 -nostdlib -ffreestanding -Wall -Wextra -Wl,--strip-all -Wl,--no-entry)
"${CC[@]}" "${BARE[@]}" -Wl,--export=_start -o bare.wasm bare.c
"${CC[@]}" "${BARE[@]}" -Wl,--export=_start -DFOREIGN -o bare-foreign-import.wasm bare.c
"${CC[@]}" "${BARE[@]}" -Wl,--export=_start -DWRONG_TYPE -o bare-wrong-type.wasm bare.c
"${CC[@]}" "${BARE[@]}" -Wl,--export=_start -Wl,--import-memory -o bare-imported-memory.wasm bare.c
"${CC[@]}" "${BARE[@]}" -Wl,--export=unused -DNO_START -o bare-no-start.wasm bare.c
