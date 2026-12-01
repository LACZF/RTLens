import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Module } from 'node:module';
import type * as vscodeApi from 'vscode';

import { vscode, documentFor, type StubDocument } from './vscodeStub';

const PKG_FILE = '/meta/pkg.sv';
const USER_FILE = '/meta/user.sv';

const PKG_SRC = `package meta_pkg;
  function automatic int scale(input int x);
    return x * 2;
  endfunction

  class worker;
    extern virtual protected function int run(input int x);
  endclass

  function int worker::run(input int x);
    int y;
    y = helper(x);
    y = y + bump(x);
    return y;
  endfunction

  function int worker::helper(input int x);
    return x + 1;
  endfunction

  function int worker::bump(input int x);
    return x + 2;
  endfunction

  class other_c;
    function int run(input int x);
      return x;
    endfunction
  endclass
endpackage`;

const USER_SRC = `module meta_user;
  import meta_pkg::*;

  function automatic int drive(input int x);
    worker w;
    other_c o;
    int a;
    a = w.run(x);
    a += o.run(x);
    a += meta_pkg::scale(a);
    return a;
  endfunction
endmodule`;

function hasLoad(value: unknown): value is { _load: (request: string, ...rest: unknown[]) => unknown } {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false;
  }
  return '_load' in value && typeof value._load === 'function';
}

const loader = Module;
assert.ok(hasLoad(loader));
const originalLoad = loader._load;
loader._load = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscode : originalLoad(request, ...rest);
};

function isTextDocument(value: unknown): value is vscodeApi.TextDocument {
  return (
    typeof value === 'object' &&
    value !== null &&
    'fileName' in value &&
    'getText' in value &&
    typeof value.getText === 'function'
  );
}

function textDocument(doc: StubDocument): vscodeApi.TextDocument {
  if (!isTextDocument(doc)) {
    throw new Error('stub document does not satisfy TextDocument');
  }
  return doc;
}

function at(source: string, needle: string, offset = 0): { line: number; character: number } {
  const idx = source.indexOf(needle);
  assert.notEqual(idx, -1, `"${needle}" is present`);
  const before = source.slice(0, idx + offset);
  const line = before.split('\n').length - 1;
  const character = before.length - (before.lastIndexOf('\n') + 1);
  return { line, character };
}

function onlyLocation(def: vscodeApi.Definition | undefined): vscodeApi.Location {
  assert.ok(def);
  if (Array.isArray(def)) {
    assert.equal(def.length, 1);
    return def[0];
  }
  return def;
}

function markdownValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(markdownValue).join('\n');
  }
  if (typeof value === 'object' && value !== null && 'value' in value) {
    const inner = value.value;
    return typeof inner === 'string' ? inner : '';
  }
  return '';
}

function hoverText(hover: vscodeApi.Hover | undefined): string {
  assert.ok(hover);
  return markdownValue(hover.contents);
}

interface RenameEdit {
  uri: vscodeApi.Uri;
  range: vscodeApi.Range;
  newText: string;
}

class StubWorkspaceEdit {
  readonly edits: RenameEdit[] = [];

  replace(uri: vscodeApi.Uri, range: vscodeApi.Range, newText: string): void {
    this.edits.push({ uri, range, newText });
  }
}

vscode.WorkspaceEdit = StubWorkspaceEdit;

function isStubEdit(value: unknown): value is StubWorkspaceEdit {
  return typeof value === 'object' && value !== null && 'edits' in value && Array.isArray(value.edits);
}

async function make() {
  const { IndexService } = await import('../vscode/indexService');
  class TestIndexService extends IndexService {
    override ensureReady(): Promise<void> {
      return Promise.resolve();
    }

    override syncOpenDocuments(): void {}
  }
  const svc = new TestIndexService(vscode.window.createOutputChannel('metadata-test'));
  svc.index.addFile(PKG_FILE, PKG_SRC);
  svc.index.addFile(USER_FILE, USER_SRC);
  const providers = await import('../vscode/providers');
  return { svc, ...providers };
}

test('definition metadata: a package-qualified function lands on its declaration', async () => {
  const { svc, HdlDefinitionProvider } = await make();
  const provider = new HdlDefinitionProvider(svc);
  const pos = at(USER_SRC, 'meta_pkg::scale', 'meta_pkg::'.length);
  const def = onlyLocation(
    await provider.provideDefinition(
      textDocument(documentFor(USER_FILE, USER_SRC)),
      new vscode.Position(pos.line, pos.character),
    ),
  );
  const want = at(PKG_SRC, 'scale(input int x)');
  assert.equal(def.uri.fsPath, PKG_FILE);
  assert.deepEqual(
    [def.range.start.line, def.range.start.character],
    [want.line, want.character],
  );
});

test('definition metadata: a typed receiver method lands on the split body', async () => {
  const { svc, HdlDefinitionProvider } = await make();
  const provider = new HdlDefinitionProvider(svc);
  const pos = at(USER_SRC, 'w.run(x)', 'w.'.length);
  const def = onlyLocation(
    await provider.provideDefinition(
      textDocument(documentFor(USER_FILE, USER_SRC)),
      new vscode.Position(pos.line, pos.character),
    ),
  );
  const body = at(PKG_SRC, 'worker::run', 'worker::'.length);
  assert.equal(def.uri.fsPath, PKG_FILE);
  assert.deepEqual(
    [def.range.start.line, def.range.start.character],
    [body.line, body.character],
  );
});

test('hover metadata: a class method shows owner, modifiers, and both sites', async () => {
  const { svc, HdlHoverProvider } = await make();
  const provider = new HdlHoverProvider(svc);
  const decl = at(PKG_SRC, 'run(input int x);');
  const body = at(PKG_SRC, 'worker::run', 'worker::'.length);
  const hover = await provider.provideHover(
    textDocument(documentFor(PKG_FILE, PKG_SRC)),
    new vscode.Position(decl.line, decl.character),
  );
  const text = hoverText(hover);
  assert.match(text, /function/);
  assert.match(text, /worker/);
  assert.match(text, /virtual/);
  assert.match(text, /protected/);
  assert.match(text, /extern/);
  assert.match(text, new RegExp(`decl ${decl.line + 1}`));
  assert.match(text, new RegExp(`body ${body.line + 1}`));
});

test('references metadata: a typed receiver excludes a same-named method elsewhere', async () => {
  const { svc, HdlReferenceProvider } = await make();
  const provider = new HdlReferenceProvider(svc);
  const call = at(USER_SRC, 'w.run(x)', 'w.'.length);
  const other = at(USER_SRC, 'o.run(x)', 'o.'.length);
  const decl = at(PKG_SRC, 'run(input int x);');
  const refs = await provider.provideReferences(
    textDocument(documentFor(USER_FILE, USER_SRC)),
    new vscode.Position(call.line, call.character),
  );
  const lines = refs.map((ref) => `${ref.uri.fsPath}:${ref.range.start.line}`);
  assert.ok(lines.includes(`${USER_FILE}:${call.line}`));
  assert.ok(!lines.includes(`${USER_FILE}:${other.line}`));
  assert.ok(lines.includes(`${PKG_FILE}:${decl.line}`));
});

test('rename metadata: a typed receiver edits its declaration and call site only', async () => {
  const { svc, HdlRenameProvider } = await make();
  const provider = new HdlRenameProvider(svc);
  const decl = at(PKG_SRC, 'run(input int x);');
  const call = at(USER_SRC, 'w.run(x)', 'w.'.length);
  const other = at(USER_SRC, 'o.run(x)', 'o.'.length);
  const edit = await provider.provideRenameEdits(
    textDocument(documentFor(PKG_FILE, PKG_SRC)),
    new vscode.Position(decl.line, decl.character),
    'execute',
  );
  assert.ok(isStubEdit(edit));
  const lines = edit.edits.map((e) => `${e.uri.fsPath}:${e.range.start.line}`);
  assert.ok(lines.includes(`${PKG_FILE}:${decl.line}`));
  assert.ok(lines.includes(`${USER_FILE}:${call.line}`));
  assert.ok(!lines.includes(`${USER_FILE}:${other.line}`));
  assert.ok(edit.edits.every((e) => e.newText === 'execute'));
});
