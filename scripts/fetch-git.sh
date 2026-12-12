#!/usr/bin/env bash
# Builds the git servers `pnpm run test:git-server` runs: each git release
# pinned in git-servers.json, from its source on github.com, for its
# `git http-backend` and the `upload-pack` and `receive-pack` it starts.
#
# The source is fetched with git itself (github.com serves no release
# archive of git), and checked against two pins before anything is built: the
# commit the tag names, and the SHA-256 of the checked-out files (each file's
# SHA-256 and path, sorted, hashed again, as `sourceManifest` below computes).
# The build goes to $FWA_GIT_CACHE/v<version> (default /opt/toolchains/git),
# and is moved there only once it ran. The tests never build or download
# anything: a missing build fails them, saying how to make it.
#
# Needs a C compiler, make and the zlib headers (zlib1g-dev on Debian/Ubuntu).
set -euo pipefail

pins="$(cd "$(dirname "$0")" && pwd)/git-servers.json"
count="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).length" "$pins")"
field() { node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'))[process.argv[2]][process.argv[3]]" "$pins" "$1" "$2"; }

# The SHA-256 of a directory's files: one "<sha256>  <path>" line per file, in byte order of the paths.
sourceManifest() { (cd "$1" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1); }

root="${FWA_GIT_CACHE:-/opt/toolchains/git}"
mkdir -p "$root"
jobs="$(nproc)"

for ((at = 0; at < count; at++)); do
  version="$(field "$at" version)"
  repository="$(field "$at" repository)"
  tag="$(field "$at" tag)"
  commit="$(field "$at" commit)"
  source_sha256="$(field "$at" sourceSha256)"
  prefix="$root/v$version"
  if [ -x "$prefix/bin/git" ] && [ "$("$prefix/bin/git" --version)" = "git version $version" ]; then
    echo "git $version is $prefix"
    continue
  fi

  work="$(mktemp -d "$root/.build-XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  # Nothing of this machine's git set-up is used to fetch the source.
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git init --quiet "$work/fetch"
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$work/fetch" fetch --quiet --depth=1 "$repository" "refs/tags/$tag"
  fetched="$(git -C "$work/fetch" rev-parse 'FETCH_HEAD^{commit}')"
  if [ "$fetched" != "$commit" ]; then
    echo "tag $tag of $repository names commit $fetched, and its pin is $commit" >&2
    exit 1
  fi
  mkdir "$work/src"
  git -C "$work/fetch" archive --format=tar "$commit" | tar --extract --directory "$work/src"
  manifest="$(sourceManifest "$work/src")"
  if [ "$manifest" != "$source_sha256" ]; then
    echo "the files of git $version hash to $manifest, and their pin is $source_sha256" >&2
    exit 1
  fi

  # Only what a server needs: no translations, Tcl/Tk, Perl, Python, curl or expat.
  # C17, not the compiler's default: GCC 15 defaults to C23, whose stddef.h
  # defines an unreachable() macro that git 2.43's reflog.c also defines.
  make -C "$work/src" --silent -j"$jobs" prefix="$prefix" CFLAGS="-g -O2 -Wall -std=gnu17" \
    NO_GETTEXT=YesPlease NO_TCLTK=YesPlease NO_PERL=YesPlease NO_PYTHON=YesPlease NO_CURL=YesPlease NO_EXPAT=YesPlease \
    SKIP_DASHED_BUILT_INS=YesPlease INSTALL_SYMLINKS=YesPlease \
    DESTDIR="$work/install" install >/dev/null
  if [ "$("$work/install$prefix/bin/git" --version)" != "git version $version" ]; then
    echo "the build of git $version does not say it is git $version" >&2
    exit 1
  fi
  rm -rf "$prefix"
  mv "$work/install$prefix" "$prefix"
  rm -rf "$work"
  trap - EXIT
  echo "git $version is $prefix"
done
