import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import type { CallSite, ModuleDef } from '../core/ast';
import { resolveCall } from '../core/calls';
import { HdlIndex } from '../core/index';
import { buildIndexDatabase } from '../core/indexDb';
import { hashText, type FileInput } from '../core/relations';
import { renameAllowed, resolveAt, type ResolvedDecl } from '../core/resolve';
import { resolveSubroutine } from '../core/subroutine';

interface Source {
  file: string;
  rel: string;
  text: string;
}

function makeIndex(sources: readonly Source[]): HdlIndex {
  const index = new HdlIndex();
  for (const source of sources) {
    index.addFile(source.file, source.text);
  }
  return index;
}

function inputsOf(sources: readonly Source[]): FileInput[] {
  return sources.map((source) => ({
    file: source.file,
    rel: source.rel,
    hash: hashText(source.text),
  }));
}

function positionOf(source: string, needle: string, offset = 0): { line: number; character: number } {
  const at = source.indexOf(needle);
  assert.ok(at >= 0, `missing "${needle}"`);
  const target = at + offset;
  const before = source.slice(0, target);
  return {
    line: before.split('\n').length - 1,
    character: target - (before.lastIndexOf('\n') + 1),
  };
}

function declarationAt(
  index: HdlIndex,
  source: Source,
  needle: string,
  offset = 0,
): ResolvedDecl {
  const point = positionOf(source.text, needle, offset);
  const hit = resolveAt(index, source.file, source.text, point.line, point.character);
  assert.ok(hit, `no symbol at "${needle}"`);
  if (!hit.resolution.ok) {
    assert.fail(hit.resolution.reason);
  }
  return hit.resolution.decl;
}

function moduleNamed(index: HdlIndex, name: string): ModuleDef {
  const mod = index.allModules().find((candidate) => candidate.name === name);
  assert.ok(mod, `missing module "${name}"`);
  return mod;
}

function callByPath(mod: ModuleDef, path: string): CallSite {
  const site = (mod.calls ?? []).find((candidate) => candidate.fullPath === path);
  assert.ok(site, `missing call "${path}"`);
  return site;
}

const pkg: Source = {
  file: '/w/pkg.sv',
  rel: 'pkg.sv',
  text: `package pkg;
  function int helper(input int a);
    return a + 1;
  endfunction
  class Base;
    function void ping();
    endfunction
  endclass
  class C extends Base;
    function void run();
      this.ping();
      super.ping();
    endfunction
    function void ping();
    endfunction
  endclass
endpackage
`,
};

const otherPkg: Source = {
  file: '/w/other_pkg.sv',
  rel: 'other_pkg.sv',
  text: `package other_pkg;
  function int helper(input int a);
    return a;
  endfunction
endpackage
`,
};

const top: Source = {
  file: '/w/top.sv',
  rel: 'top.sv',
  text: `module top;
  C c;
  pkg::C pc;
  function void go();
    pkg::helper(1);
    pkg::C::run();
    c.run();
    c.ping();
    pc.ping();
    other_pkg::helper(2);
  endfunction
endmodule
`,
};

test('canonical ids agree between resolve, findMethod and the database', () => {
  const index = makeIndex([pkg, top]);

  const helper = declarationAt(index, top, 'pkg::helper', 'pkg::helper'.lastIndexOf('helper'));
  assert.ok(helper.symbolId);
  assert.equal(helper.kind, 'function');
  assert.equal(helper.file, pkg.file);

  const record = index.findMethod('C', 'run');
  assert.ok(record);
  assert.match(record.symbolId, /\|C::run\|/);

  const qualified = declarationAt(index, top, 'pkg::C::run', 'pkg::C::run'.lastIndexOf('run'));
  assert.equal(qualified.symbolId, record.symbolId);

  const viaReceiver = declarationAt(index, top, 'c.run', 'c.run'.lastIndexOf('run'));
  assert.equal(viaReceiver.symbolId, record.symbolId);

  const db = buildIndexDatabase(index, inputsOf([pkg, top]), 'now', 'fp');
  const classEntry = db.modules['C'];
  assert.ok(classEntry);
  const runMethod = classEntry.methods.find((method) => method.name === 'run');
  assert.ok(runMethod);
  assert.equal(runMethod.id, record.symbolId);

  const packageEntry = db.modules['pkg'];
  assert.ok(packageEntry);
  const helperMethod = packageEntry.methods.find((method) => method.name === 'helper');
  assert.ok(helperMethod);
  assert.equal(helperMethod.id, helper.symbolId);
});

test('findMethod distinguishes owners and accepts a package-qualified owner', () => {
  const sameNames: Source = {
    file: '/w/two_classes.sv',
    rel: 'two_classes.sv',
    text: `package pkg;
  class A;
    function void f();
    endfunction
  endclass
  class B;
    function void f();
    endfunction
  endclass
endpackage
`,
  };
  const index = makeIndex([sameNames]);

  const a = index.findMethod('A', 'f');
  const b = index.findMethod('B', 'f');
  assert.ok(a);
  assert.ok(b);
  assert.notEqual(a.symbolId, b.symbolId);
  assert.match(a.symbolId, /\|A::f\|/);
  assert.match(b.symbolId, /\|B::f\|/);

  const qualified = index.findMethod('pkg::A', 'f');
  assert.ok(qualified);
  assert.equal(qualified.symbolId, a.symbolId);
  assert.deepEqual(index.methodsOf('A').map((method) => method.name), ['f']);
  assert.deepEqual(index.methodsOf('pkg::A').map((method) => method.name), ['f']);
});

test('narrows a receiver through declared and package-qualified types', () => {
  const index = makeIndex([pkg, top]);
  const topModule = moduleNamed(index, 'top');

  const declared = callByPath(topModule, 'c.run');
  assert.deepEqual(declared.receiverPath, ['c']);
  const declaredRef = resolveCall(index, topModule, declared);
  assert.ok(declaredRef);
  assert.ok(declaredRef.symbolId);
  assert.equal(declaredRef.mod.name, 'C');
  assert.match(declaredRef.symbolId, /\|C::run\|/);

  const qualifiedType = callByPath(topModule, 'pc.ping');
  assert.deepEqual(qualifiedType.receiverPath, ['pc']);
  const qualifiedRef = resolveCall(index, topModule, qualifiedType);
  assert.ok(qualifiedRef);
  assert.ok(qualifiedRef.symbolId);
  assert.equal(qualifiedRef.mod.name, 'C');
  assert.match(qualifiedRef.symbolId, /\|C::ping\|/);
});

test('resolves this and super calls to the current and parent class', () => {
  const index = makeIndex([pkg]);
  const classC = moduleNamed(index, 'C');

  const thisCall = callByPath(classC, 'this.ping');
  assert.equal(thisCall.callKind, 'this');
  const thisRef = resolveCall(index, classC, thisCall);
  assert.ok(thisRef);
  assert.equal(thisRef.mod.name, 'C');

  const superCall = callByPath(classC, 'super.ping');
  assert.equal(superCall.callKind, 'super');
  const superRef = resolveCall(index, classC, superCall);
  assert.ok(superRef);
  assert.ok(superRef.symbolId);
  assert.equal(superRef.mod.name, 'Base');
  assert.match(superRef.symbolId, /\|Base::ping\|/);
});

test('a this-call targetSymbolId resolves to the method record', () => {
  const index = makeIndex([pkg]);
  const classC = moduleNamed(index, 'C');
  const site = callByPath(classC, 'this.ping');
  assert.ok(site.targetSymbolId);

  const record = index.findMethod('C', 'ping');
  assert.ok(record);
  assert.equal(site.targetSymbolId, record.symbolId);

  const direct = resolveSubroutine(index, classC, {
    name: site.name,
    targetSymbolId: site.targetSymbolId,
  });
  assert.ok(direct);
  assert.equal(direct.symbolId, record.symbolId);
});

test('qualified references keep their own identity and rename scope', () => {
  const index = makeIndex([pkg, otherPkg, top]);

  const fromPkg = declarationAt(index, top, 'pkg::helper', 'pkg::helper'.lastIndexOf('helper'));
  assert.equal(fromPkg.file, pkg.file);

  const fromOther = declarationAt(
    index,
    top,
    'other_pkg::helper',
    'other_pkg::helper'.lastIndexOf('helper'),
  );
  assert.equal(fromOther.file, otherPkg.file);

  const pkgPoint = positionOf(top.text, 'pkg::helper', 'pkg::helper'.lastIndexOf('helper'));
  const pkgHit = resolveAt(index, top.file, top.text, pkgPoint.line, pkgPoint.character);
  assert.ok(pkgHit);
  assert.equal(renameAllowed(pkgHit.resolution, top.file), false);
  assert.equal(renameAllowed(pkgHit.resolution, pkg.file), true);
});

test('removing a file drops its methods and re-adding keeps only current ones', () => {
  const file = '/w/incremental.sv';
  const text = `package pkg;
  class C;
    function void run();
    endfunction
    function void stop();
    endfunction
  endclass
endpackage
`;
  const index = new HdlIndex();
  index.addFile(file, text);
  assert.deepEqual(index.methodsOf('C').map((method) => method.name).sort(), ['run', 'stop']);

  index.removeFile(file);
  assert.deepEqual(index.methodsOf('C'), []);
  assert.equal(index.findMethod('C', 'run'), undefined);

  index.addFile(file, `package pkg;
  class C;
    function void run();
    endfunction
  endclass
endpackage
`);
  assert.deepEqual(index.methodsOf('C').map((method) => method.name), ['run']);
  assert.equal(index.findMethod('C', 'stop'), undefined);
});

test('links an extern declaration to its out-of-class body in another file', () => {
  const declaration: Source = {
    file: '/w/decl.sv',
    rel: 'decl.sv',
    text: `package pkgx;
  class X;
    extern function void go(int a);
  endclass
endpackage
`,
  };
  const implementation: Source = {
    file: '/w/impl.sv',
    rel: 'impl.sv',
    text: `function void X::go(int a);
endfunction
`,
  };
  const caller: Source = {
    file: '/w/caller.sv',
    rel: 'caller.sv',
    text: `module caller;
  X x;
  function void t();
    x.go(1);
  endfunction
endmodule
`,
  };
  const index = makeIndex([declaration, implementation, caller]);

  const record = index.findMethod('X', 'go');
  assert.ok(record);
  assert.equal(record.declaration.file, declaration.file);
  assert.equal(record.definition.file, implementation.file);
  assert.equal(record.symbolId, record.declaration.symbolId);
  assert.equal(record.symbolId, record.definition.symbolId);
  assert.equal(record.modifiers?.extern, true);
  assert.equal(record.sites.length, 2);

  const callerModule = moduleNamed(index, 'caller');
  const site = callByPath(callerModule, 'x.go');
  assert.equal(site.targetSymbolId, record.symbolId);
  const ref = resolveCall(index, callerModule, site);
  assert.ok(ref);
  assert.equal(ref.siteFile, implementation.file);
  assert.equal(ref.symbolId, record.symbolId);
});
