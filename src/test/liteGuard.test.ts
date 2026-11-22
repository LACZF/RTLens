/**
 * Lite activation must not expose or load any Surfer surface: no custom editor,
 * no Surfer commands, and no require of the Surfer host module.
 */
import { test, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Module } from 'node:module';

import { customEditorViewTypes, registeredCommandIds, vscode } from './vscodeStub';
import { FULL_EXTENSION_NAME, LITE_EXTENSION_NAME, SURFER_COMMAND_IDS, SURFER_VIEW_TYPE } from '../core/variant';

const ROOT = path.resolve(__dirname, '..', '..');
const SURFER_COMMANDS = new Set<string>(SURFER_COMMAND_IDS);
type Subscriptions = { subscriptions: { dispose(): unknown }[] };

const MANIFEST_COMMANDS = (
  JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    readonly contributes: { readonly commands: readonly { readonly command: string }[] };
  }
).contributes.commands.map((entry) => entry.command);

type ModuleLoader = typeof Module & {
  _load: (request: string, ...rest: unknown[]) => unknown;
};
const loader = Module as ModuleLoader;
const originalLoad = loader._load;
const surferLoads: string[] = [];
const contexts: Subscriptions[] = [];

loader._load = (request, ...rest) => {
  if (request === 'vscode') {
    return vscode;
  }
  if (request.includes('surferPanel')) {
    surferLoads.push(request);
  }
  return originalLoad(request, ...rest);
};

async function activateVariant(id: string): Promise<void> {
  const extension = await import('../extension');
  const context: Subscriptions = { subscriptions: [] };
  contexts.push(context);
  extension.activate({ subscriptions: context.subscriptions, extension: { id } } as never);
}

after(() => {
  for (const context of contexts) {
    for (const subscription of context.subscriptions) {
      subscription.dispose();
    }
  }
  loader._load = originalLoad;
});

test('lite activation registers every non-Surfer command and no Surfer surface', async () => {
  const commandStart = registeredCommandIds().length;
  const editorStart = customEditorViewTypes().length;
  const loadStart = surferLoads.length;

  await activateVariant(`local.${LITE_EXTENSION_NAME}`);

  const registered = registeredCommandIds().slice(commandStart);
  assert.deepEqual(
    MANIFEST_COMMANDS.filter((id) => !SURFER_COMMANDS.has(id) && !registered.includes(id)),
    [],
    'every non-Surfer manifest command is registered',
  );
  assert.deepEqual(
    registered.filter((id) => SURFER_COMMANDS.has(id)),
    [],
    'the lite build registers no Surfer commands',
  );
  assert.deepEqual(customEditorViewTypes().slice(editorStart), [], 'the lite build registers no custom editor');
  assert.deepEqual(surferLoads.slice(loadStart), [], 'the lite build never loads the Surfer host module');
});

test('full activation still registers the lazy Surfer surface', async () => {
  const commandStart = registeredCommandIds().length;
  const editorStart = customEditorViewTypes().length;
  const loadStart = surferLoads.length;

  await activateVariant(`local.${FULL_EXTENSION_NAME}`);

  const registered = registeredCommandIds().slice(commandStart);
  assert.deepEqual(
    MANIFEST_COMMANDS.filter((id) => !registered.includes(id)),
    [],
    'every full manifest command is registered',
  );
  assert.deepEqual(
    SURFER_COMMAND_IDS.filter((id) => !registered.includes(id)),
    [],
    'the full build registers every Surfer command',
  );
  assert.ok(
    customEditorViewTypes().slice(editorStart).includes(SURFER_VIEW_TYPE),
    'the full build registers the Surfer custom editor',
  );
  assert.deepEqual(surferLoads.slice(loadStart), [], 'activation keeps the Surfer host module lazy');
});
