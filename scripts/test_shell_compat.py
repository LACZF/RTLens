#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.8"
# dependencies = []
# exclude-newer = "2026-11-24T00:00:00Z"
# ///

# ─── How to run ───
# 1. No install needed: the test uses only the Python standard library.
# 2. Run it with plain Python:
#      python3 scripts/test_shell_compat.py
# 3. Or, if uv is installed:
#      uv run scripts/test_shell_compat.py
# ──────────────────

from __future__ import annotations

import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
REBUILD = REPO / "scripts" / "rebuild-surfer-wasm.sh"
CHECK = REPO / "scripts" / "check-surfer-wasm-deps.sh"
ASSETS = (
    "index.html",
    "surfer.js",
    "surfer_bg.wasm",
    "integration.js",
    "sw.js",
    "manifest.json",
)
HOST_TOOLS = (
    "python3",
    "sha256sum",
    "mktemp",
    "rm",
    "mkdir",
    "cp",
    "mv",
    "sed",
    "head",
    "date",
    "dirname",
    "grep",
)


def write_fake(path: Path, lines: list[str]) -> None:
    """Write a PATH-injected fake command implemented as a POSIX sh script."""
    path.write_text("#!/bin/sh\n" + "\n".join(lines) + "\n", encoding="utf-8")
    path.chmod(0o755)


class ShellCompatibilityTest(unittest.TestCase):
    """Exercise the real scripts under temp trees with fake toolchains."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.bin = self.tmp / "bin"
        self.real = self.tmp / "real"
        self.tmpdir = self.tmp / "tmp"
        for directory in (self.bin, self.real, self.tmpdir):
            directory.mkdir()
        for name in HOST_TOOLS:
            found = shutil.which(name)
            if found is None:
                raise unittest.SkipTest(f"required host command missing: {name}")
            (self.real / name).symlink_to(found)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def env(self) -> dict[str, str]:
        """Minimal environment: only fakes plus the whitelisted host tools."""
        return {
            "PATH": f"{self.bin}:{self.real}",
            "HOME": str(self.tmp / "home"),
            "TMPDIR": str(self.tmpdir),
            "LC_ALL": "C",
        }

    def run_script(self, script: Path) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["/bin/sh", str(script)],
            cwd=str(self.tmp),
            env=self.env(),
            capture_output=True,
            text=True,
        )

    def test_scripts_parse_with_sh_and_bash(self) -> None:
        for shell in ("/bin/sh", shutil.which("bash")):
            if shell is None:
                continue
            for script in (REBUILD, CHECK):
                result = subprocess.run(
                    [shell, "-n", str(script)], capture_output=True, text=True
                )
                self.assertEqual(
                    result.returncode,
                    0,
                    msg=f"{shell} -n rejected {script.name}: {result.stderr}",
                )

    def test_check_reports_missing_tools_without_installing(self) -> None:
        curl_marker = self.tmp / "curl-ran"
        rustup_marker = self.tmp / "rustup-ran"
        write_fake(self.bin / "curl", [f"echo ran > '{curl_marker}'", "exit 0"])
        write_fake(self.bin / "rustup", [f"echo ran > '{rustup_marker}'", "exit 0"])

        result = self.run_script(CHECK)

        self.assertNotEqual(result.returncode, 0, msg=result.stdout + result.stderr)
        self.assertIn("missing required command(s):", result.stderr)
        self.assertIn("skipping Surfer WASM rebuild", result.stderr)
        for command in ("cargo", "rustc", "trunk", "git"):
            self.assertIn(command, result.stderr)
        self.assertFalse(curl_marker.exists(), "toolchain downloader ran")
        self.assertFalse(rustup_marker.exists(), "toolchain installer ran")

    def test_check_accepts_complete_toolchain(self) -> None:
        for command in ("cargo", "rustc", "trunk", "git"):
            write_fake(self.bin / command, ["exit 0"])

        result = self.run_script(CHECK)

        self.assertEqual(result.returncode, 0, msg=result.stdout + result.stderr)
        self.assertIn("build environment ready", result.stdout)

    def make_rebuild_repo(self) -> tuple[Path, Path, str]:
        repo = self.tmp / "repo"
        (repo / "scripts").mkdir(parents=True)
        crate = repo / "vendor" / "surfer" / "surfer"
        crate.mkdir(parents=True)
        shutil.copy2(REBUILD, repo / "scripts" / REBUILD.name)
        original = (
            "<html>\n"
            '  <script data-wasm-opt="2"></script>\n'
            '  <script data-wasm-opt="z"></script>\n'
            "</html>\n"
        )
        index = crate / "index.html"
        index.write_text(original, encoding="utf-8")
        for name in ("cargo", "rustc"):
            write_fake(self.bin / name, ["exit 0"])
        write_fake(
            self.bin / "git",
            [
                'case "$*" in',
                "  *rev-parse*) echo 0123456789abcdef0123456789abcdef01234567 ;;",
                "  *) : ;;",
                "esac",
                "exit 0",
            ],
        )
        return repo, index, original

    def test_rebuild_restores_source_and_disables_wasm_opt_when_trunk_fails(self) -> None:
        repo, index, original = self.make_rebuild_repo()
        during = self.tmp / "index.during.html"
        write_fake(
            self.bin / "trunk",
            ["cp index.html \"" + str(during) + "\"", "exit 1"],
        )

        result = self.run_script(repo / "scripts" / REBUILD.name)

        self.assertNotEqual(result.returncode, 0, msg=result.stdout + result.stderr)
        observed = during.read_text(encoding="utf-8")
        self.assertIn('data-wasm-opt="0"', observed)
        self.assertNotIn('data-wasm-opt="2"', observed)
        self.assertNotIn('data-wasm-opt="z"', observed)
        self.assertEqual(index.read_text(encoding="utf-8"), original)

    def test_rebuild_writes_six_provenance_lines_and_restores_source(self) -> None:
        repo, index, original = self.make_rebuild_repo()
        write_fake(
            self.bin / "trunk",
            [
                "mkdir -p dist",
                "for f in index.html surfer.js surfer_bg.wasm integration.js sw.js manifest.json; do",
                '  printf "asset %s\\n" "$f" > "dist/$f"',
                "done",
                "exit 0",
            ],
        )

        result = self.run_script(repo / "scripts" / REBUILD.name)

        self.assertEqual(result.returncode, 0, msg=result.stdout + result.stderr)
        provenance = (repo / "surfer" / "ASSET_PROVENANCE.txt").read_text(
            encoding="utf-8"
        )
        rows = [
            line
            for line in provenance.splitlines()
            if re.match(r"^[0-9a-f]{64}  surfer/\S+$", line)
        ]
        self.assertEqual(len(rows), 6)
        self.assertEqual({row.split("  surfer/", 1)[1] for row in rows}, set(ASSETS))
        self.assertEqual(index.read_text(encoding="utf-8"), original)


if __name__ == "__main__":
    unittest.main()
