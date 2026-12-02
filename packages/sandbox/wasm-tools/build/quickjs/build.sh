#!/usr/bin/env bash
#
# Builds packages/sandbox/wasm-tools/dist/quickjs.wasm from pinned sources (requirement S8).
#
#   build/quickjs/build.sh                 build and check the result against pins.json
#   build/quickjs/build.sh --update-pins   build and record the result in pins.json,
#                                          dist/quickjs.wasm.sha256 and src/quickjs/quickjs-pin.ts
#
# Inputs, all pinned in ../../pins.json and verified before use:
#   - the QuickJS source tarball (sha256 of the tarball)
#   - the wasi-sdk release for x86_64 Linux (sha256 of the tarball; and of the
#     unpacked tree, so an already unpacked SDK can be checked too)
#   - quickjs-wasi.patch and shim.c next to this script (sha256)
#
# Where inputs are looked for, in order:
#   1. $FWA_TOOLCHAINS_DIR (default: <repo>/.toolchains). Downloads go here.
#   2. /opt/toolchains
# Nothing is downloaded when a verified copy is already present.
#
# Needs: bash, curl, tar, xz, gzip, patch, sha256sum, find, sort, node.
# The same inputs give the same bytes: no timestamps or absolute paths reach
# the output, and the script fails when the result differs from the pin.

set -euo pipefail
# Without this, bash turns -e off inside $(...), so a function called there
# (tree_sha256_of) would go on after a step that failed.
shopt -s inherit_errexit

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
package="$(cd "$here/../.." && pwd)"
repo="$(cd "$package/../../.." && pwd)"
pins="$package/pins.json"
cache="${FWA_TOOLCHAINS_DIR:-$repo/.toolchains}"
system_cache="/opt/toolchains"

mode="check"
case "${1:-}" in
  "") ;;
  --update-pins) mode="update" ;;
  *) echo "usage: $0 [--update-pins]" >&2; exit 2 ;;
esac

fail() { echo "build.sh: $*" >&2; exit 1; }

for tool in curl tar xz gzip patch sha256sum find sort node; do
  command -v "$tool" >/dev/null || fail "required tool not found: $tool"
done

# Reads one string from pins.json, e.g. `pin quickjs.source.sha256`.
pin() {
  node --input-type=commonjs -e '
    const [file, path] = process.argv.slice(1);
    let value = JSON.parse(require("fs").readFileSync(file, "utf8"));
    for (const key of path.split(".")) value = value == null ? undefined : value[key];
    if (typeof value !== "string" || value === "") {
      console.error(`pins.json: ${path} is missing`);
      process.exit(1);
    }
    process.stdout.write(value);
  ' "$pins" "$1"
}

sha256_of() { sha256sum "$1" | cut -d' ' -f1; }

# Hash of a directory tree: every file's hash and every symlink's target, by sorted path.
tree_sha256_of() {
  (
    cd "$1"
    LC_ALL=C find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
    LC_ALL=C find . -type l -printf '%p -> %l\n' | LC_ALL=C sort
  ) | sha256sum | cut -d' ' -f1
}

verify_file() {
  local file="$1" expected="$2" actual
  actual="$(sha256_of "$file")"
  [ "$actual" = "$expected" ] || fail "sha256 mismatch for $file: expected $expected, got $actual"
}

download() {
  local url="$1" target="$2"
  echo "build.sh: downloading $url" >&2
  mkdir -p "$(dirname "$target")"
  curl --fail --silent --show-error --location --output "$target.partial" "$url"
  mv "$target.partial" "$target"
}

# ---------------------------------------------------------------------------
# Pins
# ---------------------------------------------------------------------------

quickjs_version="$(pin quickjs.source.version)"
quickjs_url="$(pin quickjs.source.url)"
quickjs_sha256="$(pin quickjs.source.sha256)"
sdk_version="$(pin quickjs.toolchain.version)"
sdk_url="$(pin quickjs.toolchain.url)"
sdk_sha256="$(pin quickjs.toolchain.sha256)"
sdk_tree_sha256="$(pin quickjs.toolchain.treeSha256)"
sdk_dir_name="$(pin quickjs.toolchain.directory)"
patch_sha256="$(pin quickjs.patch.sha256)"
shim_sha256="$(pin quickjs.shim.sha256)"

[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] ||
  fail "only the x86_64 Linux wasi-sdk is pinned; this host is $(uname -s)-$(uname -m)"

if [ "$mode" = "check" ]; then
  verify_file "$here/quickjs-wasi.patch" "$patch_sha256"
  verify_file "$here/shim.c" "$shim_sha256"
fi

# ---------------------------------------------------------------------------
# QuickJS source: always unpacked fresh from the verified tarball
# ---------------------------------------------------------------------------

quickjs_tarball=""
for candidate in "$cache/quickjs-$quickjs_version.tar.xz" "$system_cache/quickjs.tar.xz"; do
  if [ -f "$candidate" ] && [ "$(sha256_of "$candidate")" = "$quickjs_sha256" ]; then
    quickjs_tarball="$candidate"
    break
  fi
done
if [ -z "$quickjs_tarball" ]; then
  quickjs_tarball="$cache/quickjs-$quickjs_version.tar.xz"
  download "$quickjs_url" "$quickjs_tarball"
fi
verify_file "$quickjs_tarball" "$quickjs_sha256"

# ---------------------------------------------------------------------------
# wasi-sdk: an unpacked tree with the pinned tree hash, else the pinned tarball
# ---------------------------------------------------------------------------

sdk=""
for candidate in "$cache/$sdk_dir_name" "$system_cache/$sdk_dir_name"; do
  if [ -d "$candidate" ] && [ "$(tree_sha256_of "$candidate")" = "$sdk_tree_sha256" ]; then
    sdk="$candidate"
    break
  fi
done
if [ -z "$sdk" ]; then
  sdk_tarball="$cache/$sdk_dir_name.tar.gz"
  if ! { [ -f "$sdk_tarball" ] && [ "$(sha256_of "$sdk_tarball")" = "$sdk_sha256" ]; }; then
    download "$sdk_url" "$sdk_tarball"
  fi
  verify_file "$sdk_tarball" "$sdk_sha256"
  rm -rf "${cache:?}/$sdk_dir_name"
  tar -xzf "$sdk_tarball" -C "$cache"
  sdk="$cache/$sdk_dir_name"
  actual_tree="$(tree_sha256_of "$sdk")"
  [ "$actual_tree" = "$sdk_tree_sha256" ] ||
    fail "unpacked wasi-sdk tree hash mismatch: expected $sdk_tree_sha256, got $actual_tree"
fi
echo "build.sh: QuickJS $quickjs_version from $quickjs_tarball" >&2
echo "build.sh: wasi-sdk $sdk_version at $sdk" >&2

# ---------------------------------------------------------------------------
# Compile
# ---------------------------------------------------------------------------

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/src"
tar -xJf "$quickjs_tarball" -C "$work/src" --strip-components=1
patch --directory="$work/src" --strip=1 --silent --input="$here/quickjs-wasi.patch"
cp "$here/shim.c" "$work/src/shim.c"

# The engine only: quickjs-libc.c (files, processes, timers, workers) is not built.
sources=(quickjs.c libregexp.c libunicode.c cutils.c dtoa.c shim.c)

# -Oz and LTO for size. The wasm features named here are in every engine the
# project targets; everything newer is off (no threads, no exceptions, no SIMD).
cflags=(
  --target=wasm32-wasip1
  -Oz
  -flto
  -g0
  -mcpu=mvp
  -mmutable-globals
  -msign-ext
  -mnontrapping-fptoint
  -mbulk-memory
  -fvisibility=hidden
  -funsigned-char
  -fno-ident
  -D_GNU_SOURCE
  "-DCONFIG_VERSION=\"$quickjs_version\""
  -Wall
  -Wno-unused-parameter
  -Wno-sign-compare
)

# Reactor: no main, `_initialize` runs the constructors, the host calls exports.
# - no -flto here: the objects are bitcode, so wasm-ld still does LTO, but it
#   links the regular libc. The LTO libc drags in a stack-protector
#   constructor that imports wasi random_get.
# - -lc-printscan-long-double: wasi-libc's default printf reports an
#   unsupported long double on stderr, which keeps stdio and three wasi fd_*
#   imports alive. With this variant the module has no wasi import at all.
# - --stack-first: a shadow-stack overflow traps instead of overwriting data.
# - 1 MiB shadow stack (QuickJsLimits.stackBytes is checked against it).
# - the module declares a 1 GiB maximum memory; the limit that applies to an
#   instance is enforced in shim.c (sbrk) and by JS_SetMemoryLimit.
ldflags=(
  --target=wasm32-wasip1
  -Oz
  -mexec-model=reactor
  -lc-printscan-long-double
  -Wl,--lto-O2
  -Wl,--gc-sections
  -Wl,--strip-all
  -Wl,--stack-first
  -Wl,-z,stack-size=1048576
  -Wl,--max-memory=1073741824
)

clang="$sdk/bin/clang"
sysroot="$sdk/share/wasi-sysroot"
objects=()
(
  cd "$work/src"
  for source in "${sources[@]}"; do
    "$clang" --sysroot="$sysroot" "${cflags[@]}" -c "$source" -o "${source%.c}.o"
  done
)
for source in "${sources[@]}"; do objects+=("${source%.c}.o"); done
(
  cd "$work/src"
  "$clang" --sysroot="$sysroot" "${ldflags[@]}" "${objects[@]}" -o quickjs.wasm
)

# ---------------------------------------------------------------------------
# Check the module's surface: a new import is a new capability
# ---------------------------------------------------------------------------

expected_imports="host.call_async host.call_sync host.log host.now_ms host.panic host.random host.should_interrupt"
expected_exports="_initialize memory qjs_alloc qjs_eval qjs_free qjs_init qjs_main_state qjs_max_stack_limit qjs_memory_used qjs_reply_alloc qjs_result_len qjs_result_ptr qjs_run_jobs qjs_settle"
surface="$(node --input-type=commonjs -e '
  const module = new WebAssembly.Module(require("fs").readFileSync(process.argv[1]));
  const imports = WebAssembly.Module.imports(module).map((entry) => `${entry.module}.${entry.name}`).sort();
  const exports = WebAssembly.Module.exports(module).map((entry) => entry.name).sort();
  console.log(imports.join(" "));
  console.log(exports.join(" "));
' "$work/src/quickjs.wasm")"
actual_imports="$(echo "$surface" | sed -n 1p)"
actual_exports="$(echo "$surface" | sed -n 2p)"
[ "$actual_imports" = "$expected_imports" ] || fail "unexpected imports: $actual_imports"
[ "$actual_exports" = "$expected_exports" ] || fail "unexpected exports: $actual_exports"

# ---------------------------------------------------------------------------
# Compare with, or record in, pins.json
# ---------------------------------------------------------------------------

output_sha256="$(sha256_of "$work/src/quickjs.wasm")"
output_bytes="$(wc -c < "$work/src/quickjs.wasm" | tr -d ' ')"
output_gzip_bytes="$(gzip -9 -n -c "$work/src/quickjs.wasm" | wc -c | tr -d ' ')"
echo "build.sh: quickjs.wasm sha256 $output_sha256, $output_bytes bytes, $output_gzip_bytes bytes gzip -9" >&2

if [ "$mode" = "check" ]; then
  recorded_sha256="$(pin quickjs.output.sha256)"
  recorded_cflags="$(pin quickjs.build.cflags)"
  recorded_ldflags="$(pin quickjs.build.ldflags)"
  [ "${cflags[*]}" = "$recorded_cflags" ] || fail "cflags differ from pins.json; rerun with --update-pins"
  [ "${ldflags[*]}" = "$recorded_ldflags" ] || fail "ldflags differ from pins.json; rerun with --update-pins"
  [ "$output_sha256" = "$recorded_sha256" ] ||
    fail "the build is not the pinned one: expected $recorded_sha256, got $output_sha256 (rerun with --update-pins if the change is intended)"
  if [ -f "$package/dist/quickjs.wasm" ]; then
    verify_file "$package/dist/quickjs.wasm" "$recorded_sha256"
  else
    mkdir -p "$package/dist"
    cp "$work/src/quickjs.wasm" "$package/dist/quickjs.wasm"
    echo "$output_sha256  quickjs.wasm" > "$package/dist/quickjs.wasm.sha256"
  fi
  echo "build.sh: reproduced the pinned quickjs.wasm" >&2
  exit 0
fi

mkdir -p "$package/dist"
cp "$work/src/quickjs.wasm" "$package/dist/quickjs.wasm"
chmod 644 "$package/dist/quickjs.wasm"
echo "$output_sha256  quickjs.wasm" > "$package/dist/quickjs.wasm.sha256"

node --input-type=commonjs -e '
  const fs = require("fs");
  const [file, patchSha, shimSha, sources, cflags, ldflags, sha256, bytes, gzipBytes] = process.argv.slice(1);
  const pins = JSON.parse(fs.readFileSync(file, "utf8"));
  pins.quickjs.patch.sha256 = patchSha;
  pins.quickjs.shim.sha256 = shimSha;
  pins.quickjs.build = { target: "wasm32-wasip1", execModel: "reactor", sources, cflags, ldflags };
  pins.quickjs.output = { file: "dist/quickjs.wasm", sha256, bytes: Number(bytes), gzipBytes: Number(gzipBytes) };
  fs.writeFileSync(file, JSON.stringify(pins, null, 2) + "\n");
' "$pins" "$(sha256_of "$here/quickjs-wasi.patch")" "$(sha256_of "$here/shim.c")" \
  "${sources[*]}" "${cflags[*]}" "${ldflags[*]}" "$output_sha256" "$output_bytes" "$output_gzip_bytes"

cat > "$package/src/quickjs/quickjs-pin.ts" <<EOF
// Written by build/quickjs/build.sh --update-pins. Do not edit by hand.

/** Version of the QuickJS sources that dist/quickjs.wasm is built from. */
export const quickJsVersion = '$quickjs_version';

/** SHA-256 of dist/quickjs.wasm, lower-case hex. The same value is in pins.json. */
export const quickJsWasmSha256 = '$output_sha256';
EOF
echo "build.sh: updated pins.json, dist/quickjs.wasm, dist/quickjs.wasm.sha256 and src/quickjs/quickjs-pin.ts" >&2
