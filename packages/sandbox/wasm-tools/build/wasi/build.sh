#!/usr/bin/env bash
#
# Builds the WASI tools in packages/sandbox/wasm-tools/dist from pinned sources
# (requirement S8): awk.wasm, diff.wasm and sqlite3.wasm.
#
#   build/wasi/build.sh                 build and check the results against pins.json
#   build/wasi/build.sh --update-pins   build and record the results in pins.json,
#                                       dist/<tool>.wasm.sha256 and src/wasi/wasi-tools-pin.ts
#   build/wasi/build.sh [--update-pins] <tool>...
#                                       the same for the tools named only (e.g.
#                                       diff); the pins of the others stay as they are
#
# Inputs, all pinned in ../../pins.json and verified before use:
#   - each tool's source archive (sha256 of the archive); diff has none, its
#     source is diff.c next to this script (sha256)
#   - the wasi-sdk release for x86_64 Linux, the one pinned for QuickJS
#     (sha256 of the tarball; and of the unpacked tree)
#   - each tool's patch for WASI and cwd.c, next to this script (sha256)
#   - bison, by exact version, when awk is built: awk's grammar is compiled
#     with it and its output is part of the build
#
# Where inputs are looked for, in order:
#   1. $FWA_TOOLCHAINS_DIR (default: <repo>/.toolchains). Downloads go here.
#   2. /opt/toolchains (the wasi-sdk only)
# Nothing is downloaded when a verified copy is already present.
#
# Needs: bash, curl, tar, gzip, unzip, patch, sha256sum, find, sort, node, bison,
# and a C compiler for the build machine as `cc` (awk builds a table with a
# small program it runs during the build; its output depends only on the grammar).
# The same inputs give the same bytes: no timestamps or absolute paths reach
# the outputs, and the script fails when a result differs from its pin.

set -euo pipefail
# Without this, bash turns -e off inside $(...), so a function called there
# (source_archive, tree_sha256_of) would go on after a step that failed.
shopt -s inherit_errexit

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
package="$(cd "$here/../.." && pwd)"
repo="$(cd "$package/../../.." && pwd)"
pins="$package/pins.json"
cache="${FWA_TOOLCHAINS_DIR:-$repo/.toolchains}"
system_cache="/opt/toolchains"

all_tools=(awk diff sqlite3)

mode="check"
if [ "${1:-}" = "--update-pins" ]; then
  mode="update"
  shift
fi
tools=()
for tool in "$@"; do
  case " ${all_tools[*]} " in
    *" $tool "*) tools+=("$tool") ;;
    *) echo "usage: $0 [--update-pins] [${all_tools[*]}]..." >&2; exit 2 ;;
  esac
done
[ "${#tools[@]}" -gt 0 ] || tools=("${all_tools[@]}")
builds_awk=false
case " ${tools[*]} " in *" awk "*) builds_awk=true ;; esac

fail() { echo "build.sh: $*" >&2; exit 1; }

for tool in curl tar gzip unzip patch sha256sum find sort node; do
  command -v "$tool" >/dev/null || fail "required tool not found: $tool"
done
if $builds_awk; then
  for tool in bison cc; do
    command -v "$tool" >/dev/null || fail "required tool not found: $tool"
  done
fi

# Reads one string from pins.json, e.g. `pin wasi.tools.awk.source.sha256`.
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

# A verified copy of a pinned source archive: the cached one, else a download.
source_archive() {
  local url="$1" sha256="$2" target
  target="$cache/$(basename "$url")"
  if ! { [ -f "$target" ] && [ "$(sha256_of "$target")" = "$sha256" ]; }; then
    download "$url" "$target"
  fi
  verify_file "$target" "$sha256"
  echo "$target"
}

# ---------------------------------------------------------------------------
# Pins
# ---------------------------------------------------------------------------

sdk_version="$(pin quickjs.toolchain.version)"
sdk_url="$(pin quickjs.toolchain.url)"
sdk_sha256="$(pin quickjs.toolchain.sha256)"
sdk_tree_sha256="$(pin quickjs.toolchain.treeSha256)"
sdk_dir_name="$(pin quickjs.toolchain.directory)"
bison_version="$(pin wasi.hostTools.bison)"

[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] ||
  fail "only the x86_64 Linux wasi-sdk is pinned; this host is $(uname -s)-$(uname -m)"

if $builds_awk; then
  actual_bison="$(bison --version | sed -n '1s/.* //p')"
  [ "$actual_bison" = "$bison_version" ] ||
    fail "bison $bison_version is pinned (its output is compiled into awk); this host has $actual_bison (build the other tools by name)"
fi

# The file of a tool next to this script that its pin records: its patch for
# WASI, or for diff, which is written here, its source.
own_file() {
  if [ "$1" = "diff" ]; then echo "$here/diff.c"; else echo "$here/$1-wasi.patch"; fi
}
own_pin() {
  if [ "$1" = "diff" ]; then echo "wasi.tools.diff.source.sha256"; else echo "wasi.tools.$1.patch.sha256"; fi
}

if [ "$mode" = "check" ]; then
  verify_file "$here/cwd.c" "$(pin wasi.shim.sha256)"
  for tool in "${tools[@]}"; do
    verify_file "$(own_file "$tool")" "$(pin "$(own_pin "$tool")")"
  done
fi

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
echo "build.sh: wasi-sdk $sdk_version at $sdk" >&2

clang="$sdk/bin/clang"
sysroot="$sdk/share/wasi-sysroot"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# ---------------------------------------------------------------------------
# Flags shared by every tool
# ---------------------------------------------------------------------------

# The wasm features named here are in every engine the project targets;
# nothing newer is on unless a tool says so below (no threads, no SIMD).
common_cflags=(
  --target=wasm32-wasip1
  -g0
  -mcpu=mvp
  -mmutable-globals
  -msign-ext
  -mnontrapping-fptoint
  -mbulk-memory
  -fno-ident
)

# Command: `_start` runs main and the host ends the run at `proc_exit`.
# - --stack-first: a shadow-stack overflow traps instead of overwriting data.
# - 1 MiB shadow stack: the linker's default of 64 KiB is too small for a
#   recursive-descent interpreter and for SQLite's parser.
# - no maximum memory is declared: the host sets it to the run's ceiling
#   before it compiles the module (prepareWasi).
common_ldflags=(
  --target=wasm32-wasip1
  -Wl,--gc-sections
  -Wl,--strip-all
  -Wl,--stack-first
  -Wl,-z,stack-size=1048576
)

# Compiles $sources in the current directory with $cflags and links $1.wasm with $ldflags.
compile_and_link() {
  local name="$1" source objects=()
  for source in "${sources[@]}"; do
    "$clang" --sysroot="$sysroot" "${cflags[@]}" -c "$source" -o "${source%.c}.o"
    objects+=("${source%.c}.o")
  done
  "$clang" --sysroot="$sysroot" "${objects[@]}" "${ldflags[@]}" -o "$name.wasm"
}

# ---------------------------------------------------------------------------
# awk: the one true awk (Aho, Weinberger, Kernighan), second edition
# ---------------------------------------------------------------------------

build_awk() {
  local archive
  archive="$(source_archive "$(pin wasi.tools.awk.source.url)" "$(pin wasi.tools.awk.source.sha256)")"
  mkdir "$work/awk"
  tar -xzf "$archive" -C "$work/awk" --strip-components=1
  patch --directory="$work/awk" --strip=1 --silent --input="$here/awk-wasi.patch"
  cp "$here/cwd.c" "$work/awk/cwd.c"
  (
    cd "$work/awk"
    # As the makefile does: the grammar, then the table of function names from its header.
    bison -d awkgram.y
    cc -O1 maketab.c -o maketab
    ./maketab awkgram.tab.h > proctab.c
    compile_and_link awk
  )
}

awk_sources=(awkgram.tab.c b.c main.c parse.c proctab.c tran.c lib.c run.c lex.c cwd.c)
# awk leaves `exit` and `next` with setjmp and longjmp. On wasm these are built
# on the exception-handling proposal (the form wasi-sdk 25 emits, which V8
# runs), so this module needs that one feature beyond the common set.
awk_cflags=("${common_cflags[@]}" -O2 -mllvm -wasm-enable-sjlj -Wno-deprecated-non-prototype)
awk_ldflags=("${common_ldflags[@]}" -lsetjmp -lm)

# ---------------------------------------------------------------------------
# sqlite3: the SQLite command-line shell
# ---------------------------------------------------------------------------

build_sqlite3() {
  local archive
  archive="$(source_archive "$(pin wasi.tools.sqlite3.source.url)" "$(pin wasi.tools.sqlite3.source.sha256)")"
  mkdir "$work/sqlite3"
  # -j: the four files of the amalgamation, without the archive's top directory.
  unzip -q -j "$archive" -d "$work/sqlite3"
  patch --directory="$work/sqlite3" --strip=1 --silent --input="$here/sqlite3-wasi.patch"
  cp "$here/cwd.c" "$work/sqlite3/cwd.c"
  (
    cd "$work/sqlite3"
    compile_and_link sqlite3
  )
}

sqlite3_sources=(sqlite3.c shell.c cwd.c)
# - SQLITE_WASI: sqlite3.c sets it for itself under __wasi__ (one thread, no
#   WAL, no extension loading); shell.c is a separate file and needs it said.
# - unix-none: no file locking. WASI 0.1 has no locks, and SQLite's default
#   there is lock directories ("unix-dotfile"), which a killed run would
#   leave behind and so lock the database for good. One program runs at a
#   time in a workspace, so there is nothing to lock against.
# - SQLITE_TEMP_STORE=3: temporary tables and indices in memory; there is no /tmp.
# - no .system, .shell or .once/.output to a command: there are no processes.
sqlite3_cflags=(
  "${common_cflags[@]}"
  -Os
  -DSQLITE_WASI
  -DSQLITE_THREADSAFE=0
  -DSQLITE_OMIT_LOAD_EXTENSION
  -DSQLITE_OMIT_WAL
  '-DSQLITE_DEFAULT_UNIX_VFS="unix-none"'
  -DSQLITE_TEMP_STORE=3
  -DSQLITE_NOHAVE_SYSTEM
  -DSQLITE_OMIT_POPEN
  -DSQLITE_ENABLE_MATH_FUNCTIONS
  -DSQLITE_ENABLE_FTS5
)
sqlite3_ldflags=("${common_ldflags[@]}" -lm)

# ---------------------------------------------------------------------------
# diff: written for this repository (diff.c, MIT like the rest of it)
# ---------------------------------------------------------------------------

build_diff() {
  mkdir "$work/diff"
  cp "$here/diff.c" "$here/cwd.c" "$work/diff/"
  (
    cd "$work/diff"
    compile_and_link diff
  )
}

diff_sources=(diff.c cwd.c)
diff_cflags=("${common_cflags[@]}" -Os -Wall -Wextra -Wno-sign-compare)
diff_ldflags=("${common_ldflags[@]}")

# ---------------------------------------------------------------------------
# Build, check each module's surface, and compare with or record the pins
# ---------------------------------------------------------------------------

# Every import of a tool is a call of WASI 0.1 that the host implements or
# answers "not supported"; a tool exports its entry point and its memory.
surface_of() {
  node --input-type=commonjs -e '
    const module = new WebAssembly.Module(require("fs").readFileSync(process.argv[1]));
    const foreign = WebAssembly.Module.imports(module).filter((entry) => entry.module !== "wasi_snapshot_preview1");
    if (foreign.length > 0) {
      console.error(`imports from outside WASI 0.1: ${foreign.map((entry) => `${entry.module}.${entry.name}`).join(" ")}`);
      process.exit(1);
    }
    const exports = WebAssembly.Module.exports(module).map((entry) => entry.name).sort();
    if (exports.join(" ") !== "_start memory") {
      console.error(`unexpected exports: ${exports.join(" ")}`);
      process.exit(1);
    }
    console.log(WebAssembly.Module.imports(module).map((entry) => entry.name).sort().join(" "));
  ' "$1"
}

record="$work/record.tsv"
: > "$record"
for tool in "${tools[@]}"; do
  sources_name="${tool}_sources[@]"; cflags_name="${tool}_cflags[@]"; ldflags_name="${tool}_ldflags[@]"
  sources=("${!sources_name}"); cflags=("${!cflags_name}"); ldflags=("${!ldflags_name}")
  echo "build.sh: building $tool $(pin "wasi.tools.$tool.source.version")" >&2
  "build_$tool"
  built="$work/$tool/$tool.wasm"
  imports="$(surface_of "$built")" || fail "$tool.wasm does not have the surface of a WASI 0.1 command"
  output_sha256="$(sha256_of "$built")"
  output_bytes="$(wc -c < "$built" | tr -d ' ')"
  output_gzip_bytes="$(gzip -9 -n -c "$built" | wc -c | tr -d ' ')"
  echo "build.sh: $tool.wasm sha256 $output_sha256, $output_bytes bytes, $output_gzip_bytes bytes gzip -9" >&2

  if [ "$mode" = "check" ]; then
    [ "${sources[*]}" = "$(pin "wasi.tools.$tool.build.sources")" ] || fail "$tool: sources differ from pins.json; rerun with --update-pins"
    [ "${cflags[*]}" = "$(pin "wasi.tools.$tool.build.cflags")" ] || fail "$tool: cflags differ from pins.json; rerun with --update-pins"
    [ "${ldflags[*]}" = "$(pin "wasi.tools.$tool.build.ldflags")" ] || fail "$tool: ldflags differ from pins.json; rerun with --update-pins"
    [ "$imports" = "$(pin "wasi.tools.$tool.build.imports")" ] ||
      fail "$tool: imports differ from pins.json (a new import is a new call into the host): $imports"
    recorded_sha256="$(pin "wasi.tools.$tool.output.sha256")"
    [ "$output_sha256" = "$recorded_sha256" ] ||
      fail "$tool: the build is not the pinned one: expected $recorded_sha256, got $output_sha256 (rerun with --update-pins if the change is intended)"
    if [ -f "$package/dist/$tool.wasm" ]; then
      verify_file "$package/dist/$tool.wasm" "$recorded_sha256"
    else
      mkdir -p "$package/dist"
      cp "$built" "$package/dist/$tool.wasm"
      echo "$output_sha256  $tool.wasm" > "$package/dist/$tool.wasm.sha256"
    fi
    echo "build.sh: reproduced the pinned $tool.wasm" >&2
  else
    mkdir -p "$package/dist"
    cp "$built" "$package/dist/$tool.wasm"
    chmod 644 "$package/dist/$tool.wasm"
    echo "$output_sha256  $tool.wasm" > "$package/dist/$tool.wasm.sha256"
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$tool" "$(sha256_of "$(own_file "$tool")")" \
      "${sources[*]}" "${cflags[*]}" "${ldflags[*]}" "$imports" "$output_sha256" "$output_bytes" "$output_gzip_bytes" >> "$record"
  fi
done

[ "$mode" = "update" ] || exit 0

node --input-type=commonjs -e '
  const fs = require("fs");
  const [file, shimSha, record, pinModule] = process.argv.slice(1);
  const pins = JSON.parse(fs.readFileSync(file, "utf8"));
  pins.wasi.shim.sha256 = shimSha;
  for (const line of fs.readFileSync(record, "utf8").split("\n")) {
    if (line === "") continue;
    const [tool, ownSha, sources, cflags, ldflags, imports, sha256, bytes, gzipBytes] = line.split("\t");
    const entry = pins.wasi.tools[tool];
    // The file of the tool next to build.sh: its patch, or its source when it has none.
    (entry.patch ?? entry.source).sha256 = ownSha;
    entry.build = { target: "wasm32-wasip1", execModel: "command", sources, cflags, ldflags, imports };
    entry.output = { file: `dist/${tool}.wasm`, sha256, bytes: Number(bytes), gzipBytes: Number(gzipBytes) };
  }
  // Quoted as JSON, then with single quotes. This script sits in a single-quoted
  // shell string, so it cannot contain that character itself.
  const quoted = (text) => JSON.stringify(text).replaceAll(String.fromCharCode(34), String.fromCharCode(39));
  // Every tool of pins.json, in its order, whether built this time or not.
  const lines = Object.entries(pins.wasi.tools).map(
    ([tool, entry]) => `  { name: ${quoted(tool)}, version: ${quoted(entry.source.version)}, sha256: ${quoted(entry.output.sha256)} },`,
  );
  fs.writeFileSync(file, JSON.stringify(pins, null, 2) + "\n");
  fs.writeFileSync(
    pinModule,
    [
      "// Written by build/wasi/build.sh --update-pins. Do not edit by hand.",
      "",
      "/** One WASI tool built by this project: the command name, the version of its source, and the SHA-256 of dist/<name>.wasm. */",
      "export interface WasiToolPin {",
      "  readonly name: string;",
      "  readonly version: string;",
      "  readonly sha256: string;",
      "}",
      "",
      "/** Every WASI tool in dist. The same values are in pins.json. */",
      "export const wasiToolPins: readonly WasiToolPin[] = [",
      ...lines,
      "];",
      "",
    ].join("\n"),
  );
' "$pins" "$(sha256_of "$here/cwd.c")" "$record" "$package/src/wasi/wasi-tools-pin.ts"
echo "build.sh: updated pins.json, dist/*.wasm, dist/*.wasm.sha256 and src/wasi/wasi-tools-pin.ts" >&2
