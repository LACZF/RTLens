#!/bin/sh
set -eu

# Probe only: never download or install a toolchain from the build path.
# A missing tool must leave the vendored prebuilt Surfer assets untouched.

missing=""
for cmd in cargo rustc trunk python3 sha256sum git; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    missing="$missing $cmd"
  fi
done

if [ -n "$missing" ]; then
  echo "surfer-wasm-deps: missing required command(s):${missing# }" >&2
  echo "surfer-wasm-deps: skipping Surfer WASM rebuild; using vendored prebuilt assets." >&2
  exit 1
fi

echo "surfer-wasm-deps: build environment ready"
