import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { makeSymbolId } from '../core/ast';
import type { CallSite, FunctionDecl, ModuleDef, ModuleKind, Range } from '../core/ast';
import { HdlIndex } from '../core/index';
import { scopeIndexOf } from '../core/scopeIndex';

function pos(line: number, character: number): { line: number; character: number } {
  return { line, character };
}

function range(startLine: number, startChar: number, endLine: number, endChar: number): Range {
  return { start: pos(startLine, startChar), end: pos(endLine, endChar) };
}

function nameAt(line: number, character: number, name: string): Range {
  return range(line, character, line, character + name.length);
}

function fn(
  name: string,
  kind: 'function' | 'task',
  at: Range,
  meta: Partial<FunctionDecl> = {},
): FunctionDecl {
  const decl: FunctionDecl = { name, kind, args: [], range: at, nameRange: at };
  return Object.assign(decl, meta);
}

function mod(
  name: string,
  kind: ModuleKind,
  file: string,
  funcs: FunctionDecl[],
  meta: Partial<ModuleDef> = {},
): ModuleDef {
  const start = meta.range?.start.line ?? 0;
  const decl: ModuleDef = {
    name,
    kind,
    file,
    range: range(start, 0, start + 100, 0),
    nameRange: nameAt(start, 0, name),
    portOrder: [],
    ports: [],
    params: [],
    decls: [],
    funcs,
    instances: [],
    assigns: [],
    refs: [],
    includes: [],
    imports: [],
    directives: [],
    defparams: [],
    conditionalRegions: 0,
    usesUnknownConstruct: false,
    timeMs: 0,
    startLine: start + 1,
  };
  return Object.assign(decl, meta);
}

function call(name: string, at: Range): CallSite {
  return { name, fullPath: name, range: at, callRange: at, argCount: 0 };
}

function ref(name: string, at: Range, kind: 'function' | 'signal'): ModuleDef['refs'][number] {
  return {
    name,
    pathSuffix: '',
    fullPath: name,
    range: at,
    isWrite: false,
    isDecl: false,
    kind,
  };
}

test('method index: an extern declaration and an out-of-class body reconcile across files', () => {
  const declRange = nameAt(2, 20, 'run');
  const declaration = fn('run', 'function', declRange, {
    modifiers: { extern: true },
    hasBody: false,
    declRange,
    symbolId: 'sym:C.run',
  });
  const cls = mod('C', 'class', '/p/c.sv', [declaration], { range: range(0, 0, 4, 0) });

  const defRange = nameAt(1, 16, 'run');
  const definition = fn('run', 'function', defRange, {
    ownerClass: 'C',
    hasBody: true,
    defRange,
    symbolId: 'sym:C.run',
  });
  const impl = mod('c_impl', 'module', '/p/c_impl.sv', [definition], { range: range(0, 0, 4, 0) });

  const index = new HdlIndex();
  index.addModules('/p/c.sv', [cls]);

  const before = index.findMethod('C', 'run');
  assert.ok(before);
  assert.equal(before.symbolId, 'sym:C.run');
  assert.equal(before.declaration.file, '/p/c.sv');
  assert.equal(before.definition.file, '/p/c.sv');
  assert.equal(before.sites.length, 1);

  index.addModules('/p/c_impl.sv', [impl]);
  const after = index.findMethod('C', 'run');
  assert.ok(after);
  assert.equal(after.symbolId, 'sym:C.run');
  assert.equal(after.kind, 'function');
  assert.equal(after.modifiers?.extern, true);
  assert.equal(after.declaration.file, '/p/c.sv');
  assert.deepEqual(after.declaration.nameRange, declRange);
  assert.equal(after.definition.file, '/p/c_impl.sv');
  assert.deepEqual(after.definition.nameRange, defRange);
  assert.equal(after.sites.length, 2);
  assert.equal(after.sites[0].hasBody, false);
  assert.equal(after.sites[1].hasBody, true);
});

test('method index: task bodies and constructors keep their kind', () => {
  const taskRange = nameAt(2, 8, 'run');
  const taskDecl = fn('run', 'task', taskRange, {
    modifiers: { extern: true },
    hasBody: false,
    declRange: taskRange,
  });
  const ctorRange = nameAt(3, 12, 'new');
  const ctor = fn('new', 'function', ctorRange, { methodKind: 'constructor', hasBody: true });
  const cls = mod('C', 'class', '/p/c.sv', [taskDecl, ctor], { range: range(0, 0, 6, 0) });

  const defRange = nameAt(1, 12, 'run');
  const taskDef = fn('run', 'task', defRange, { ownerClass: 'C', hasBody: true, defRange });
  const impl = mod('impl', 'module', '/p/c_impl.sv', [taskDef]);

  const index = new HdlIndex();
  index.addModules('/p/c.sv', [cls]);
  index.addModules('/p/c_impl.sv', [impl]);

  const run = index.findMethod('C', 'run');
  assert.equal(run?.kind, 'task');
  assert.equal(run?.definition.file, '/p/c_impl.sv');

  const ctorHit = index.findMethod('C', 'new');
  assert.equal(ctorHit?.kind, 'constructor');
  assert.equal(ctorHit?.declaration.file, '/p/c.sv');
  assert.equal(ctorHit?.definition.file, '/p/c.sv');
});

test('method index: a qualified owner matches exactly before the last-segment fallback', () => {
  const plainRange = nameAt(1, 4, 'run');
  const plain = mod('C', 'class', '/p/plain/c.sv', [
    fn('run', 'function', plainRange, { hasBody: true }),
  ]);
  const qualifiedRange = nameAt(1, 4, 'run');
  const qualified = mod('pkg::C', 'class', '/p/pkg/c.sv', [
    fn('run', 'function', qualifiedRange, { hasBody: true }),
  ]);

  const index = new HdlIndex();
  index.addModules('/p/plain/c.sv', [plain]);

  const fallback = index.findMethod('pkg::C', 'run');
  assert.ok(fallback);
  assert.equal(fallback.owner, 'C');
  assert.equal(fallback.declaration.file, '/p/plain/c.sv');

  index.addModules('/p/pkg/c.sv', [qualified]);
  const exact = index.findMethod('pkg::C', 'run');
  assert.ok(exact);
  assert.equal(exact.owner, 'pkg::C');
  assert.equal(exact.declaration.file, '/p/pkg/c.sv');
});

test('method index: findMethod walks implements and extends metadata', () => {
  const baseRange = nameAt(1, 4, 'run');
  const base = mod('Base', 'class', '/p/base.sv', [
    fn('run', 'function', baseRange, { hasBody: true }),
  ]);
  const ifaceRange = nameAt(1, 4, 'ping');
  const iface = mod(
    'Ifc',
    'class',
    '/p/ifc.sv',
    [fn('ping', 'function', ifaceRange, { hasBody: false, modifiers: { pureVirtual: true } })],
    { classMeta: { isInterfaceClass: true } },
  );
  const derived = mod('Derived', 'class', '/p/derived.sv', [], {
    classMeta: { extendsName: 'Base', implementsNames: ['Ifc'] },
  });

  const index = new HdlIndex();
  index.addModules('/p/base.sv', [base]);
  index.addModules('/p/ifc.sv', [iface]);
  index.addModules('/p/derived.sv', [derived]);

  assert.equal(index.findMethod('Derived', 'run')?.owner, 'Base');
  assert.equal(index.findMethod('Derived', 'ping')?.owner, 'Ifc');
  assert.deepEqual(index.methodsOf('Derived'), []);
});

test('method index: a missing symbolId falls back deterministically across a body appearing', () => {
  const declRange = nameAt(3, 10, 'run');
  const cls = mod(
    'C',
    'class',
    '/p/c.sv',
    [fn('run', 'function', declRange, { modifiers: { extern: true }, hasBody: false, declRange })],
    { range: range(0, 0, 6, 0) },
  );

  const index = new HdlIndex();
  index.addModules('/p/c.sv', [cls]);
  const expected = makeSymbolId('/p/c.sv', 'function', 'C::run', declRange);
  assert.equal(index.findMethod('C', 'run')?.symbolId, expected);

  const defRange = nameAt(1, 10, 'run');
  const def = fn('run', 'function', defRange, { ownerClass: 'C', hasBody: true, defRange });
  index.addModules('/p/c_impl.sv', [mod('impl', 'module', '/p/c_impl.sv', [def])]);

  const after = index.findMethod('C', 'run');
  assert.ok(after);
  assert.equal(after.symbolId, expected);
  assert.equal(after.declaration.symbolId, expected);
  assert.equal(after.definition.symbolId, expected);

  const fresh = new HdlIndex();
  fresh.addModules('/p/c.sv', [
    mod(
      'C',
      'class',
      '/p/c.sv',
      [fn('run', 'function', declRange, { modifiers: { extern: true }, hasBody: false, declRange })],
      { range: range(0, 0, 6, 0) },
    ),
  ]);
  assert.equal(fresh.findMethod('C', 'run')?.symbolId, expected);
});

test('method index: removal and reindexing update the table incrementally', () => {
  const declRange = nameAt(2, 8, 'run');
  const cls = mod(
    'C',
    'class',
    '/p/c.sv',
    [fn('run', 'function', declRange, { modifiers: { extern: true }, hasBody: false, declRange })],
    { range: range(0, 0, 5, 0) },
  );
  const defRange = nameAt(1, 8, 'run');
  const impl = mod('impl', 'module', '/p/c_impl.sv', [
    fn('run', 'function', defRange, { ownerClass: 'C', hasBody: true, defRange }),
  ]);

  const index = new HdlIndex();
  index.addModules('/p/c.sv', [cls]);
  index.addModules('/p/c_impl.sv', [impl]);
  assert.equal(index.findMethod('C', 'run')?.definition.file, '/p/c_impl.sv');

  index.removeFile('/p/c_impl.sv');
  const afterRemove = index.findMethod('C', 'run');
  assert.ok(afterRemove);
  assert.equal(afterRemove.definition.file, '/p/c.sv');
  assert.equal(afterRemove.sites.length, 1);

  const renamedRange = nameAt(1, 8, 'stop');
  index.addModules('/p/c_impl.sv', [
    mod('impl', 'module', '/p/c_impl.sv', [
      fn('stop', 'function', renamedRange, { ownerClass: 'C', hasBody: true, defRange: renamedRange }),
    ]),
  ]);
  assert.equal(index.findMethod('C', 'run')?.definition.file, '/p/c.sv');
  assert.equal(index.findMethod('C', 'stop')?.definition.file, '/p/c_impl.sv');
  assert.deepEqual(
    index.methodsOf('C').map((m) => m.name),
    ['run', 'stop'],
  );

  index.removeFile('/p/c.sv');
  assert.equal(index.findMethod('C', 'run'), undefined);
  assert.deepEqual(
    index.methodsOf('C').map((m) => m.name),
    ['stop'],
  );
});

test('method index: module-level functions keep first-wins and are not methods', () => {
  const firstRange = nameAt(1, 11, 'f');
  const secondRange = nameAt(2, 11, 'f');
  const first = fn('f', 'function', firstRange, { hasBody: true });
  const second = fn('f', 'function', secondRange, { hasBody: true });
  const m = mod('m', 'module', '/p/m.sv', [first, second], { range: range(0, 0, 4, 0) });

  const index = new HdlIndex();
  index.addModules('/p/m.sv', [m]);

  assert.equal(scopeIndexOf(m).funcs.get('f'), first);
  const hit = index.findDecl(m, 'f');
  assert.equal(hit?.kind, 'function');
  if (hit?.kind === 'function') {
    assert.equal(hit.decl, first);
  }
  assert.equal(index.findMethod('m', 'f'), undefined);
  assert.deepEqual(index.methodsOf('m'), []);
});

test('method index: adding or removing a body drops only the jump tables that mention it', () => {
  const declRange = nameAt(2, 8, 'run');
  const cls = mod(
    'C',
    'class',
    '/p/c.sv',
    [fn('run', 'function', declRange, { modifiers: { extern: true }, hasBody: false, declRange })],
    { range: range(0, 0, 5, 0) },
  );
  const callRange = nameAt(1, 2, 'run');
  const caller = mod('A', 'module', '/p/a.sv', [], {
    calls: [call('run', callRange)],
    range: range(0, 0, 3, 0),
  });
  const referencing = mod('R', 'module', '/p/r.sv', [], {
    refs: [ref('run', callRange, 'function')],
    range: range(0, 0, 3, 0),
  });
  const other = mod('B', 'module', '/p/b.sv', [], {
    calls: [call('stop', callRange)],
    range: range(0, 0, 3, 0),
  });

  const index = new HdlIndex();
  index.addModules('/p/c.sv', [cls]);
  index.addModules('/p/a.sv', [caller]);
  index.addModules('/p/r.sv', [referencing]);
  index.addModules('/p/b.sv', [other]);

  const srcA = 'module A;\nendmodule';
  const srcR = 'module R;\nendmodule';
  const srcB = 'module B;\nendmodule';
  const nameColumn = 7;
  index.lookupJump('/p/a.sv', srcA, 0, nameColumn);
  index.lookupJump('/p/r.sv', srcR, 0, nameColumn);
  index.lookupJump('/p/b.sv', srcB, 0, nameColumn);
  assert.equal(index.jumpTableCount, 3);
  assert.equal(index.jumpBuildCount, 3);

  const defRange = nameAt(1, 8, 'run');
  index.addModules('/p/c_impl.sv', [
    mod('impl', 'module', '/p/c_impl.sv', [
      fn('run', 'function', defRange, { ownerClass: 'C', hasBody: true, defRange }),
    ]),
  ]);

  assert.equal(index.jumpTableCount, 1);
  index.lookupJump('/p/a.sv', srcA, 0, nameColumn);
  assert.equal(index.jumpBuildCount, 4);
  index.lookupJump('/p/r.sv', srcR, 0, nameColumn);
  assert.equal(index.jumpBuildCount, 5);
  index.lookupJump('/p/b.sv', srcB, 0, nameColumn);
  assert.equal(index.jumpBuildCount, 5);

  index.removeFile('/p/c_impl.sv');
  assert.equal(index.jumpTableCount, 1);
  index.lookupJump('/p/a.sv', srcA, 0, nameColumn);
  assert.equal(index.jumpBuildCount, 6);
  index.lookupJump('/p/r.sv', srcR, 0, nameColumn);
  assert.equal(index.jumpBuildCount, 7);
  index.lookupJump('/p/b.sv', srcB, 0, nameColumn);
  assert.equal(index.jumpBuildCount, 7);
});
