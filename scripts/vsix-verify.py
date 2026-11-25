#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.8"
# dependencies = []
#
# [tool.uv]
# exclude-newer = "2026-01-01T00:00:00Z"
# ///

# ─── How to run ───
# Standard library only; plain python3 is enough:
#   python3 scripts/vsix-verify.py <full.vsix> <lite.vsix>
# Or, if uv is installed (it reads the metadata above):
#   uv run scripts/vsix-verify.py <full.vsix> <lite.vsix>
# ──────────────────

from __future__ import annotations

import json
import os
import sys
import zipfile
from typing import Dict, List, Sequence, Set, Tuple, Union

# Needles that must not survive into the lite manifest (Surfer is removed there).
FORBIDDEN_LITE_NEEDLES: Tuple[str, ...] = (
    "wave-file",
    "rtlens.surferWaveform",
    "openSurferWaveform",
    "addSignalToSurfer",
    "toggleSurferMenu",
)

JsonValue = Union[None, bool, int, float, str, List["JsonValue"], Dict[str, "JsonValue"]]
Manifest = Dict[str, JsonValue]
Package = Tuple[Set[str], Manifest]


class VerificationError(Exception):
    """A vsix package failed a content assertion."""


def load_vsix(path: str) -> Package:
    """Return the archive entry names and decoded extension/package.json."""
    with zipfile.ZipFile(path) as archive:
        names = set(archive.namelist())
        manifest: Manifest = json.loads(
            archive.read("extension/package.json").decode("utf-8")
        )
    return names, manifest


def verify(full: str, lite: str) -> None:
    """Raise VerificationError on the first failed assertion."""
    for path in (full, lite):
        if not os.path.isfile(path):
            raise VerificationError("missing " + path)

    full_names, full_manifest = load_vsix(full)
    lite_names, lite_manifest = load_vsix(lite)

    if "extension/surfer/index.html" not in full_names:
        raise VerificationError("full vsix is missing extension/surfer/index.html")
    if "extension/surfer/surfer_bg.wasm" not in full_names:
        raise VerificationError("full vsix is missing extension/surfer/surfer_bg.wasm")
    if full_manifest.get("name") != "rtlens":
        raise VerificationError(
            "full manifest name is %r, expected rtlens" % full_manifest.get("name")
        )

    if any(name.startswith("extension/surfer/") for name in lite_names):
        raise VerificationError("lite vsix still contains extension/surfer/ entries")
    if "extension/out/vscode/surferPanel.js" in lite_names:
        raise VerificationError(
            "lite vsix still contains extension/out/vscode/surferPanel.js"
        )
    if lite_manifest.get("name") != "rtlens-lite":
        raise VerificationError(
            "lite manifest name is %r, expected rtlens-lite" % lite_manifest.get("name")
        )
    if "scripts" in lite_manifest:
        raise VerificationError("lite manifest still contains build scripts")

    lite_raw = json.dumps(lite_manifest)
    for needle in FORBIDDEN_LITE_NEEDLES:
        if needle in lite_raw:
            raise VerificationError("lite manifest still references " + needle)


def main(argv: Sequence[str]) -> int:
    """Run the verification and return the process exit code."""
    try:
        verify(argv[0], argv[1])
    except VerificationError as exc:
        print("vsix-verify: " + str(exc), file=sys.stderr)
        return 1
    print("vsix-verify: full and lite packages look correct")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
