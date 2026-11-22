/**
 * Build the lite VSIX variant.
 *
 * Both variants share one `package.json`. This transform derives the lite
 * manifest from it so a setting, command, grammar or keybinding can never be
 * added to the full build and forgotten in the lite one. Surfer is the only
 * feature removed: its language, custom editor, commands, menus and runtime
 * files do not ship in the lite package.
 *
 * The CLI is `node out/tools/build-lite.js --source <root> --out <stagingDir>`.
 * It writes a staging directory, it never mutates the tracked manifest.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  FULL_EXTENSION_NAME,
  LITE_EXTENSION_NAME,
  SURFER_COMMAND_IDS,
  SURFER_LANGUAGE_ID,
  SURFER_VIEW_TYPE,
} from '../core/variant';

type JsonObject = Record<string, unknown>;

const LITE_DISPLAY_NAME = 'RTLens Lite';
const LITE_DESCRIPTION_SUFFIX = 'Surfer waveform viewer omitted.';
const LITE_IGNORE_ENTRIES = ['surfer/**', 'out/vscode/surferPanel.js', 'out/vscode/surferPanel.js.map'];
const LITE_STAGED_ENTRIES = [
  'out',
  'language-configuration.json',
  'syntaxes',
  'resources',
  'README.md',
  'THIRD_PARTY_NOTICES.md',
  'licenses',
];
// Markers are inline in table rows and numbered lists, so remove the whole
// lines they occupy; otherwise the lite README would keep empty `|  |` rows or
// an empty `6.` step.
const LITE_README_BLOCK = /^[^\r\n]*<!--\s*lite:remove\s*-->[\s\S]*?<!--\s*\/lite:remove\s*-->[^\r\n]*(?:\r?\n)?/gm;
const SURFER_COMMAND_SET: ReadonlySet<string> = new Set(SURFER_COMMAND_IDS);

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectAt(parent: JsonObject, key: string): JsonObject | undefined {
  const value = parent[key];
  return isObject(value) ? value : undefined;
}

function arrayAt(parent: JsonObject, key: string): unknown[] | undefined {
  const value = parent[key];
  return Array.isArray(value) ? value : undefined;
}

function commandIdOf(value: unknown): string | undefined {
  return isObject(value) && typeof value.command === 'string' ? value.command : undefined;
}

function isSurferCommand(id: string): boolean {
  return SURFER_COMMAND_SET.has(id);
}

function cloneJson<T extends object>(value: T): JsonObject {
  return JSON.parse(JSON.stringify(value));
}

function removeSurferActivationEvents(manifest: JsonObject): void {
  const events = arrayAt(manifest, 'activationEvents');
  if (!events) {
    return;
  }
  const surferEvents = new Set([`onLanguage:${SURFER_LANGUAGE_ID}`, `onCustomEditor:${SURFER_VIEW_TYPE}`]);
  manifest.activationEvents = events.filter((event) => typeof event !== 'string' || !surferEvents.has(event));
}

function removeSurferContributions(contributes: JsonObject): void {
  const languages = arrayAt(contributes, 'languages');
  if (languages) {
    contributes.languages = languages.filter(
      (entry) => !(isObject(entry) && entry.id === SURFER_LANGUAGE_ID),
    );
  }

  delete contributes.customEditors;

  const commands = arrayAt(contributes, 'commands');
  if (commands) {
    contributes.commands = commands.filter((entry) => {
      const id = commandIdOf(entry);
      return id === undefined || !isSurferCommand(id);
    });
  }

  const menus = objectAt(contributes, 'menus');
  if (menus) {
    for (const [group, entries] of Object.entries(menus)) {
      if (!Array.isArray(entries)) {
        continue;
      }
      const kept = entries.filter((entry) => {
        const id = commandIdOf(entry);
        return id === undefined || !isSurferCommand(id);
      });
      if (kept.length > 0) {
        menus[group] = kept;
      } else {
        delete menus[group];
      }
    }
  }
}

function renameContainers(contributes: JsonObject): void {
  const containers = objectAt(contributes, 'viewsContainers');
  const activitybar = containers ? arrayAt(containers, 'activitybar') : undefined;
  for (const entry of activitybar ?? []) {
    if (isObject(entry) && entry.id === FULL_EXTENSION_NAME) {
      entry.id = LITE_EXTENSION_NAME;
    }
  }

  const views = objectAt(contributes, 'views');
  if (views && Object.prototype.hasOwnProperty.call(views, FULL_EXTENSION_NAME)) {
    const group = views[FULL_EXTENSION_NAME];
    delete views[FULL_EXTENSION_NAME];
    views[LITE_EXTENSION_NAME] = group;
  }
}

/**
 * Derive the lite manifest from the full one.
 *
 * Deep-clones the input, so the caller's object (the real `package.json` when
 * the build runs) is never touched.
 */
export function makeLiteManifest<T extends object>(pkg: T): T {
  const manifest = cloneJson(pkg);

  manifest.name = LITE_EXTENSION_NAME;
  manifest.displayName = LITE_DISPLAY_NAME;
  if (typeof manifest.description === 'string') {
    manifest.description = `${manifest.description.replace(/\s+$/, '')} ${LITE_DESCRIPTION_SUFFIX}`;
  }

  // The staged tree holds compiled output, not the TypeScript sources. Leaving
  // `vscode:prepublish` here makes `vsce package` run `tsc -p ./` with no
  // tsconfig.json and fail before it can write the lite vsix.
  delete manifest.scripts;

  removeSurferActivationEvents(manifest);

  const contributes = objectAt(manifest, 'contributes');
  if (contributes) {
    removeSurferContributions(contributes);
    renameContainers(contributes);
  }

  return manifest as T;
}

/** A command id that should have been removed but survived the transform. */
function survivingSurferCommands(manifest: JsonObject): string[] {
  const contributes = objectAt(manifest, 'contributes');
  if (!contributes) {
    return [];
  }
  const ids = (arrayAt(contributes, 'commands') ?? [])
    .map(commandIdOf)
    .filter((id): id is string => id !== undefined && /surfer/i.test(id));

  const menus = objectAt(contributes, 'menus');
  for (const entries of Object.values(menus ?? {})) {
    if (!Array.isArray(entries)) {
      continue;
    }
    for (const entry of entries) {
      const id = commandIdOf(entry);
      if (id !== undefined && /surfer/i.test(id)) {
        ids.push(id);
      }
    }
  }
  return ids;
}

function stripLiteReadme(file: string): void {
  if (!fs.existsSync(file)) {
    return;
  }
  const text = fs.readFileSync(file, 'utf8');
  const stripped = text.replace(LITE_README_BLOCK, '');
  if (stripped !== text) {
    fs.writeFileSync(file, stripped);
  }
}

function readRootIgnore(sourceRoot: string): string {
  const file = path.join(sourceRoot, '.vscodeignore');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/**
 * Write the lite package into `outDir`, replacing whatever was there.
 *
 * Copies only what the lite runtime needs, generates the `.vscodeignore` (so
 * the Surfer runtime can never be picked up even if `out/` carried it), and
 * strips README blocks marked `<!-- lite:remove -->`.
 */
export function stageLite(sourceRoot: string, outDir: string): void {
  const sourcePackagePath = path.join(sourceRoot, 'package.json');
  const sourcePackage = JSON.parse(fs.readFileSync(sourcePackagePath, 'utf8')) as JsonObject;
  if (sourcePackage.name !== FULL_EXTENSION_NAME) {
    throw new Error(
      `lite build expects package name "${FULL_EXTENSION_NAME}", found ${JSON.stringify(sourcePackage.name)}`,
    );
  }

  const manifest = makeLiteManifest(sourcePackage);
  const surviving = survivingSurferCommands(manifest);
  if (surviving.length > 0) {
    throw new Error(`lite manifest still contributes Surfer command(s): ${surviving.join(', ')}`);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  fs.writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  for (const entry of LITE_STAGED_ENTRIES) {
    fs.cpSync(path.join(sourceRoot, entry), path.join(outDir, entry), { recursive: true });
  }

  const ignore = [readRootIgnore(sourceRoot).replace(/\s+$/, ''), ...LITE_IGNORE_ENTRIES]
    .filter((entry) => entry.length > 0)
    .join('\n');
  fs.writeFileSync(path.join(outDir, '.vscodeignore'), `${ignore}\n`);

  for (const relative of ['out/vscode/surferPanel.js', 'out/vscode/surferPanel.js.map']) {
    fs.rmSync(path.join(outDir, relative), { force: true });
  }

  stripLiteReadme(path.join(outDir, 'README.md'));
}

function argumentValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function main(): void {
  const source = argumentValue('--source');
  const out = argumentValue('--out');
  if (!source || !out) {
    throw new Error('usage: node out/tools/build-lite.js --source <root> --out <stagingDir>');
  }
  stageLite(path.resolve(source), path.resolve(out));
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`build-lite failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
