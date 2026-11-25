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
#   python3 scripts/test_vsix_verify.py
# Or, if uv is installed (it reads the metadata above):
#   uv run scripts/test_vsix_verify.py
# ──────────────────

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import ModuleType
from typing import Dict, Optional, Tuple, Union

VERIFIER_PATH = Path(__file__).resolve().with_name("vsix-verify.py")
SUCCESS_LINE = "vsix-verify: full and lite packages look correct\n"

JsonValue = Union[None, bool, int, float, str, Dict[str, "JsonValue"]]
Manifest = Dict[str, JsonValue]


def load_verifier() -> ModuleType:
    """Import scripts/vsix-verify.py by path (the filename is not a module name)."""
    spec = importlib.util.spec_from_file_location("vsix_verify", VERIFIER_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load " + str(VERIFIER_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


VERIFIER = load_verifier()


def write_vsix(path: Path, entries: Dict[str, str], manifest: Manifest) -> None:
    """Write a synthetic VSIX archive with extension/package.json and extra entries."""
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("extension/package.json", json.dumps(manifest))
        for name, content in entries.items():
            archive.writestr(name, content)


def full_manifest(**overrides: JsonValue) -> Manifest:
    manifest: Manifest = {"name": "rtlens", "version": "1.0.0"}
    manifest.update(overrides)
    return manifest


def lite_manifest(**overrides: JsonValue) -> Manifest:
    manifest: Manifest = {"name": "rtlens-lite", "version": "1.0.0"}
    manifest.update(overrides)
    return manifest


class VerifyTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.full = self.dir / "rtlens-1.0.0.vsix"
        self.lite = self.dir / "rtlens-lite-1.0.0.vsix"
        self.write_full()
        self.write_lite()

    def write_full(
        self,
        entries: Optional[Dict[str, str]] = None,
        manifest: Optional[Manifest] = None,
    ) -> None:
        if entries is None:
            entries = {
                "extension/surfer/index.html": "<html></html>",
                "extension/surfer/surfer_bg.wasm": "wasm",
            }
        write_vsix(
            self.full,
            entries,
            full_manifest() if manifest is None else manifest,
        )

    def write_lite(
        self,
        entries: Optional[Dict[str, str]] = None,
        manifest: Optional[Manifest] = None,
    ) -> None:
        if entries is None:
            entries = {"extension/out/extension.js": "js"}
        write_vsix(
            self.lite,
            entries,
            lite_manifest() if manifest is None else manifest,
        )

    def run_verify(
        self,
        full: Optional[Path] = None,
        lite: Optional[Path] = None,
    ) -> Tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = VERIFIER.main(
                [
                    str(self.full if full is None else full),
                    str(self.lite if lite is None else lite),
                ]
            )
        return code, out.getvalue(), err.getvalue()

    def assert_pass(self) -> None:
        code, out, err = self.run_verify()
        self.assertEqual(code, 0)
        self.assertEqual(out, SUCCESS_LINE)
        self.assertEqual(err, "")

    def assert_fail(self, expected: str) -> None:
        code, out, err = self.run_verify()
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertEqual(err, "vsix-verify: " + expected + "\n")

    def assert_forbidden_needle(self, needle: str) -> None:
        self.write_lite(manifest=lite_manifest(custom=needle))
        self.assert_fail("lite manifest still references " + needle)

    def test_happy_path(self) -> None:
        self.assert_pass()

    def test_missing_full(self) -> None:
        self.full.unlink()
        code, out, err = self.run_verify()
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertEqual(err, "vsix-verify: missing " + str(self.full) + "\n")

    def test_missing_lite(self) -> None:
        self.lite.unlink()
        code, out, err = self.run_verify()
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertEqual(err, "vsix-verify: missing " + str(self.lite) + "\n")

    def test_full_missing_index(self) -> None:
        self.write_full(entries={"extension/surfer/surfer_bg.wasm": "wasm"})
        self.assert_fail("full vsix is missing extension/surfer/index.html")

    def test_full_missing_wasm(self) -> None:
        self.write_full(entries={"extension/surfer/index.html": "<html></html>"})
        self.assert_fail("full vsix is missing extension/surfer/surfer_bg.wasm")

    def test_full_wrong_name(self) -> None:
        self.write_full(manifest=full_manifest(name="rtlens-hd"))
        self.assert_fail("full manifest name is 'rtlens-hd', expected rtlens")

    def test_lite_with_surfer_entry(self) -> None:
        self.write_lite(
            entries={
                "extension/out/extension.js": "js",
                "extension/surfer/index.html": "<html></html>",
            }
        )
        self.assert_fail("lite vsix still contains extension/surfer/ entries")

    def test_lite_with_surfer_panel(self) -> None:
        self.write_lite(
            entries={
                "extension/out/extension.js": "js",
                "extension/out/vscode/surferPanel.js": "js",
            }
        )
        self.assert_fail(
            "lite vsix still contains extension/out/vscode/surferPanel.js"
        )

    def test_lite_wrong_name(self) -> None:
        self.write_lite(manifest=lite_manifest(name="rtlens"))
        self.assert_fail("lite manifest name is 'rtlens', expected rtlens-lite")

    def test_lite_with_scripts(self) -> None:
        self.write_lite(manifest=lite_manifest(scripts={"compile": "tsc -p ./"}))
        self.assert_fail("lite manifest still contains build scripts")

    def test_lite_references_wave_file(self) -> None:
        self.assert_forbidden_needle("wave-file")

    def test_lite_references_surfer_waveform(self) -> None:
        self.assert_forbidden_needle("rtlens.surferWaveform")

    def test_lite_references_open_surfer_waveform(self) -> None:
        self.assert_forbidden_needle("openSurferWaveform")

    def test_lite_references_add_signal_to_surfer(self) -> None:
        self.assert_forbidden_needle("addSignalToSurfer")

    def test_lite_references_toggle_surfer_menu(self) -> None:
        self.assert_forbidden_needle("toggleSurferMenu")


if __name__ == "__main__":
    unittest.main()
