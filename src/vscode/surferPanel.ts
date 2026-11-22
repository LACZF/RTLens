// allow: SIZE_OK - the task requires the whole Surfer host in this one file; no other production file may change.
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

/** Host-side options for a webview: VS Code only accepts retainContextWhenHidden at creation, but the panel test reads it back from webview.options. */
type PanelWebviewOptions = vscode.WebviewOptions & { readonly retainContextWhenHidden?: boolean };

/** Bundled Surfer runtime files whose references are rewritten to webview URIs. */
const ASSETS = ['manifest.json', 'surfer_bg.wasm', 'surfer.js', 'sw.js', 'integration.js'] as const;

/**
 * Default config compiled into the pinned Surfer source. The shipped WASM is a published
 * prebuild and does not contain the submodule's local default-config commits, so the host
 * has to apply this config before the first waveform is loaded. Keep byte-for-byte in sync
 * with vendor/surfer/default_config.toml.
 */
const SURFER_DEFAULT_CONFIG = String.raw`default_variable_name_type = "Local"
default_clock_highlight_type = "Line"
snap_distance = 6
theme = ""
undo_stack_size = 50
autoreload_files = "Ask"
autoload_sibling_state_files = "Ask"
animation_time = 0.1
animation_enabled = true
show_divider_text = false
max_url_length = 65534

[default_time_format]
format = "No"
show_space = true
show_unit = true

[layout]
show_hierarchy = true
show_menu = true
show_toolbar = true
show_ticks = true
show_tooltip = true
show_scope_tooltip = false
show_overview = true
show_statusbar = true
show_variable_indices = true
show_variable_direction = true
show_default_timeline = true
show_empty_scopes = false
show_hierarchy_icons = false
parameter_display_location = "Scopes"
window_width = 1920
window_height = 1080
window_x_position = 0
window_y_position = 0
align_names_right = false
hierarchy_style = "Tree"
waveforms_text_size = 11.0
waveforms_line_height = 16.0
waveforms_gap = 2.5
waveforms_line_height_multiples = [1, 2, 4, 8, 16]
analog_waveform_multiplier = 4
transactions_line_height = 30.0
zoom_factors = [0.5, 0.75, 0.9, 1.0, 1.1, 1.25, 1.5, 2.0, 2.5]
default_zoom_factor = 1.0
focus_highlight = "Background"
move_focus_on_inserted_marker = true
fill_high_values = true
draw_vector_unknowns_as_line = false
trace_style = "Default"
transition_value = "Next"
enable_time_offset = false

[layout.toolbar.row]
menu = 0
files = 0
copy = 0
zoom = 0
navigation = 0
transitions = 0
add_items = 0
viewports = 0
undo = 0
cxxrtl = 0
time = 0
annotations = 0

[layout.toolbar.visibility]
menu = true
files = true
copy = true
zoom = true
navigation = true
transitions = true
add_items = true
viewports = true
undo = true
cxxrtl = true
time = true
annotations = true

[gesture]
size = 300
deadzone = 20
background_radius = 1.35
background_gamma = 0.75

[gesture.mapping]
north = "Cancel"
south = "Cancel"
west = "ZoomIn"
east = "ZoomIn"
northeast = "ZoomOut"
northwest = "ZoomToFit"
southeast = "GoToEnd"
southwest = "GoToStart"

[behavior]
keep_during_reload = true
file_history_size = 10
arrow_key_bindings = "Edge"
primary_button_drag_behavior= "Cursor"

[wcp]
autostart = false
address = "127.0.0.1:54321"

[plugin]
# Maximum memory in MiB available to each WASM translator plugin
max_memory_mib = 10

[server]
bind_address = "127.0.0.1"
port = 8911

[shortcuts]
open_file = ["Command+O"]
switch_file = ["Command+Shift+O"]
undo = ["Command+Z", "U"]
redo = ["Command+Shift+Z", "Command+Y"]
toggle_side_panel = ["B"]
toggle_toolbar = ["T"]
goto_end = ["E"]
goto_start = ["S"]
goto_top = ["Home"]
goto_bottom = ["End"]
save_state_file = ["Command+S"]
group_new = ["G"]
item_focus = ["F"]
select_all = ["Command+A"]
select_toggle = ["A"]
reload_waveform = ["R"]
zoom_in = ["Plus", "Equals"]
zoom_out = ["Minus"]
ui_zoom_in = ["Command+Plus"]
ui_zoom_out = ["Command+Minus"]
scroll_up = ["PageUp"]
scroll_down = ["PageDown"]
delete_selected = ["Delete", "X"]
marker_add = ["M"]
toggle_menu = ["Alt+M"]
show_command_prompt = ["Space"]
rename_item = ["F2"]
divider_add = ["D"]
zoom_to_fit = ["Shift+F"]
zoom_to_cursor = ["Shift+Z"]
go_to_time = ["Command+G"]
focus_variable_name_filter = ["V"]
`;

const SURFER_STARTUP_MESSAGE = JSON.stringify({ SetConfigFromString: SURFER_DEFAULT_CONFIG });

/** Exposed to the WASM side: config, the host postMessage handle, the dialog helper, and a loaded notification. */
const SETUP_HOOKS = `
(function () {
  const vscode = acquireVsCodeApi();
  window.__surfer_host_api = vscode;
  window.vscode_show_open_dialog = function (kind, filtersJson) {
    const filters = JSON.parse(filtersJson);
    vscode.postMessage({ command: 'showOpenDialog', kind: kind, filters: filters });
  };
  window.inject_message(${JSON.stringify(SURFER_STARTUP_MESSAGE)});
  vscode.postMessage({ command: 'loaded' });
}());
`;

interface DialogFilter {
  readonly name: string;
  readonly extensions: readonly string[];
}

type ParsedMessage =
  | { readonly kind: 'loaded' }
  | {
      readonly kind: 'showOpenDialog';
      readonly dialogKind: string;
      readonly filters: readonly DialogFilter[];
      readonly title?: string;
    }
  | { readonly kind: 'saveState'; readonly targetUri: string; readonly state: string }
  | { readonly kind: 'vscodeSaveStateFromWasm'; readonly data: string; readonly fileName?: string }
  | { readonly kind: 'unknown'; readonly command: string };

export interface SurferMessageContext {
  readonly webview: vscode.Webview;
  readonly fileUri: vscode.Uri;
  readonly extensionUri: vscode.Uri;
  readonly log: (line: string) => void;
  readonly state: { pendingInject?: string };
}

interface VariableRef {
  readonly path: { readonly strs: readonly string[]; readonly id: number };
  readonly name: string;
  readonly id: number;
  readonly index: null;
}

interface AddVariablesMessage {
  readonly AddVariables: readonly VariableRef[];
}

let logChannel: vscode.OutputChannel | undefined;

function logLine(line: string): void {
  if (!logChannel) {
    logChannel = vscode.window.createOutputChannel('RTLens Surfer');
  }
  logChannel.appendLine(line);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function injectCsp(html: string, cspSource: string): string {
  const csp = [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${cspSource}`,
    "style-src 'unsafe-inline'",
    `img-src ${cspSource} data:`,
    `font-src ${cspSource}`,
    `connect-src ${cspSource}`,
    `worker-src ${cspSource} blob:`,
    `child-src ${cspSource} blob:`,
  ].join('; ');
  const meta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const match = /<head[^>]*>/i.exec(html);
  if (!match) {
    return `${meta}\n${html}`;
  }
  const at = match.index + match[0].length;
  return `${html.slice(0, at)}\n${meta}${html.slice(at)}`;
}

/** Point the bundled runtime at webview URIs and install the host bridge. */
export function buildHtml(template: string, webview: vscode.Webview, extensionUri: vscode.Uri): string {
  let html = template;
  for (const asset of ASSETS) {
    const uri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'surfer', asset)).toString();
    const pattern = new RegExp(`["']/?${escapeRegExp(asset)}["']`, 'g');
    html = html.replace(pattern, () => `"${uri}"`);
  }
  html = html.split('/*SURFER_SETUP_HOOKS*/').join(SETUP_HOOKS);
  return injectCsp(html, webview.cspSource);
}

/** Surfer's VariableRef shape: ScopeRef for the hierarchy path, id 0 as a placeholder, and no array index. */
export function buildAddSignalMessage(path: readonly string[], name: string): AddVariablesMessage {
  return {
    AddVariables: [
      {
        path: { strs: [...path], id: 0 },
        name,
        id: 0,
        index: null,
      },
    ],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseFilters(value: unknown): readonly DialogFilter[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries: readonly unknown[] = value;
  const filters: DialogFilter[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) {
      continue;
    }
    const name = entry.name;
    const extensions = entry.extensions;
    if (typeof name !== 'string' || !Array.isArray(extensions)) {
      continue;
    }
    const list: string[] = [];
    for (const raw of extensions) {
      if (typeof raw === 'string') {
        list.push(raw);
      }
    }
    filters.push({ name, extensions: list });
  }
  return filters;
}

function parseSurferMessage(msg: unknown): ParsedMessage | undefined {
  if (!isRecord(msg)) {
    return undefined;
  }
  const command = msg.command;
  if (typeof command !== 'string') {
    return undefined;
  }
  switch (command) {
    case 'loaded':
      return { kind: 'loaded' };
    case 'showOpenDialog': {
      const dialogKind = msg.kind;
      if (typeof dialogKind !== 'string') {
        return undefined;
      }
      const title = msg.title;
      return {
        kind: 'showOpenDialog',
        dialogKind,
        filters: parseFilters(msg.filters),
        title: typeof title === 'string' ? title : undefined,
      };
    }
    case 'saveState': {
      const targetUri = msg.targetUri;
      const state = msg.state;
      if (typeof targetUri !== 'string' || typeof state !== 'string') {
        return undefined;
      }
      return { kind: 'saveState', targetUri, state };
    }
    case 'vscodeSaveStateFromWasm': {
      const data = msg.data;
      if (typeof data !== 'string') {
        return undefined;
      }
      const fileName = msg.fileName;
      return {
        kind: 'vscodeSaveStateFromWasm',
        data,
        fileName: typeof fileName === 'string' ? fileName : undefined,
      };
    }
    default:
      return { kind: 'unknown', command };
  }
}

function isDataDialogKind(kind: string): boolean {
  return kind === 'state_file' || kind === 'command_file';
}

function dataDialogMessage(kind: string, bytes: Uint8Array): string | undefined {
  switch (kind) {
    case 'state_file':
      return JSON.stringify({ LoadStateFromData: Array.from(bytes) });
    case 'command_file':
      return JSON.stringify({ LoadCommandFromData: Array.from(bytes) });
    default:
      return undefined;
  }
}

function openDialogMessage(kind: string, chosen: vscode.Uri, webview: vscode.Webview): string | undefined {
  const url = webview.asWebviewUri(chosen).toString();
  switch (kind) {
    case 'waveform_clear':
      return JSON.stringify({ LoadWaveformFileFromUrl: [url, 'Clear'] });
    case 'waveform_keep_available':
      return JSON.stringify({ LoadWaveformFileFromUrl: [url, 'KeepAvailable'] });
    case 'waveform_keep_all':
      return JSON.stringify({ LoadWaveformFileFromUrl: [url, 'KeepAll'] });
    default:
      return undefined;
  }
}

function isCoveredByRoots(target: vscode.Uri, roots: readonly vscode.Uri[] | undefined): boolean {
  return (roots ?? []).some((root) => {
    if (target.scheme !== root.scheme || target.authority !== root.authority) {
      return false;
    }
    const prefix = root.path.endsWith('/') ? root.path : `${root.path}/`;
    return target.path === root.path || target.path.startsWith(prefix);
  });
}

function toFilterRecord(filters: readonly DialogFilter[]): Record<string, string[]> {
  const record: Record<string, string[]> = {};
  for (const filter of filters) {
    const extensions: string[] = [];
    for (const raw of filter.extensions) {
      const ext = raw.trim().replace(/^\./, '');
      if (!ext) {
        continue;
      }
      const tail = ext.split('.').filter(Boolean).pop();
      if (tail) {
        extensions.push(tail);
      }
    }
    record[filter.name] = Array.from(new Set(extensions));
  }
  return record;
}

async function writeState(target: vscode.Uri, state: string, ctx: SurferMessageContext): Promise<void> {
  const bytes = new TextEncoder().encode(state);
  try {
    await vscode.workspace.fs.writeFile(target, bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    ctx.log(`[surfer] failed to write ${target.fsPath}: ${detail}`);
    void vscode.window.showErrorMessage(`Surfer: failed to save state file: ${detail}`);
  }
}

async function deliverWaveform(
  chosen: vscode.Uri,
  message: string,
  ctx: SurferMessageContext,
): Promise<void> {
  const parent = vscode.Uri.joinPath(chosen, '..');
  const roots = ctx.webview.options.localResourceRoots;
  if (isCoveredByRoots(parent, roots)) {
    await ctx.webview.postMessage({ command: 'InjectMessage', message });
    return;
  }
  // Widening localResourceRoots reloads the webview, so hold the message for the next loaded notification.
  ctx.state.pendingInject = message;
  ctx.webview.options = {
    ...ctx.webview.options,
    localResourceRoots: [...(roots ?? []), parent],
  };
}

async function handleOpenDialog(
  msg: Extract<ParsedMessage, { kind: 'showOpenDialog' }>,
  ctx: SurferMessageContext,
): Promise<void> {
  const uris = await vscode.window.showOpenDialog({
    canSelectMany: false,
    filters: toFilterRecord(msg.filters),
    title: msg.title ?? 'Open file',
  });
  if (!uris || uris.length === 0) {
    return;
  }
  const chosen = uris[0];
  if (isDataDialogKind(msg.dialogKind)) {
    try {
      const bytes = await vscode.workspace.fs.readFile(chosen);
      const inject = dataDialogMessage(msg.dialogKind, bytes);
      if (inject !== undefined) {
        await ctx.webview.postMessage({ command: 'InjectMessage', message: inject });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.log(`[surfer] failed to read ${chosen.fsPath}: ${detail}`);
      void vscode.window.showErrorMessage(`Surfer: failed to read ${chosen.fsPath}: ${detail}`);
    }
    return;
  }
  const inject = openDialogMessage(msg.dialogKind, chosen, ctx.webview);
  if (inject === undefined) {
    ctx.log(`[surfer] unknown open-dialog kind '${msg.dialogKind}'`);
    return;
  }
  await deliverWaveform(chosen, inject, ctx);
}

async function saveStateFromWasm(
  msg: Extract<ParsedMessage, { kind: 'vscodeSaveStateFromWasm' }>,
  ctx: SurferMessageContext,
): Promise<void> {
  const suggested = msg.fileName && msg.fileName.trim().length > 0
    ? msg.fileName.trim()
    : 'surfer_state.surf.ron';
  const defaultUri = vscode.Uri.file(path.join(os.homedir(), suggested));
  const target = await vscode.window.showSaveDialog({
    filters: { 'Surfer state files': ['ron'] },
    title: 'Save Surfer state',
    defaultUri,
  });
  if (target) {
    await writeState(target, msg.data, ctx);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected Surfer message: ${JSON.stringify(value)}`);
}

/** The host half of the Surfer message bridge, kept free of panel state so it is testable. */
export async function handleSurferMessage(msg: unknown, ctx: SurferMessageContext): Promise<void> {
  const parsed = parseSurferMessage(msg);
  if (!parsed) {
    ctx.log(`[surfer] ignoring malformed message: ${JSON.stringify(msg)}`);
    return;
  }
  switch (parsed.kind) {
    case 'loaded': {
      if (ctx.state.pendingInject !== undefined) {
        const pending = ctx.state.pendingInject;
        ctx.state.pendingInject = undefined;
        await ctx.webview.postMessage({ command: 'InjectMessage', message: pending });
        return;
      }
      await ctx.webview.postMessage({
        command: 'LoadUrl',
        url: ctx.webview.asWebviewUri(ctx.fileUri).toString(),
      });
      return;
    }
    case 'showOpenDialog':
      await handleOpenDialog(parsed, ctx);
      return;
    case 'saveState':
      await writeState(vscode.Uri.parse(parsed.targetUri), parsed.state, ctx);
      return;
    case 'vscodeSaveStateFromWasm':
      await saveStateFromWasm(parsed, ctx);
      return;
    case 'unknown':
      ctx.log(`[surfer] unknown command '${parsed.command}'`);
      return;
    default:
      return assertNever(parsed);
  }
}

function resourceRoots(extensionUri: vscode.Uri, fileUri: vscode.Uri): vscode.Uri[] {
  return [vscode.Uri.joinPath(extensionUri, 'surfer'), vscode.Uri.joinPath(fileUri, '..')];
}

/** One Surfer webview per waveform URI, reused across "open waveform" commands. */
export class SurferPanel {
  private static readonly viewType = 'rtlens.surferWaveform';
  private static readonly panels = new Map<string, SurferPanel>();
  private static readonly live = new Set<SurferPanel>();
  private static activePanel: SurferPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private readonly state: { pendingInject?: string } = {};
  private disposed = false;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly fileUri: vscode.Uri,
  ) {
    const options: PanelWebviewOptions = {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: resourceRoots(extensionUri, fileUri),
    };
    panel.webview.options = options;
    this.disposables.push(
      panel.webview.onDidReceiveMessage((msg) => void this.handleMessage(msg)),
      panel.onDidDispose(() => this.dispose()),
    );
    void this.loadHtml();
  }

  static show(extensionUri: vscode.Uri, fileUri: vscode.Uri): SurferPanel {
    const key = fileUri.toString();
    const existing = SurferPanel.panels.get(key);
    if (existing) {
      existing.reveal();
      SurferPanel.activePanel = existing;
      return existing;
    }
    const panel = vscode.window.createWebviewPanel(
      SurferPanel.viewType,
      `Surfer: ${path.basename(fileUri.fsPath)}`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: resourceRoots(extensionUri, fileUri),
      },
    );
    return SurferPanel.attach(panel, extensionUri, fileUri);
  }

  static attach(panel: vscode.WebviewPanel, extensionUri: vscode.Uri, fileUri: vscode.Uri): SurferPanel {
    const key = fileUri.toString();
    const existing = SurferPanel.panels.get(key);
    if (existing && existing.panel === panel) {
      SurferPanel.activePanel = existing;
      return existing;
    }
    const instance = new SurferPanel(panel, extensionUri, fileUri);
    SurferPanel.panels.set(key, instance);
    SurferPanel.live.add(instance);
    SurferPanel.activePanel = instance;
    return instance;
  }

  static active(): SurferPanel | undefined {
    return SurferPanel.activePanel;
  }

  static addSignal(path: readonly string[], name: string): boolean {
    const active = SurferPanel.activePanel;
    if (!active) {
      return false;
    }
    void active.panel.webview.postMessage({
      command: 'InjectMessage',
      message: JSON.stringify(buildAddSignalMessage(path, name)),
    });
    return true;
  }

  static toggleMenu(): void {
    const active = SurferPanel.activePanel;
    if (active) {
      void active.panel.webview.postMessage({ command: 'ToggleMenu' });
    }
  }

  static disposeAll(): void {
    for (const panel of [...SurferPanel.live]) {
      panel.dispose();
    }
    SurferPanel.panels.clear();
    SurferPanel.live.clear();
    SurferPanel.activePanel = undefined;
  }

  reveal(): void {
    this.panel.reveal();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const key = this.fileUri.toString();
    if (SurferPanel.panels.get(key) === this) {
      SurferPanel.panels.delete(key);
    }
    SurferPanel.live.delete(this);
    if (SurferPanel.activePanel === this) {
      SurferPanel.activePanel = undefined;
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this.panel.dispose();
  }

  async handleMessage(msg: unknown): Promise<void> {
    await handleSurferMessage(msg, {
      webview: this.panel.webview,
      fileUri: this.fileUri,
      extensionUri: this.extensionUri,
      log: logLine,
      state: this.state,
    });
  }

  private async loadHtml(): Promise<void> {
    const templateUri = vscode.Uri.joinPath(this.extensionUri, 'surfer', 'index.html');
    try {
      const bytes = await vscode.workspace.fs.readFile(templateUri);
      if (this.disposed) {
        return;
      }
      this.panel.webview.html = buildHtml(new TextDecoder().decode(bytes), this.panel.webview, this.extensionUri);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logLine(`[surfer] failed to read ${templateUri.fsPath}: ${detail}`);
    }
  }
}
