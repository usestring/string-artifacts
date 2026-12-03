#!/bin/sh
# Installs the artifacts command on macOS or Linux from a release of String Artifacts, checked against the release's
# checksums.txt. Download this script from a release, check it against that release's checksums.txt, then run it with
# sh install.sh; README.md#install, beside it, has the commands. Never pipe it into a shell.
#
# ARTIFACTS_VERSION picks a version (default: the newest), ARTIFACTS_INSTALL_DIR where it goes (default:
# ~/.local/bin), and ARTIFACTS_DOWNLOAD_URL a place holding a release's files instead of GitHub.
set -eu

repo="usestring/string-artifacts"
version="${ARTIFACTS_VERSION:-}"
dir="${ARTIFACTS_INSTALL_DIR:-$HOME/.local/bin}"
base="${ARTIFACTS_DOWNLOAD_URL:-}"

fail() {
  echo "install.sh: $*" >&2
  exit 1
}

fetch() {
  if command -v curl > /dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v wget > /dev/null 2>&1; then
    wget -q "$1" -O "$2"
  else
    fail "needs curl or wget"
  fi
}

sha256() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

os="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$os" in
  linux | darwin) ;;
  *) fail "no build for $os here; on Windows run install.ps1" ;;
esac
arch="$(uname -m)"
case "$arch" in
  x86_64 | amd64) arch="amd64" ;;
  arm64 | aarch64) arch="arm64" ;;
  *) fail "no build for $arch" ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [ -z "$base" ]; then
  if [ -z "$version" ]; then
    # The newest release of the command, which its tags cli-v<major>.<minor>.<patch> mark apart from the server's.
    fetch "https://api.github.com/repos/$repo/releases?per_page=100" "$tmp/releases.json"
    version="$(grep -o '"tag_name": *"cli-v[0-9]*\.[0-9]*\.[0-9]*"' "$tmp/releases.json" | head -n 1 | sed 's/.*"cli-v//; s/"$//')"
    [ -n "$version" ] || fail "found no release of the artifacts command in $repo"
  fi
  base="https://github.com/$repo/releases/download/cli-v$version"
fi

archive="artifacts_${os}_${arch}.tar.gz"
fetch "$base/$archive" "$tmp/$archive"
fetch "$base/checksums.txt" "$tmp/checksums.txt"
expected="$(grep " $archive\$" "$tmp/checksums.txt" | cut -d' ' -f1)"
[ -n "$expected" ] || fail "checksums.txt lists no $archive"
[ "$(sha256 "$tmp/$archive")" = "$expected" ] || fail "$archive does not match its checksum; nothing was installed"

tar -xzf "$tmp/$archive" -C "$tmp" artifacts
mkdir -p "$dir"
mv "$tmp/artifacts" "$dir/artifacts"
chmod 755 "$dir/artifacts"
echo "Installed $("$dir/artifacts" --version) as $dir/artifacts"
case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "$dir is not on your PATH; add it, for example: export PATH=\"$dir:\$PATH\"" ;;
esac
