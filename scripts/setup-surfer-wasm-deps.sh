#!/usr/bin/env bash
set -euo pipefail

# Installs dependencies required to rebuild Surfer WASM/runtime assets.
# Idempotent: skips components that are already present.

echo "surfer-wasm-deps: checking system build tools..."
if ! command -v cc >/dev/null 2>&1 && ! command -v gcc >/dev/null 2>&1 && ! command -v clang >/dev/null 2>&1; then
  echo "surfer-wasm-deps: no C linker/compiler found (cc/gcc/clang)." >&2
  echo "trunk is installed via cargo and needs a system C toolchain." >&2
  if command -v dnf >/dev/null 2>&1; then
    echo "Install with: sudo dnf install -y gcc gcc-c++ make" >&2
  elif command -v apt-get >/dev/null 2>&1; then
    echo "Install with: sudo apt-get install -y build-essential" >&2
  elif command -v yum >/dev/null 2>&1; then
    echo "Install with: sudo yum install -y gcc gcc-c++ make" >&2
  else
    echo "Install a C compiler (gcc/clang) and make, then rerun make deps." >&2
  fi
  exit 1
fi

echo "surfer-wasm-deps: checking Rust toolchain..."
if ! command -v cargo >/dev/null 2>&1 || ! command -v rustc >/dev/null 2>&1; then
  if command -v rustup >/dev/null 2>&1; then
    echo "surfer-wasm-deps: rustup found, ensuring stable toolchain..."
    rustup toolchain install stable --profile minimal
    rustup default stable
  else
    echo "surfer-wasm-deps: installing rustup (stable, minimal)..."
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
  fi
fi

# shellcheck disable=SC1090
if [ -f "${CARGO_HOME:-$HOME/.cargo}/env" ]; then
  . "${CARGO_HOME:-$HOME/.cargo}/env"
fi

for cmd in cargo rustc rustup; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "surfer-wasm-deps: required command '$cmd' not found after Rust setup." >&2
    echo "Ensure ${CARGO_HOME:-$HOME/.cargo}/bin is on PATH, then rerun make deps." >&2
    exit 1
  fi
done

WASM_TARGET="wasm32-unknown-unknown"
echo "surfer-wasm-deps: ensuring Rust target ${WASM_TARGET}..."
if ! rustup target list --installed | grep -qx "$WASM_TARGET"; then
  rustup target add "$WASM_TARGET"
fi

echo "surfer-wasm-deps: checking trunk..."
if ! command -v trunk >/dev/null 2>&1; then
  echo "surfer-wasm-deps: installing trunk via cargo..."
  cargo install trunk --locked
fi

echo "surfer-wasm-deps: verifying..."
for cmd in cargo rustc trunk; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "surfer-wasm-deps: missing '$cmd' after install." >&2
    exit 1
  fi
  "$cmd" --version | head -1
done
rustup target list --installed | grep -qx "$WASM_TARGET"
echo "surfer-wasm-deps: ok"
