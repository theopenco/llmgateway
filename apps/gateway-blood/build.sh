#!/usr/bin/env bash
# Builds the gateway for use: as a library with a small C program around it. Only code in a library can stop at a trap
# (an index out of range, an overflow), so there one ends its request, while in a program it ends the process.
#   ./build.sh [--dev] [out]      out is bin/gateway by default
# For tests `blood build --dev gateway.main -o <out>` is quicker and ends at a trap with the place where it happened.
set -euo pipefail
cd "$(dirname "$0")"
mode=()
if [ "${1:-}" = --dev ]; then
	mode=(--dev)
	shift
fi
out="${1:-bin/gateway}"
mkdir -p "$(dirname "$out")"
library="$(mktemp -d)"
trap 'rm -rf "$library"' EXIT
blood build gateway ${mode[@]+"${mode[@]}"} --emit staticlib -o "$library/libgateway.a"
system=()
if [ "$(uname -s)" = Linux ]; then system=(-lpthread -lm -ldl); fi
"${BLOOD_CC:-clang}" -O2 library/main.c "$library/libgateway.a" ${system[@]+"${system[@]}"} -o "$out"
