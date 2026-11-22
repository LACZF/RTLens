/**
 * Which VSIX variant is running.
 *
 * RTLens ships twice from the same sources: the full build and a "lite" build
 * without the bundled Surfer waveform viewer. The extension host tells the
 * variants apart by extension id, and the build tool derives the lite manifest
 * from the one in `package.json`. Keeping the names and the Surfer surface in
 * one vscode-free module lets both sides - and the tests - use the same values.
 */

export const FULL_EXTENSION_NAME = 'rtlens';
export const LITE_EXTENSION_NAME = 'rtlens-lite';

export const SURFER_VIEW_TYPE = 'rtlens.surferWaveform';
export const SURFER_LANGUAGE_ID = 'wave-file';

/** The commands the full build registers for the Surfer viewer, in manifest order. */
export const SURFER_COMMAND_IDS = [
  'hdl.connectView.openSurferWaveform',
  'hdl.connectView.addSignalToSurfer',
  'hdl.connectView.toggleSurferMenu',
] as const;

/**
 * True when the extension id names the lite build.
 *
 * VS Code ids are `<publisher>.<name>`, but tests and older manifests can carry
 * the bare name, so only the last dot-separated segment is compared.
 */
export function isLiteExtensionId(id: string | undefined): boolean {
  if (!id) {
    return false;
  }
  const separator = id.lastIndexOf('.');
  const name = separator >= 0 ? id.slice(separator + 1) : id;
  return name === LITE_EXTENSION_NAME;
}
