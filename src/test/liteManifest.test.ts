/**
 * The lite manifest is derived from the real `package.json`, and the staging
 * tree keeps the Surfer runtime out of the lite package entirely.
 */
import { test, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { makeLiteManifest, stageLite } from '../tools/build-lite';
import {
  FULL_EXTENSION_NAME,
  LITE_EXTENSION_NAME,
  SURFER_COMMAND_IDS,
  SURFER_LANGUAGE_ID,
  SURFER_VIEW_TYPE,
} from '../core/variant';

const ROOT = path.resolve(__dirname, '..', '..');
const SURFER_COMMANDS = new Set<string>(SURFER_COMMAND_IDS);

interface ManifestCommand {
  readonly command: string;
}

interface Manifest {
  name: string;
  displayName: string;
  description: string;
  publisher: string;
  version: string;
  main: string;
  engines: unknown;
  activationEvents?: string[];
  scripts?: Record<string, string>;
  contributes: {
    languages?: { id: string }[];
    customEditors?: { viewType: string }[];
    grammars?: unknown;
    commands?: ManifestCommand[];
    menus?: Record<string, ManifestCommand[]>;
    keybindings?: unknown;
    configuration?: unknown;
    viewsContainers?: { activitybar?: { id: string }[] };
    views?: Record<string, unknown>;
  };
}

function readManifest(file: string): Manifest {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest;
}

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A minimal source tree with every entry the staging step copies. */
function writeSyntheticRoot(): string {
  const root = tempDir('rtlens-lite-src-');
  fs.mkdirSync(path.join(root, 'out', 'vscode'), { recursive: true });
  fs.mkdirSync(path.join(root, 'syntaxes'), { recursive: true });
  fs.mkdirSync(path.join(root, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(root, 'licenses'), { recursive: true });

  const manifest: Manifest = {
    name: FULL_EXTENSION_NAME,
    displayName: 'RTLens',
    description: 'Read RTL.',
    publisher: 'local',
    version: '1.2.3',
    main: './out/extension.js',
    engines: { vscode: '^1.81.0' },
    scripts: {
      'vscode:prepublish': 'npm run compile',
      compile: 'tsc -p ./',
    },
    activationEvents: ['onLanguage:verilog', `onLanguage:${SURFER_LANGUAGE_ID}`, `onCustomEditor:${SURFER_VIEW_TYPE}`],
    contributes: {
      languages: [{ id: 'verilog' }, { id: SURFER_LANGUAGE_ID }],
      customEditors: [{ viewType: SURFER_VIEW_TYPE }],
      commands: [
        { command: 'hdl.connectView.refreshIndex' },
        ...SURFER_COMMAND_IDS.map((command) => ({ command })),
      ],
      menus: {
        commandPalette: SURFER_COMMAND_IDS.map((command) => ({ command })),
        'view/title': [{ command: 'hdl.connectView.refreshIndex' }],
      },
      viewsContainers: { activitybar: [{ id: FULL_EXTENSION_NAME }] },
      views: { [FULL_EXTENSION_NAME]: [{ id: 'hdl.composition' }] },
    },
  };

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(root, '.vscodeignore'), '# root ignore\nout/test/**\n');
  fs.writeFileSync(
    path.join(root, 'README.md'),
    'before\n<!-- lite:remove -->\nlite-only text\n<!-- /lite:remove -->\nafter\n',
  );
  fs.writeFileSync(path.join(root, 'language-configuration.json'), '{}\n');
  fs.writeFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'notices\n');
  fs.writeFileSync(path.join(root, 'out', 'extension.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(root, 'out', 'vscode', 'surferPanel.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(root, 'out', 'vscode', 'surferPanel.js.map'), '{}\n');
  fs.writeFileSync(path.join(root, 'syntaxes', 'verilog.tmLanguage.json'), '{}\n');
  fs.writeFileSync(path.join(root, 'resources', 'icon.svg'), '<svg/>\n');
  fs.writeFileSync(path.join(root, 'licenses', 'MIT.txt'), 'mit\n');
  return root;
}

test('the lite manifest drops every Surfer contribution from the real package.json', () => {
  const source = readManifest(path.join(ROOT, 'package.json'));
  const before = JSON.stringify(source);
  const lite = makeLiteManifest(source);

  assert.notEqual(lite, source, 'the transform returns a clone');
  assert.equal(JSON.stringify(source), before, 'the source manifest is not mutated');

  assert.equal(lite.name, LITE_EXTENSION_NAME);
  assert.equal(lite.displayName, 'RTLens Lite');
  assert.match(lite.description, /Surfer waveform viewer omitted\./);
  assert.ok(source.scripts?.['vscode:prepublish'], 'the source manifest has a prepublish script');
  assert.equal(lite.scripts, undefined, 'the lite manifest drops build-only scripts');

  const events = lite.activationEvents ?? [];
  assert.ok(!events.includes(`onLanguage:${SURFER_LANGUAGE_ID}`));
  assert.ok(!events.includes(`onCustomEditor:${SURFER_VIEW_TYPE}`));
  assert.ok(events.includes('onLanguage:verilog'));
  assert.ok(events.includes('onLanguage:systemverilog'));

  const sourceLanguages = (source.contributes.languages ?? []).map((entry) => entry.id);
  const liteLanguages = (lite.contributes.languages ?? []).map((entry) => entry.id);
  assert.deepEqual(
    liteLanguages,
    sourceLanguages.filter((id) => id !== SURFER_LANGUAGE_ID),
  );
  assert.ok(!liteLanguages.includes(SURFER_LANGUAGE_ID));
  assert.ok(!('customEditors' in lite.contributes));

  const sourceCommands = (source.contributes.commands ?? []).map((entry) => entry.command);
  const expectedCommands = sourceCommands.filter((id) => !SURFER_COMMANDS.has(id));
  assert.deepEqual(
    (lite.contributes.commands ?? []).map((entry) => entry.command),
    expectedCommands,
  );
  assert.ok(!expectedCommands.some((id) => /surfer/i.test(id)));

  for (const [group, entries] of Object.entries(source.contributes.menus ?? {})) {
    const kept = entries.filter((entry) => !SURFER_COMMANDS.has(entry.command));
    if (kept.length === 0) {
      assert.ok(!(group in (lite.contributes.menus ?? {})), `empty menu group ${group} is dropped`);
    } else {
      assert.deepEqual(lite.contributes.menus?.[group], kept);
    }
  }
  for (const entries of Object.values(lite.contributes.menus ?? {})) {
    assert.ok(entries.length > 0);
    assert.ok(entries.every((entry) => !/surfer/i.test(entry.command)));
  }

  assert.deepEqual(
    lite.contributes.viewsContainers?.activitybar?.map((entry) => entry.id),
    (source.contributes.viewsContainers?.activitybar ?? []).map((entry) =>
      entry.id === FULL_EXTENSION_NAME ? LITE_EXTENSION_NAME : entry.id,
    ),
  );
  assert.deepEqual(
    Object.keys(lite.contributes.views ?? {}),
    Object.keys(source.contributes.views ?? {}).map((key) =>
      key === FULL_EXTENSION_NAME ? LITE_EXTENSION_NAME : key,
    ),
  );
  assert.deepEqual(
    lite.contributes.views?.[LITE_EXTENSION_NAME],
    source.contributes.views?.[FULL_EXTENSION_NAME],
  );

  assert.equal(lite.publisher, source.publisher);
  assert.equal(lite.version, source.version);
  assert.equal(lite.main, source.main);
  assert.deepEqual(lite.engines, source.engines);
  assert.deepEqual(lite.contributes.grammars, source.contributes.grammars);
  assert.deepEqual(lite.contributes.keybindings, source.contributes.keybindings);
  assert.deepEqual(lite.contributes.configuration, source.contributes.configuration);
});

test('staging copies only the lite runtime and never the Surfer assets', () => {
  const root = writeSyntheticRoot();
  const out = tempDir('rtlens-lite-out-');
  const sourceBefore = fs.readFileSync(path.join(root, 'package.json'), 'utf8');

  stageLite(root, out);

  assert.equal(
    fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
    sourceBefore,
    'staging does not mutate the source manifest',
  );

  const staged = readManifest(path.join(out, 'package.json'));
  assert.equal(staged.name, LITE_EXTENSION_NAME);
  assert.equal(staged.scripts, undefined, 'staging drops build-only scripts');
  assert.equal(fs.existsSync(path.join(out, 'surfer')), false);
  assert.equal(fs.existsSync(path.join(out, 'out/vscode/surferPanel.js')), false);
  assert.equal(fs.existsSync(path.join(out, 'out/vscode/surferPanel.js.map')), false);
  assert.equal(fs.existsSync(path.join(out, 'out/extension.js')), true);
  assert.equal(fs.existsSync(path.join(out, 'language-configuration.json')), true);
  assert.equal(fs.existsSync(path.join(out, 'syntaxes/verilog.tmLanguage.json')), true);
  assert.equal(fs.existsSync(path.join(out, 'resources/icon.svg')), true);
  assert.equal(fs.existsSync(path.join(out, 'licenses/MIT.txt')), true);
  assert.equal(fs.existsSync(path.join(out, 'THIRD_PARTY_NOTICES.md')), true);

  const ignore = fs.readFileSync(path.join(out, '.vscodeignore'), 'utf8');
  assert.ok(ignore.includes('# root ignore'));
  assert.ok(ignore.includes('out/test/**'));
  assert.ok(ignore.includes('surfer/**'));
  assert.ok(ignore.includes('out/vscode/surferPanel.js'));
  assert.ok(ignore.includes('out/vscode/surferPanel.js.map'));

  assert.equal(fs.readFileSync(path.join(out, 'README.md'), 'utf8'), 'before\nafter\n');
});

test('staging fails loudly on the wrong source name or a surviving Surfer command', () => {
  const wrongName = writeSyntheticRoot();
  const wrongManifest = readManifest(path.join(wrongName, 'package.json'));
  wrongManifest.name = 'someone-else';
  fs.writeFileSync(path.join(wrongName, 'package.json'), JSON.stringify(wrongManifest));
  assert.throws(() => stageLite(wrongName, tempDir('rtlens-lite-out-')), /expects package name/);

  const surviving = writeSyntheticRoot();
  const survivingManifest = readManifest(path.join(surviving, 'package.json'));
  survivingManifest.contributes.commands = [
    ...(survivingManifest.contributes.commands ?? []),
    { command: 'hdl.connectView.surferExtra' },
  ];
  fs.writeFileSync(path.join(surviving, 'package.json'), JSON.stringify(survivingManifest));
  assert.throws(() => stageLite(surviving, tempDir('rtlens-lite-out-')), /Surfer command/);
});
