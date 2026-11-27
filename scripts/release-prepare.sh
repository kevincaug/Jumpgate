#!/usr/bin/env bash
# Prepares the downloaded build artifacts for publishing (release.yml):
#   release-prepare.sh <dir> <version>
# download-artifact keeps each artifact's bundle subfolders (dmg/, macos/,
# nsis/, msi/); the files are moved up into <dir> itself, and the macOS
# update (named after the app only) gets the version in its name.
set -euo pipefail
dir=$1
version=$2

while IFS= read -r -d '' f; do
  target="$dir/$(basename "$f")"
  if [ -e "$target" ]; then
    echo "two release files are called $(basename "$f")" >&2
    exit 1
  fi
  mv "$f" "$target"
done < <(find "$dir" -mindepth 2 -type f -print0)
find "$dir" -mindepth 1 -type d -empty -delete

cd "$dir"
shopt -s nullglob
tarballs=(*.app.tar.gz)
if [ "${#tarballs[@]}" -ne 1 ]; then
  echo "expected one macOS update (.app.tar.gz), found ${#tarballs[@]}" >&2
  exit 1
fi
name="ConnectAggregator_${version}_universal.app.tar.gz"
if [ "${tarballs[0]}" != "$name" ]; then
  mv "${tarballs[0]}" "$name"
  mv "${tarballs[0]}.sig" "$name.sig"
fi
ls -l
