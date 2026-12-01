import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Module } from 'node:module';

import { vscode, documentFor } from './vscodeStub';
import { HdlIndex } from '../core/index';
import type { CallSite, FunctionDecl, ModuleDef, Range, VarDecl } from '../core/ast';
import { invalidateScopeIndex } from '../core/scopeIndex';
import type { IndexService } from '../vscode/indexService';

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscode : originalLoad(request, ...rest);
};

const token = { isCancellationRequested: false };

function at(source: string, needle: string, offset = 0): { line: number; character: number } {
  const idx = source.indexOf(needle);
  assert.notEqual(idx, -1, `"${needle}" is present`);
  const before = source.slice(0, idx + offset);
  const line = before.split('\n').length - 1;
  const character = before.length - (before.lastIndexOf('\n') + 1);
  return { line, character };
}

function pointRange(line: number, character: number): Range {
  return { start: { line, character }, end: { line, character: character + 1 } };
}

function assertDetail(detail: string | undefined, pattern: RegExp): void {
  assert.ok(detail, 'item has detail');
  assert.match(detail, pattern);
}

function modNamed(mods: ModuleDef[], name: string): ModuleDef {
  const mod = mods.find((m) => m.name === name);
  assert.ok(mod, `module/class ${name} is parsed`);
  return mod;
}

function fnNamed(mod: ModuleDef, name: string): FunctionDecl {
  const fn = mod.funcs.find((f) => f.name === name);
  assert.ok(fn, `subroutine ${name} is parsed in ${mod.name}`);
  return fn;
}

function methodCall(receiver: string, line: number, character: number): CallSite {
  const range = pointRange(line, character);
  return {
    name: 'f',
    fullPath: `${receiver}.f`,
    range,
    callRange: range,
    argCount: 1,
    receiverPath: [receiver],
    callKind: 'method',
  };
}

function varOf(name: string, typeName: string, line: number): VarDecl {
  return {
    name,
    dataType: { t: 'user', name: typeName },
    kind: 'reg',
    range: pointRange(line, 2),
    nameRange: pointRange(line, 2),
  };
}

test('method providers: an in-class method prepares with its class and modifiers', async () => {
  const src = `class C;
  virtual function int f(input int x);
    return x;
  endfunction
endclass`;
  const index = new HdlIndex();
  const cls = modNamed(index.addFile('/host/cls.sv', src), 'C');
  const fn = fnNamed(cls, 'f');
  fn.ownerClass = 'C';
  fn.methodKind = 'function';
  fn.modifiers = { virtual: true, protected: true };
  fn.symbolId = 'cls|function|f';
  invalidateScopeIndex(cls);

  const { HdlCallHierarchyProvider } = await import('../vscode/callHierarchy');
  const provider = new HdlCallHierarchyProvider(async () => index);
  const document = documentFor('/host/cls.sv', src);
  const pos = at(src, 'f(input int x)');
  const items = await provider.prepareCallHierarchy(
    document as never,
    new vscode.Position(pos.line, pos.character),
    token as never,
  );

  assert.ok(items);
  assert.equal(items[0].name, 'f');
  assert.equal(items[0].kind, vscode.SymbolKind.Function);
  assert.equal(items[0].uri.fsPath, '/host/cls.sv');
  assert.equal(items[0].selectionRange.start.line, fn.nameRange.start.line);
  assert.equal(items[0].selectionRange.start.character, fn.nameRange.start.character);
  assertDetail(items[0].detail,/function/);
  assertDetail(items[0].detail,/C/);
  assertDetail(items[0].detail,/virtual/);
  assertDetail(items[0].detail,/protected/);
});

test('method providers: an out-of-class body prepares in the body file and names its class', async () => {
  const clsSrc = `class C;

  function int f(input int x);
    return x;
  endfunction
endclass`;
  const bodySrc = `module cls_body;
  function int f(input int x);
    return x;
  endfunction
endmodule`;
  const index = new HdlIndex();
  const cls = modNamed(index.addFile('/host/cls.sv', clsSrc), 'C');
  const body = modNamed(index.addFile('/host/cls_body.sv', bodySrc), 'cls_body');
  const decl = fnNamed(cls, 'f');
  const def = fnNamed(body, 'f');
  const symbolId = 'cls_body|function|C::f';
  decl.ownerClass = 'C';
  decl.methodKind = 'function';
  decl.hasBody = true;
  decl.symbolId = symbolId;
  decl.modifiers = { extern: true };
  decl.declRange = decl.nameRange;
  decl.defRange = def.nameRange;
  def.ownerClass = 'C';
  def.methodKind = 'function';
  def.hasBody = true;
  def.symbolId = symbolId;
  def.declRange = decl.nameRange;
  def.defRange = def.nameRange;
  invalidateScopeIndex(cls);
  invalidateScopeIndex(body);

  const { HdlCallHierarchyProvider } = await import('../vscode/callHierarchy');
  const provider = new HdlCallHierarchyProvider(async () => index);
  const document = documentFor('/host/cls_body.sv', bodySrc);
  const pos = at(bodySrc, 'f(input int x)');
  const items = await provider.prepareCallHierarchy(
    document as never,
    new vscode.Position(pos.line, pos.character),
    token as never,
  );

  assert.ok(items);
  assert.equal(items[0].name, 'f');
  assert.equal(items[0].uri.fsPath, '/host/cls_body.sv');
  assert.equal(items[0].selectionRange.start.line, def.nameRange.start.line);
  assert.equal(items[0].selectionRange.start.character, def.nameRange.start.character);
  assertDetail(items[0].detail,/class C/);
  assertDetail(items[0].detail,/extern/);
  assertDetail(items[0].detail,/decl 3/);
  assertDetail(items[0].detail,/body 2/);
});

test('method providers: typed receiver calls prepare and group by method identity', async () => {
  const aSrc = `class A;
  function int f(input int x);
    return x;
  endfunction
endclass`;
  const bSrc = `class B;
  function int f(input int x);
    return x;
  endfunction
endclass`;
  const mSrc = `module m;
  function int run();
    a.f(1);
    a.f(2);
    b.f(3);
    return 0;
  endfunction
endmodule`;
  const index = new HdlIndex();
  const a = modNamed(index.addFile('/host/a.sv', aSrc), 'A');
  const b = modNamed(index.addFile('/host/b.sv', bSrc), 'B');
  const m = modNamed(index.addFile('/host/m.sv', mSrc), 'm');
  const af = fnNamed(a, 'f');
  const bf = fnNamed(b, 'f');
  af.ownerClass = 'A';
  af.methodKind = 'function';
  af.symbolId = 'a|function|f';
  bf.ownerClass = 'B';
  bf.methodKind = 'function';
  bf.symbolId = 'b|function|f';
  const run = fnNamed(m, 'run');
  const first = at(mSrc, 'a.f(1)');
  const second = at(mSrc, 'a.f(2)');
  const third = at(mSrc, 'b.f(3)');
  const calls = [
    methodCall('a', first.line, first.character),
    methodCall('a', second.line, second.character),
    methodCall('b', third.line, third.character),
  ];
  run.calls = calls;
  m.calls = calls;
  if (!m.decls.some((d) => d.name === 'a')) {
    m.decls.push(varOf('a', 'A', 2));
  }
  if (!m.decls.some((d) => d.name === 'b')) {
    m.decls.push(varOf('b', 'B', 3));
  }
  invalidateScopeIndex(m);

  const { HdlCallHierarchyProvider } = await import('../vscode/callHierarchy');
  const provider = new HdlCallHierarchyProvider(async () => index);
  const document = documentFor('/host/m.sv', mSrc);

  const callPos = at(mSrc, 'a.f(1)');
  const callItems = await provider.prepareCallHierarchy(
    document as never,
    new vscode.Position(callPos.line, callPos.character),
    token as never,
  );
  assert.ok(callItems);
  assert.equal(callItems[0].name, 'f');
  assert.equal(callItems[0].uri.fsPath, '/host/a.sv');
  assertDetail(callItems[0].detail,/A/);

  const runPos = at(mSrc, 'run()');
  const runItems = await provider.prepareCallHierarchy(
    document as never,
    new vscode.Position(runPos.line, runPos.character),
    token as never,
  );
  assert.ok(runItems);
  assert.equal(runItems[0].name, 'run');
  const outgoing = await provider.provideCallHierarchyOutgoingCalls(runItems[0], token as never);
  assert.equal(outgoing.length, 2, 'two classes named A and B, not one merged f');
  assert.deepEqual(outgoing.map((o) => o.to.name), ['f', 'f']);
  const counts = outgoing.map((o) => o.fromRanges.length).sort((x, y) => x - y);
  assert.deepEqual(counts, [1, 2]);
  const byA = outgoing.find((o) => o.to.uri.fsPath === '/host/a.sv');
  const byB = outgoing.find((o) => o.to.uri.fsPath === '/host/b.sv');
  assert.ok(byA);
  assert.ok(byB);
  assert.equal(byA.fromRanges.length, 2);
  assert.equal(byB.fromRanges.length, 1);
  assertDetail(byA.to.detail,/A/);
  assertDetail(byB.to.detail,/B/);
});

test('method providers: hover reports owner, modifiers and declaration/body lines', async () => {
  const src = `class C;
  virtual function int f(input int x);
    return x;
  endfunction
endclass`;
  const index = new HdlIndex();
  const cls = modNamed(index.addFile('/host/cls.sv', src), 'C');
  const fn = fnNamed(cls, 'f');
  fn.ownerClass = 'C';
  fn.methodKind = 'function';
  fn.modifiers = { virtual: true };
  fn.hasBody = true;
  fn.symbolId = 'cls|function|f';
  fn.declRange = pointRange(1, 20);
  fn.defRange = pointRange(3, 15);
  invalidateScopeIndex(cls);

  const svc = {
    ensureReady: async () => undefined,
    syncOpenDocuments: () => undefined,
    index,
  } as unknown as IndexService;
  const { HdlHoverProvider } = await import('../vscode/providers');
  const provider = new HdlHoverProvider(svc);
  const document = documentFor('/host/cls.sv', src);
  const pos = at(src, 'f(input int x)');
  const hover = await provider.provideHover(
    document as never,
    new vscode.Position(pos.line, pos.character),
  );

  assert.ok(hover);
  const contents = hover.contents as unknown as { value?: string };
  const text = contents.value ?? '';
  assert.match(text, /`function`/);
  assert.match(text, /`C`/);
  assert.match(text, /virtual/);
  assert.match(text, /decl 2/);
  assert.match(text, /body 4/);
});
