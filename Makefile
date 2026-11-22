# hdl-connect-view - compile, test and package the VS Code extension.
#
#   make            compile + test + package both variants:
#                     dist/<name>-<version>.vsix        (full, with Surfer)
#                     dist/rtlens-lite-<version>.vsix   (lite, no Surfer)
#   make help       every target, one line each
#
# Packaging needs the @vscode/vsce CLI. It is fetched on demand with npx, so
# there is nothing to install by hand and no devDependency is added for it. To
# use your own copy instead (offline builds, a pinned version):
#
#   make vsix VSCE=./node_modules/.bin/vsce
#
# The test suite runs before packaging on purpose: a vsix is a release, and
# shipping a red build is worse than a slow one.

# SHELL := /bin/bash
# One thing at a time. `compile` is a phony prerequisite of both `check` and
# `package`, so without this `make -j` could run tsc twice into the same out/.
.NOTPARALLEL:
.DEFAULT_GOAL := vsix

NAME      := $(shell node -p "require('./package.json').name")
VERSION   := $(shell node -p "require('./package.json').version")
DIST      := dist
VSIX      := $(DIST)/$(NAME)-$(VERSION).vsix
LITE_NAME := rtlens-lite
LITE_VSIX := $(DIST)/$(LITE_NAME)-$(VERSION).vsix
# build-lite.ts writes a transformed package.json + .vscodeignore here; vsce then
# packages from this directory so the tracked root manifest is never mutated.
STAGE     := $(DIST)/staging/$(LITE_NAME)
OUT       := out
STAMP     := node_modules/.deps-ok

# Prebuilt Surfer viewer runtime shipped in surfer/. Integrity is checked against
# the hashes recorded in surfer/ASSET_PROVENANCE.txt before packaging.
SURFER_ASSETS := index.html surfer.js surfer_bg.wasm integration.js sw.js manifest.json

NPM ?= npm
NODE ?= node
# Pinned to a major: a new major of vsce may add required flags.
# --ignore-scripts: vsce's postinstall pulls @vscode/vsce-sign, whose script
# aborts on platforms it does not ship (e.g. openharmony) and npx turns that
# into a silent failure. Only `vsce sign` needs that binary; package does not.
VSCE ?= npx --yes --ignore-scripts @vscode/vsce@4
# This extension is not published from a public repository, so there is no URL
# to put in package.json; and no LICENSE file exists yet (the manifest says
# MIT). Both are vsce warnings, not errors - drop this variable once a
# repository field and a LICENSE file are in place.
VSCE_PACKAGE_FLAGS ?= --allow-missing-repository --skip-license
CODE ?= code

.PHONY: help vsix package package-full package-lite vsix-verify install check compile test e2e contents contents-lite deps version clean distclean surfer-assets-check surfer-wasm

## vsix: compile, run the tests, package both variants, then verify them (default target)
vsix: check package vsix-verify
	@echo "packaged $(VSIX) ($$(du -h $(VSIX) | cut -f1))"
	@echo "packaged $(LITE_VSIX) ($$(du -h $(LITE_VSIX) | cut -f1))"

## package: build both the full and the lite vsix
package: package-full package-lite

## surfer-wasm: rebuild vendored Surfer WASM/runtime from vendor/surfer submodule
surfer-wasm:
	./scripts/rebuild-surfer-wasm.sh

## package-full: package the full extension (ships the Surfer runtime)
package-full: surfer-wasm compile surfer-assets-check
	@mkdir -p $(DIST)
	$(VSCE) package --no-dependencies --out $(VSIX) $(VSCE_PACKAGE_FLAGS)
	@test -f $(VSIX) || { echo "vsce reported success but $(VSIX) is missing"; exit 1; }

## package-lite: stage a Surfer-free tree, then package it as rtlens-lite
package-lite: compile
	@rm -rf $(STAGE)
	@mkdir -p $(STAGE)
	$(NODE) $(OUT)/tools/build-lite.js --source . --out $(STAGE)
	cd $(STAGE) && $(VSCE) package --no-dependencies --out $(abspath $(LITE_VSIX)) $(VSCE_PACKAGE_FLAGS)
	@test -f $(LITE_VSIX) || { echo "vsce reported success but $(LITE_VSIX) is missing"; exit 1; }

## vsix-verify: assert both vsix files contain (and omit) the expected Surfer files
vsix-verify: package
	@printf '%s\n' \
		'import json, os, sys, zipfile' \
		'' \
		'def fail(msg):' \
		'    print("vsix-verify: " + msg, file=sys.stderr)' \
		'    sys.exit(1)' \
		'' \
		'full, lite = sys.argv[1], sys.argv[2]' \
		'for path in (full, lite):' \
		'    if not os.path.isfile(path):' \
		'        fail("missing " + path)' \
		'' \
		'def load(path):' \
		'    with zipfile.ZipFile(path) as z:' \
		'        names = set(z.namelist())' \
		'        manifest = json.loads(z.read("extension/package.json").decode("utf-8"))' \
		'    return names, manifest' \
		'' \
		'full_names, full_manifest = load(full)' \
		'lite_names, lite_manifest = load(lite)' \
		'' \
		'if "extension/surfer/index.html" not in full_names:' \
		'    fail("full vsix is missing extension/surfer/index.html")' \
		'if "extension/surfer/surfer_bg.wasm" not in full_names:' \
		'    fail("full vsix is missing extension/surfer/surfer_bg.wasm")' \
		'if full_manifest.get("name") != "rtlens":' \
		'    fail("full manifest name is %r, expected rtlens" % full_manifest.get("name"))' \
		'' \
		'if any(n.startswith("extension/surfer/") for n in lite_names):' \
		'    fail("lite vsix still contains extension/surfer/ entries")' \
		'if "extension/out/vscode/surferPanel.js" in lite_names:' \
		'    fail("lite vsix still contains extension/out/vscode/surferPanel.js")' \
		'if lite_manifest.get("name") != "rtlens-lite":' \
		'    fail("lite manifest name is %r, expected rtlens-lite" % lite_manifest.get("name"))' \
		'if "scripts" in lite_manifest:' \
		'    fail("lite manifest still contains build scripts")' \
		'' \
		'lite_raw = json.dumps(lite_manifest)' \
		'for needle in ("wave-file", "rtlens.surferWaveform", "openSurferWaveform", "addSignalToSurfer", "toggleSurferMenu"):' \
		'    if needle in lite_raw:' \
		'        fail("lite manifest still references " + needle)' \
		'' \
		'print("vsix-verify: full and lite packages look correct")' \
		> $(DIST)/vsix-verify.py
	@python3 $(DIST)/vsix-verify.py $(VSIX) $(LITE_VSIX)

## install: install the built vsix into the local VS Code
install: vsix
	@command -v $(CODE) >/dev/null 2>&1 || { \
		echo "'$(CODE)' is not on PATH, so the extension cannot be installed."; \
		echo "Install the .vsix by hand: $(PWD)/$(VSIX)"; \
		exit 1; }
	$(CODE) --install-extension $(VSIX) --force

## check: compile, unit tests and the fixture end-to-end check
check: compile test e2e

## compile: tsc -p ./
compile: deps
	$(NPM) run compile

## test: unit tests (out/test)
test: compile
	$(NODE) --test $(OUT)/test/

## e2e: end-to-end check over test/fixtures
e2e: compile
	$(NODE) $(OUT)/tools/e2e.js

## contents: list the files that would go into the full vsix
contents: compile
	@# `vsce ls` takes none of the package flags, so it gets none of them.
	$(VSCE) ls

## contents-lite: list the files that would go into the lite vsix
contents-lite: compile
	@rm -rf $(STAGE)
	@mkdir -p $(STAGE)
	$(NODE) $(OUT)/tools/build-lite.js --source . --out $(STAGE)
	cd $(STAGE) && $(VSCE) ls

## surfer-assets-check: verify vendored surfer/ assets against ASSET_PROVENANCE.txt
surfer-assets-check:
	@set -e; for f in $(SURFER_ASSETS); do \
		file=surfer/$$f; \
		if [ ! -f "$$file" ]; then echo "surfer-assets-check: missing $$file"; exit 1; fi; \
		want=$$(grep -E "^[0-9a-f]{64}  surfer/$$f$$" surfer/ASSET_PROVENANCE.txt | cut -d' ' -f1); \
		if [ -z "$$want" ]; then echo "surfer-assets-check: no sha256 entry for $$file in surfer/ASSET_PROVENANCE.txt"; exit 1; fi; \
		got=$$(sha256sum "$$file" | cut -d' ' -f1); \
		if [ "$$got" != "$$want" ]; then \
			echo "surfer-assets-check: sha256 mismatch for $$file"; \
			echo "  expected $$want"; \
			echo "  actual   $$got"; \
			exit 1; \
		fi; \
	done; \
	echo "surfer-assets-check: all $(words $(SURFER_ASSETS)) vendored Surfer assets match surfer/ASSET_PROVENANCE.txt"

## deps: install node dependencies and Surfer WASM build dependencies
deps: $(STAMP)
	./scripts/setup-surfer-wasm-deps.sh
$(STAMP): package.json package-lock.json
	$(NPM) install --no-audit --no-fund
	@touch $@

## version: print the version that would be packaged
version:
	@echo $(VERSION)

## clean: remove the compiled output
clean:
	rm -rf $(OUT)

## distclean: clean plus the packaged vsix files
distclean: clean
	rm -rf $(DIST)

help:
	@echo 'hdl-connect-view $(VERSION) - targets:'
	@grep -E '^## ' $(MAKEFILE_LIST) \
		| sed -e 's/^## //' \
		| awk -F': ' '{ printf "  \033[36m%-13s\033[0m %s\n", $$1, $$2 }'
	@echo
	@echo '  vsix       -> $(VSIX)'
	@echo '  lite       -> $(LITE_VSIX)'
