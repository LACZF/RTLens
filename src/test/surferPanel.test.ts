/**
 * The host half of the Surfer waveform viewer: the panel registry, the HTML
 * rewrite that points the bundled assets at webview URIs, and the message
 * bridge between the WASM app and VS Code.
 *
 * The panel is not implemented yet; these tests pin the contract a later
 * implementation has to satisfy.
 */
import { test, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Module } from 'node:module';

import { vscode } from './vscodeStub';

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscode : originalLoad(request, ...rest);
};

const SURFER_MODULE = '../vscode/surferPanel';
const FIXTURE_HTML = '/tmp/opencode/vsix/extracted/extension/surfer/index.html';
const FALLBACK_HTML = [
  '<!DOCTYPE html>',
  '<html>',
  '<head>',
  '<link rel="manifest" href="manifest.json">',
  '<script type="module">',
  "import init from '/surfer.js';",
  "await init({module_or_path: '/surfer_bg.wasm'});",
  '/*SURFER_SETUP_HOOKS*/',
  '</script>',
  '<script src="integration.js"></script>',
  "<script>navigator.serviceWorker.register('sw.js');</script>",
  '</head>',
  '<body></body>',
  '</html>',
].join('\n');

function htmlTemplate(): string {
  return fs.existsSync(FIXTURE_HTML) ? fs.readFileSync(FIXTURE_HTML, 'utf8') : FALLBACK_HTML;
}

const TEMPLATE = htmlTemplate();
const EXT_URI = vscode.Uri.file('/ext');
const WAVE_URI = vscode.Uri.file('/ws/wave.vcd');

interface StubWebview {
  html: string;
  options: {
    enableScripts?: boolean;
    retainContextWhenHidden?: boolean;
    localResourceRoots?: { path: string; fsPath: string }[];
  };
  cspSource: string;
  asWebviewUri(uri: { path: string }): { toString(): string };
  postMessage(message: unknown): Promise<void>;
  __uriRequests: { path: string }[];
}

interface StubPanel {
  webview: StubWebview;
  __posted: { command?: string; message?: unknown; [key: string]: unknown }[];
  __send(message: unknown): Promise<void>;
  __reveals: number;
}

interface SurferPanelInstance {
  reveal(): void;
  dispose(): void;
  handleMessage(msg: unknown): Promise<void>;
}

interface SurferPanelStatics {
  show(extensionUri: unknown, fileUri: unknown): SurferPanelInstance;
  active(): SurferPanelInstance | undefined;
  addSignal(path: string[], name: string): boolean;
  disposeAll(): void;
}

interface MessageContext {
  webview: StubWebview;
  fileUri: unknown;
  extensionUri: unknown;
  log: (line: string) => void;
  state: { pendingInject?: string };
}

interface SurferModule {
  SurferPanel: SurferPanelStatics;
  buildHtml(template: string, webview: StubWebview, extensionUri: unknown): string;
  buildAddSignalMessage(path: string[], name: string): unknown;
  handleSurferMessage(msg: unknown, ctx: MessageContext): Promise<void>;
}

let cached: SurferModule | undefined;

async function load(): Promise<SurferModule> {
  if (cached) {
    return cached;
  }
  const loaded: SurferModule = await import(SURFER_MODULE);
  cached = loaded;
  return loaded;
}

function webviews(): StubPanel[] {
  return (vscode as unknown as { __webviews?: StubPanel[] }).__webviews ?? [];
}

function lastPanel(): StubPanel {
  const panels = webviews();
  const panel = panels[panels.length - 1];
  assert.ok(panel, 'a webview panel was created');
  return panel;
}

function resetStub(): void {
  vscode.__webviews = [];
  vscode.__fsFiles = new Map<string, Uint8Array>();
  vscode.__fsWrites = [];
  vscode.__openDialogResult = undefined;
  vscode.__saveDialogResult = undefined;
  vscode.__fsFiles.set(
    vscode.Uri.joinPath(EXT_URI, 'surfer', 'index.html').fsPath,
    new TextEncoder().encode(TEMPLATE),
  );
}

async function showPanel(): Promise<{ mod: SurferModule; panel: StubPanel }> {
  resetStub();
  const mod = await load();
  mod.SurferPanel.show(EXT_URI, WAVE_URI);
  return { mod, panel: lastPanel() };
}

function contextFor(panel: StubPanel, fileUri: unknown): MessageContext {
  return {
    webview: panel.webview,
    fileUri,
    extensionUri: EXT_URI,
    log: () => undefined,
    state: {},
  };
}

function injectMessage(panel: StubPanel): string {
  const found = panel.__posted.find((m) => m.command === 'InjectMessage');
  assert.ok(found, 'an InjectMessage was posted');
  const message = found.message;
  if (typeof message !== 'string') {
    assert.fail('InjectMessage.message is not a string');
  }
  return message;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function writtenFiles(): { uri: { fsPath: string }; bytes: Uint8Array }[] {
  return vscode.__fsWrites as { uri: { fsPath: string }; bytes: Uint8Array }[];
}

afterEach(() => {
  cached?.SurferPanel.disposeAll();
  vscode.__webviews = [];
});

test('surferPanel: buildHtml rewrites the five bundled asset tokens to webview URIs', async () => {
  const { mod, panel } = await showPanel();
  const html = mod.buildHtml(TEMPLATE, panel.webview, EXT_URI);
  const url = (file: string) =>
    panel.webview.asWebviewUri(vscode.Uri.joinPath(EXT_URI, 'surfer', file)).toString();
  const assets = [
    { file: 'manifest.json', originals: ['"manifest.json"', "'manifest.json'"] },
    { file: 'surfer_bg.wasm', originals: ["'/surfer_bg.wasm'", '"/surfer_bg.wasm"'] },
    { file: 'surfer.js', originals: ["'/surfer.js'", '"/surfer.js"'] },
    { file: 'sw.js', originals: ["'sw.js'", '"sw.js"'] },
    { file: 'integration.js', originals: ['"integration.js"', "'integration.js'"] },
  ];
  for (const asset of assets) {
    assert.ok(html.includes(url(asset.file)), `${asset.file} is served through a webview URI`);
    for (const original of asset.originals) {
      assert.ok(!html.includes(original), `the original ${original} token is gone`);
    }
  }
});

test('surferPanel: buildHtml injects the host bridge and a loaded notification', async () => {
  const { mod, panel } = await showPanel();
  const html = mod.buildHtml(TEMPLATE, panel.webview, EXT_URI);
  assert.ok(!html.includes('/*SURFER_SETUP_HOOKS*/'), 'the setup-hooks marker is consumed');
  assert.match(html, /acquireVsCodeApi\s*\(/);
  assert.ok(html.includes('window.__surfer_host_api'), 'the WASM side gets the host postMessage handle');
  assert.ok(html.includes('window.vscode_show_open_dialog'), 'the WASM side gets the dialog helper');
  assert.match(html, /postMessage\s*\(\s*\{[^}]*["']loaded["']/s, 'the webview reports that it loaded');
});

test('surferPanel: buildHtml injects the vendored default config before waveform load', async () => {
  const { mod, panel } = await showPanel();
  const html = mod.buildHtml(TEMPLATE, panel.webview, EXT_URI);
  const match = html.match(/window\.inject_message\(("(?:\\.|[^"\\])*")\);/);
  assert.ok(match, 'the setup hooks inject a WASM message');
  const wire = JSON.parse(match[1]) as unknown;
  const parsed: unknown = JSON.parse(wire as string);
  assert.ok(isRecord(parsed), 'the injected message is a JSON object');
  const vendored = fs.readFileSync(
    path.resolve(__dirname, '../../vendor/surfer/default_config.toml'),
    'utf8',
  );
  assert.equal(parsed.SetConfigFromString, vendored);
  assert.ok(
    html.indexOf('window.inject_message(') < html.indexOf("postMessage({ command: 'loaded' })"),
    'the config message is injected before the loaded notification',
  );
});

test('surferPanel: buildHtml injects a CSP that trusts the webview source and wasm', async () => {
  const { mod, panel } = await showPanel();
  const html = mod.buildHtml(TEMPLATE, panel.webview, EXT_URI);
  assert.match(html, /<meta[^>]+Content-Security-Policy/i);
  assert.ok(html.includes(panel.webview.cspSource), 'the CSP allows the webview source');
  assert.ok(html.includes('wasm-unsafe-eval'), 'the CSP allows WebAssembly compilation');
});

test('surferPanel: show() creates one configured panel per waveform and reveals it on reuse', async () => {
  const { mod, panel } = await showPanel();
  const options = panel.webview.options;
  assert.equal(options.enableScripts, true, 'scripts are enabled');
  assert.equal(options.retainContextWhenHidden, true, 'the WASM session survives tab switches');
  const roots = options.localResourceRoots ?? [];
  assert.ok(
    roots.some((root) => root.fsPath === vscode.Uri.joinPath(EXT_URI, 'surfer').fsPath),
    'the bundled surfer assets are a local resource root',
  );
  assert.ok(
    roots.some((root) => root.fsPath === vscode.Uri.joinPath(WAVE_URI, '..').fsPath),
    "the waveform's parent folder is a local resource root",
  );
  const revealsBefore = panel.__reveals;
  mod.SurferPanel.show(EXT_URI, WAVE_URI);
  assert.equal(webviews().length, 1, 'reuse does not create a second webview');
  assert.ok(panel.__reveals > revealsBefore, 'reuse reveals the existing panel');
  assert.ok(mod.SurferPanel.active(), 'the shown panel is active');
});

test('surferPanel: a loaded message asks the webview to load the waveform URL', async () => {
  const { panel } = await showPanel();
  await panel.__send({ command: 'loaded' });
  assert.deepEqual(panel.__posted, [
    { command: 'LoadUrl', url: panel.webview.asWebviewUri(WAVE_URI).toString() },
  ]);
});

test('surferPanel: a waveform dialog injects LoadWaveformFileFromUrl for the chosen file', async () => {
  const { mod, panel } = await showPanel();
  const chosen = vscode.Uri.file('/ws/chosen.vcd');
  vscode.__openDialogResult = [chosen];
  await mod.handleSurferMessage(
    {
      command: 'showOpenDialog',
      kind: 'waveform_clear',
      filters: [{ name: 'Waveforms', extensions: ['vcd'] }],
    },
    contextFor(panel, WAVE_URI),
  );
  const parsed: unknown = JSON.parse(injectMessage(panel));
  assert.ok(isRecord(parsed), 'the injected message is a JSON object');
  const load = parsed.LoadWaveformFileFromUrl;
  assert.ok(Array.isArray(load), 'the message names LoadWaveformFileFromUrl');
  assert.equal(load[0], panel.webview.asWebviewUri(chosen).toString());
});

test('surferPanel: a state-file dialog reads bytes and injects LoadStateFromData', async () => {
  const { mod, panel } = await showPanel();
  const chosen = vscode.Uri.file('/ws/state.surf.ron');
  vscode.__fsFiles.set(chosen.fsPath, new Uint8Array([1, 2, 3, 250]));
  vscode.__openDialogResult = [chosen];
  await mod.handleSurferMessage(
    { command: 'showOpenDialog', kind: 'state_file', filters: [] },
    contextFor(panel, WAVE_URI),
  );
  const parsed: unknown = JSON.parse(injectMessage(panel));
  assert.ok(isRecord(parsed), 'the injected message is a JSON object');
  assert.deepEqual(parsed.LoadStateFromData, [1, 2, 3, 250]);
});

test('surferPanel: saveState writes the encoded state to the chosen URI', async () => {
  const { mod, panel } = await showPanel();
  const target = vscode.Uri.file('/ws/saved.ron');
  await mod.handleSurferMessage(
    { command: 'saveState', targetUri: target.toString(), state: 'hello state' },
    contextFor(panel, WAVE_URI),
  );
  const writes = writtenFiles();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].uri.fsPath, target.fsPath);
  assert.deepEqual(Array.from(writes[0].bytes), Array.from(new TextEncoder().encode('hello state')));
});

test('surferPanel: vscodeSaveStateFromWasm writes the WASM state to the save-dialog URI', async () => {
  const { mod, panel } = await showPanel();
  const target = vscode.Uri.file('/ws/from-wasm.ron');
  vscode.__saveDialogResult = target;
  await mod.handleSurferMessage(
    { command: 'vscodeSaveStateFromWasm', data: 'wasm state' },
    contextFor(panel, WAVE_URI),
  );
  const writes = writtenFiles();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].uri.fsPath, target.fsPath);
  assert.deepEqual(Array.from(writes[0].bytes), Array.from(new TextEncoder().encode('wasm state')));
});

test('surferPanel: buildAddSignalMessage builds AddVariables and addSignal injects it', async () => {
  const { mod, panel } = await showPanel();
  const expected = {
    AddVariables: [
      { path: { strs: ['tb', 'dut'], id: 0 }, name: 'clk', id: 0, index: null },
    ],
  };
  assert.deepEqual(mod.buildAddSignalMessage(['tb', 'dut'], 'clk'), expected);
  assert.equal(mod.SurferPanel.addSignal(['tb', 'dut'], 'clk'), true);
  const parsed: unknown = JSON.parse(injectMessage(panel));
  assert.deepEqual(parsed, expected);
});

test('surferPanel: disposeAll clears the registry so active() is undefined', async () => {
  const { mod } = await showPanel();
  assert.ok(mod.SurferPanel.active(), 'a panel is active before disposal');
  mod.SurferPanel.disposeAll();
  assert.equal(mod.SurferPanel.active(), undefined);
});

test('surferPanel: an unknown command is logged and posts nothing', async () => {
  const { mod, panel } = await showPanel();
  const lines: string[] = [];
  const ctx: MessageContext = {
    ...contextFor(panel, WAVE_URI),
    log: (line) => {
      lines.push(line);
    },
  };
  const before = panel.__posted.length;
  await mod.handleSurferMessage({ command: 'definitely-not-a-command' }, ctx);
  assert.ok(lines.length > 0, 'the unknown command is logged');
  assert.equal(panel.__posted.length, before, 'nothing is posted for an unknown command');
});
