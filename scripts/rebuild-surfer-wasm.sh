#!/bin/sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SURFER_CRATE="$ROOT/vendor/surfer/surfer"
DIST="$SURFER_CRATE/dist"
OUT="$ROOT/surfer"
PROVENANCE="$OUT/ASSET_PROVENANCE.txt"
# Space-separated on purpose: POSIX sh has no arrays. These fixed names contain
# no whitespace or glob characters, so an unquoted `for f in $ASSETS` is safe.
ASSETS="index.html surfer.js surfer_bg.wasm integration.js sw.js manifest.json"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "rebuild-surfer-wasm: required command '$1' not found." >&2
    echo "Install Rust toolchain + trunk + wasm target to rebuild Surfer WASM." >&2
    echo "Expected: cargo, rustc, trunk (and wasm32 target as configured by trunk)." >&2
    exit 1
  fi
}

require_cmd cargo
require_cmd rustc
require_cmd trunk
require_cmd python3
require_cmd sha256sum

if [ ! -d "$SURFER_CRATE" ]; then
  echo "rebuild-surfer-wasm: missing $SURFER_CRATE" >&2
  exit 1
fi

echo "rebuild-surfer-wasm: building Surfer WASM from vendor/surfer submodule..."
(
  cd "$SURFER_CRATE"
  git submodule update --init --recursive
  # wasm-opt may be unavailable in minimal environments; disable optimization to
  # keep builds reproducible. The shipped VSIX carries the built artifacts.
  INDEX_HTML="index.html"
  cp "$INDEX_HTML" "$INDEX_HTML.bak.wasmopt"
  # Restore the pristine source file no matter how this subshell exits.
  trap 'mv -f "$INDEX_HTML.bak.wasmopt" "$INDEX_HTML"' 0
  # BSD sed needs a backup suffix for in-place edits, so use Python instead.
  python3 - "$INDEX_HTML" <<'PY'
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    html = handle.read()
updated = html.replace('data-wasm-opt="2"', 'data-wasm-opt="0"')
updated = updated.replace('data-wasm-opt="z"', 'data-wasm-opt="0"')
with open(path, "w", encoding="utf-8") as handle:
    handle.write(updated)
PY
  trunk build --release --features vscode
  mv -f "$INDEX_HTML.bak.wasmopt" "$INDEX_HTML"
  trap - 0
)

for f in $ASSETS; do
  if [ ! -f "$DIST/$f" ]; then
    echo "rebuild-surfer-wasm: expected build output missing: $DIST/$f" >&2
    exit 1
  fi
done

mkdir -p "$OUT"
for f in $ASSETS; do
  cp "$DIST/$f" "$OUT/$f"
done

# RTLens webviews must be self-contained: remove third-party analytics and
# missing favicon reference from the built index.html.
python3 - "$OUT/index.html" <<'PY'
import sys
path = sys.argv[1]
html = open(path, encoding='utf-8').read()
old_goat = '''    <script data-goatcounter="https://surfer-project.goatcounter.com/count"\n        async src="//gc.zgo.at/count.js"></script>\n'''
old_favicon = '    <link rel="icon" href="favicon.ico" sizes="any">\n'
changed = False
if old_goat in html:
    html = html.replace(old_goat, '')
    changed = True
if old_favicon in html:
    html = html.replace(old_favicon, '')
    changed = True
# Also catch variants with different whitespace/quotes defensively.
import re
html2 = re.sub(r'\s*<script[^>]*data-goatcounter="https://surfer-project\.goatcounter\.com/count"[^>]*>\s*</script>\s*', '\n', html, flags=re.I|re.S)
html2 = re.sub(r'\s*<link[^>]*rel="icon"[^>]*href="favicon\.ico"[^>]*>\s*', '\n', html2, flags=re.I)
if html2 != html:
    html = html2
    changed = True
open(path, 'w', encoding='utf-8').write(html)
print('index.html sanitized' if changed else 'index.html no sanitizer changes needed')
PY

SUBMODULE_COMMIT="$(git -C "$ROOT/vendor/surfer" rev-parse HEAD)"
SUBMODULE_DIRTY=""
if [ -n "$(git -C "$ROOT/vendor/surfer" status --porcelain --untracked-files=no)" ]; then
  SUBMODULE_DIRTY=" (dirty worktree)"
fi
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# Version strings are informational only; still take the first line portably.
TRUNK_VER="$(trunk --version 2>&1 | head -n 1 || true)"
RUSTC_VER="$(rustc --version 2>&1 | head -n 1 || true)"

{
  echo "Surfer viewer runtime assets - provenance and integrity"
  echo "======================================================="
  echo
  echo "Built from submodule"
  echo "--------------------"
  echo "  Repository     : https://gitlab.com/surfer-project/surfer.git"
  echo "  Pinned commit  : ${SUBMODULE_COMMIT}${SUBMODULE_DIRTY}"
  echo "  Build command  : (cd vendor/surfer/surfer && trunk build --release --features vscode)"
  echo "  Built at (UTC) : ${BUILD_DATE}"
  echo "  trunk          : ${TRUNK_VER}"
  echo "  rustc          : ${RUSTC_VER}"
  echo "  Script         : scripts/rebuild-surfer-wasm.sh"
  echo
  echo "Notes"
  echo "-----"
  echo "These files are rebuilt from the pinned vendor/surfer submodule before packaging."
  echo "index.html is post-processed to remove third-party GoatCounter analytics and the"
  echo "missing favicon link so RTLens webviews remain self-contained."
  echo
  echo "Files and SHA-256 (sha256sum format, hashes of the shipped files)"
  echo "-----------------------------------------------------------------"
  for f in $ASSETS; do
    sha256sum "$OUT/$f" | sed "s|  $OUT/|  surfer/|"
  done
} > "$PROVENANCE"

echo "rebuild-surfer-wasm: updated $PROVENANCE"
echo "rebuild-surfer-wasm: done"
