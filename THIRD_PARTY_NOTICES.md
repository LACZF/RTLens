# Third-party notices

## Surfer waveform viewer runtime

The full RTLens VSIX ships a prebuilt copy of the
[Surfer](https://gitlab.com/surfer-project/surfer) waveform viewer web runtime
in the top-level `surfer/` directory. The lite VSIX (`rtlens-lite`) omits the
runtime and all Surfer-specific code; it contains only RTLens's own MIT-licensed
code.

- Project: Surfer - https://gitlab.com/surfer-project/surfer
- Copyright: (c) the Surfer project contributors
- License: European Union Public Licence v. 1.2 (EUPL-1.2)
- Full licence text: `licenses/EUPL-1.2.txt`, a verbatim copy of
  `vendor/surfer/LICENSE-EUPL-1.2.txt`

Vendored runtime files:

- `surfer/index.html`
- `surfer/surfer.js`
- `surfer/surfer_bg.wasm`
- `surfer/integration.js`
- `surfer/sw.js`
- `surfer/manifest.json`

These bytes are rebuilt from the pinned `vendor/surfer` source submodule with
`scripts/rebuild-surfer-wasm.sh` (`trunk build --release --features vscode`),
not extracted from a published VSIX. See `surfer/ASSET_PROVENANCE.txt` for the
exact source commit and build time, the SHA-256 hash of every file, the local
`index.html` edit (removal of a third-party analytics script and a missing
favicon link), and the rebuild instructions.

Corresponding source: the upstream Surfer source is vendored as the pinned git
submodule at `vendor/surfer`, commit
`753d9d41b0afb374d03273f7082e74b7b55205f7` (local patches on upstream
`c2d17a6457bba6204143f3c6f7fd3c58cf893837` changing the variable-name default
to `Local`, hierarchy style to `Tree`, focus highlight to `Background`, and
adding Ctrl multi-select, unified selection highlight, prefilled `&` computed
expressions, computed signal result width, computed signal source edge cleanup, drag-to-zoom selection, field-only highlight, slice naming, status-bar cursor delta display, expanded field rows keeping selection on repeat clicks,
and platform-warning cleanup;
full history, not shallow), https://gitlab.com/surfer-project/surfer.git.

RTLens's own TypeScript/JavaScript source code remains licensed under the **MIT**
license, as declared in `package.json`. The EUPL-1.2 applies only to the
vendored Surfer runtime files listed above, not to RTLens itself.
