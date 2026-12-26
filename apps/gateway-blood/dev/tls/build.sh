#!/usr/bin/env bash
# Builds the probe of dev/tls/check.mjs: the TLS client of the gateway with a small program around it.
#   dev/tls/build.sh <out>
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
folder="$(mktemp -d)"
trap 'rm -rf "$folder"' EXIT
mkdir "$folder/src"
cp "$here/probe.blood" "$here/../../src/tls_client.blood" "$here/../../src/mlkem.blood" "$folder/src/"
cat > "$folder/package.blood" <<'END'
Package {
    name: "probe"
    version: "0.1.0"
    src: "src"
    entry: "probe.main"
    deps: [
        Dep { name: "tls", source: .Blood, caps: [.Fs] }
    ]
}
END
{
	printf 'Lock {\n  deps: [\n'
	awk '/LockedDep \{/ { held = $0; on = 1; next } on { held = held "\n" $0 } on && /^    }/ { if (held ~ /name: "tls"\n/) print held; on = 0 }' "$here/../../package.lock"
	printf '  ]\n}\n'
} > "$folder/package.lock"
cd "$folder"
blood build probe.main -o "$out"
