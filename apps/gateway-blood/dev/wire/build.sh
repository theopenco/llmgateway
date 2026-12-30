#!/usr/bin/env bash
# Builds the program of dev/wire/check.mjs: the gateway's sources with another way in.
#   dev/wire/build.sh <out>
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/../.."
out="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
folder="$(mktemp -d)"
trap 'rm -rf "$folder"' EXIT
mkdir "$folder/src"
cp "$root"/src/*.blood "$folder/src/"
cp "$here/wire.blood" "$folder/src/dev_wire.blood"
rm "$folder"/src/*_tests.blood
cp -R "$root/package.lock" "$root/library" "$folder/"
sed 's/entry: "gateway.main"/entry: "wire.main"/' "$root/package.blood" > "$folder/package.blood"
cd "$folder"
blood build --dev wire.main -o "$out"
