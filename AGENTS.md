# AGENTS.md

VS Code extension **RTLens** (`package.json` name `rtlens`): Verilog/SystemVerilog reading aid — syntax highlighting, go-to-definition, connectivity webview, composition tree, wrapper generation. No bundler, no linter, no CI.

## Commands

- `make` (default) = deps → `tsc` → unit tests → e2e → `vsce package` (full) → `build-lite` + `vsce package` (lite) → `vsix-verify` → `dist/rtlens-0.1.6.vsix` **and** `dist/rtlens-lite-0.1.6.vsix`. `make check` stops before packaging; `make contents` / `make contents-lite` list each vsix's files; `make vsix-verify` checks both archives; `make help`.
- `make surfer-assets-check` verifies the six vendored runtime files against `surfer/ASSET_PROVENANCE.txt`.
- `npm run compile` = `tsc -p ./` (emits CommonJS to `out/`).
- `npm test` = compile **then** `node --test out/test/`. `npm run check` = compile then `node out/tools/e2e.js`.
- **Tests run compiled JS in `out/`, not `src/`.** After editing, recompile. `npm test`/`make test` do it; a bare `node --test out/test/` does not.
- Single test: `npx tsc -p ./ && node --test out/test/parser.test.js` (or `node --test --test-name-pattern="..." out/test/`).
- No ESLint/Prettier/EditorConfig. Do not add or assume one.
- `vsce` is not a devDependency: Makefile uses `npx --yes --ignore-scripts @vscode/vsce@4`; `npm run package` uses a bare `vsce`. `--ignore-scripts` skips vsce's `@vscode/vsce-sign` postinstall, which exits 1 on platforms it does not ship (e.g. openharmony) and makes npx fail silently; `vsce package` does not need that binary.

## Layout

- `src/extension.ts` → `out/extension.js` (`package.json` `main`). Activation + provider wiring.
- `src/core/*` — vscode-free pure logic (lexer, parser, resolve, index, hierarchy, graph, generator, nets, problems...). Plain-Node unit-testable.
- `src/vscode/*` — host layer, imports `vscode`: `indexService.ts` (workspace index singleton), `graphPanel.ts` (connectivity webview), `generate.ts` (wrapper: modes `auto`/`flatten`/`compose`/`stub`), `providers.ts`, `views.ts`, `config.ts`, `semantic.ts`.
- `src/vscode/surferPanel.ts` — Surfer webview host: asset rewrite, setup hooks, message protocol, signal injection.
- `src/test/*.test.ts` → `out/test/`. `src/tools/{e2e,dump,scalePerf}.ts` → `out/tools/` (dev-only, excluded from vsix). Fixtures in `test/fixtures/{lib,tb}`.
- `src/core/variant.ts` — full-vs-lite decision from `context.extension.id` (`local.rtlens-lite` = lite). `src/tools/build-lite.ts` → `out/tools/build-lite.js` — writes the staged lite tree (transformed `package.json` + `.vscodeignore`, build scripts stripped).
- `dist/staging/rtlens-lite/` — throwaway staging tree that `package-lite` packages from; never tracked and safe to delete.
- `surfer/` — vendored prebuilt Surfer runtime shipped in the full VSIX; provenance in `ASSET_PROVENANCE.txt`.
- `vendor/surfer` — pinned source submodule, excluded from VSIX.
- `THIRD_PARTY_NOTICES.md` + `licenses/EUPL-1.2.txt` — third-party license notice and EUPL-1.2 text for the vendored runtime.
- `DESIGN.md` (Chinese) is the authoritative design doc **and** test/mutation log. After a behavior change, update its test counts (≈ line 906) and mutation-testing notes.

## Gotchas

- `src/core/parser.py` is a **decoy**: TypeScript source with a `.py` extension, tracked but never imported and never compiled (`tsconfig` includes only `src/**/*.ts`). The real parser is `parser.ts`. Do not edit the `.py`.
- `src/vscode/graphPanel.ts` embeds the entire webview bundle in `export const SCRIPT = String.raw\`` (≈ lines 395–1402). A backtick inside it terminates the template. There is no `media/` directory.
- `tsconfig` strict flags `noUnusedLocals`/`noUnusedParameters`/`noImplicitReturns`/`noFallthroughCasesInSwitch` turn unused locals/params into hard compile errors.
- VS Code renders the activity-bar container icon `resources/icon.svg` as a **monochrome alpha mask** (only alpha matters, colored with the Activity Bar foreground): transparent background + `currentColor` glyph only. A filled background rect degrades it to a solid "whiteboard". `resources/icon.png` is the separate marketplace icon; the two are unrelated.
- vsce v4 treats a README relative link to a `.vscodeignore`-excluded file (e.g. `DESIGN.md`) as an **error** when there is no repository URL, failing `make`. Makefile already passes `--allow-missing-repository --skip-license` (no repo URL, no LICENSE file). `README.md` is intentionally shipped in the vsix and is vsce's marketplace page.
- Config section is `hdl.connectView.*` even though the package/extension is `rtlens` (legacy `hdl-connect-view` name lingers in Makefile help text and the package-name heredoc).
- Surfer runtime assets are rebuilt from the pinned `vendor/surfer` commit `956ea3c9b4fd89b06b7270df64447c30b0e6c526` with Rust + trunk via `scripts/rebuild-surfer-wasm.sh` (wasm-pack is not required); local patches on upstream `c2d17a6457bba6204143f3c6f7fd3c58cf893837` include variable-name default `Local`, hierarchy style `Tree`, focus highlight `Background`, Ctrl multi-select, unified selection highlight for every selected signal name and background, prefilled `&` computed expressions, field-only highlight, slice naming and platform-warning cleanup. Keep `surfer/ASSET_PROVENANCE.txt` in sync whenever assets change.
- The vendored `surfer/index.html` must stay self-contained: the goatcounter script and broken favicon link were intentionally removed; do not reintroduce CDN URLs.
- `vendor/**` and `.gitmodules` are excluded from packaging; `surfer/**` must remain included.

## Conventions

- Tests use `node:test`. Pure `src/core` tests do not import `vscode`. Tests touching `src/vscode` go through `src/test/vscodeStub.ts`: it intercepts `'vscode'` via a `Module._load` hook and then dynamically imports the real module (see `graphpanel.test.ts`, `webview.test.ts` — the latter runs the real `SCRIPT` in a stub DOM via `new Function`, not a copy).
- `config.test.ts` and `ranges.test.ts` are deliberate guards: `config.test.ts` cross-checks that every `HdlConfig` field is read and every `package.json` setting is consumed (no dead settings); do not weaken them.
- Parser is failure-tolerant by design (never throws, skips unknown tokens). Do not add throwing validation. Webview assets must stay self-contained (no CDN).
- Surfer submodule changes: when a fix belongs to Surfer itself (config defaults, `libsurfer`, Surfer docs/runtime source), edit and commit it inside `vendor/surfer` following Surfer's own architecture and design. The parent repo then updates only the gitlink and pinned-hash references; do not duplicate the same implementation in RTLens host code or the prebuilt `surfer/` assets.
- e2e prints `ALL CHECKS PASSED`; a red e2e should block packaging.
