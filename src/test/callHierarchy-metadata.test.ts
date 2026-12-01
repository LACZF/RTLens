import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Module } from 'node:module';
import type * as vscodeApi from 'vscode';

import { vscode, documentFor, type StubDocument } from './vscodeStub';
import { HdlIndex } from '../core/index';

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

const token: vscodeApi.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => undefined }),
};

async function make() {
  const index = new HdlIndex();
  index.addFile(PKG_FILE, PKG_SRC);
  index.addFile(USER_FILE, USER_SRC);
  const { HdlCallHierarchyProvider } = await import('../vscode/callHierarchy');
  const provider = new HdlCallHierarchyProvider(async () => index);
  return { index, provider };
}

async function prepare(
  provider: vscodeApi.CallHierarchyProvider,
  file: string,
  source: string,
  pos: { line: number; character: number },
): Promise<vscodeApi.CallHierarchyItem> {
  const items = await provider.prepareCallHierarchy(
    textDocument(documentFor(file, source)),
    new vscode.Position(pos.line, pos.character),
    token,
  );
  if (!items) {
    throw new Error('no call hierarchy item');
  }
  const list = Array.isArray(items) ? items : [items];
  if (list.length === 0) {
    throw new Error('no call hierarchy item');
  }
  return list[0];
}

test('call hierarchy metadata: declaration, body, and call site prepare one method', async () => {
  const { provider } = await make();
  const decl = at(PKG_SRC, 'run(input int x);');
  const body = at(PKG_SRC, 'worker::run', 'worker::'.length);
  const call = at(USER_SRC, 'w.run(x)', 'w.'.length);

  const declItem = await prepare(provider, PKG_FILE, PKG_SRC, decl);
  assert.equal(declItem.name, 'run');
  assert.equal(declItem.uri.fsPath, PKG_FILE);
  const declDetail = declItem.detail ?? '';
  assert.match(declDetail, /function/);
  assert.match(declDetail, /worker/);
  assert.match(declDetail, /virtual/);
  assert.match(declDetail, /protected/);
  assert.match(declDetail, /extern/);

  const bodyItem = await prepare(provider, PKG_FILE, PKG_SRC, body);
  assert.equal(bodyItem.name, 'run');
  assert.equal(bodyItem.uri.fsPath, PKG_FILE);
  const bodyDetail = bodyItem.detail ?? '';
  assert.match(bodyDetail, /function/);
  assert.match(bodyDetail, /worker/);
  assert.match(bodyDetail, /virtual/);
  assert.match(bodyDetail, /protected/);
  assert.match(bodyDetail, /extern/);
  assert.match(bodyDetail, new RegExp(`decl ${decl.line + 1}`));
  assert.match(bodyDetail, new RegExp(`body ${body.line + 1}`));

  const callItem = await prepare(provider, USER_FILE, USER_SRC, call);
  assert.equal(callItem.name, 'run');
  assert.equal(callItem.uri.fsPath, PKG_FILE);
});

test('call hierarchy metadata: incoming calls reach the split body', async () => {
  const { provider } = await make();
  const body = at(PKG_SRC, 'worker::run', 'worker::'.length);
  const call = at(USER_SRC, 'w.run(x)', 'w.'.length);
  const item = await prepare(provider, PKG_FILE, PKG_SRC, body);
  const incoming = await provider.provideCallHierarchyIncomingCalls(item, token);

  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].from.name, 'drive');
  assert.equal(incoming[0].from.uri.fsPath, USER_FILE);
  assert.ok(incoming[0].fromRanges.some((range) => range.start.line === call.line));
});

test('call hierarchy metadata: outgoing calls come from the body', async () => {
  const { provider } = await make();
  const body = at(PKG_SRC, 'worker::run', 'worker::'.length);
  const helperLine = at(PKG_SRC, 'helper(x)').line;
  const bumpLine = at(PKG_SRC, 'bump(x)').line;
  const item = await prepare(provider, PKG_FILE, PKG_SRC, body);
  const outgoing = await provider.provideCallHierarchyOutgoingCalls(item, token);

  assert.deepEqual(outgoing.map((hit) => hit.to.name).sort(), ['bump', 'helper']);
  assert.ok(outgoing.every((hit) => hit.to.uri.fsPath === PKG_FILE));
  const helper = outgoing.find((hit) => hit.to.name === 'helper');
  const bump = outgoing.find((hit) => hit.to.name === 'bump');
  assert.ok(helper);
  assert.ok(bump);
  assert.ok(helper.fromRanges.some((range) => range.start.line === helperLine));
  assert.ok(bump.fromRanges.some((range) => range.start.line === bumpLine));
});
