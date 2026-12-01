import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { makeSymbolId, type Range } from '../core/ast';
import { parseSource } from '../core/parser';

const FILE = '/w/parser-metadata.sv';

const SOURCE = `package pkg_meta;
  function automatic int drive_pkg(input int x);
    return x + 1;
  endfunction
endpackage

virtual class BaseMeta;
  function void base_ping();
  endfunction
endclass

interface class IfaceMeta;
  pure virtual function void req_pure();
endclass

class MetaC extends BaseMeta implements IfaceMeta;
  extern function void run_ext();
  extern task tick_task();
  function new();
  endfunction
  virtual protected static function void helper_m();
  endfunction
  local automatic task step_task();
  endtask
  function void caller_m();
    this.helper_m();
    super.base_ping();
    pkg_meta::drive_pkg(1);
    obj.inner.leaf(2);
    fire_external;
  endfunction
endclass

function void MetaC::run_ext();
endfunction
`;

/** Source range of the `occurrence`-th exact occurrence of a single-line word. */
function rangeOf(source: string, text: string, occurrence = 0): Range {
  let from = 0;
  let index = -1;
  for (let k = 0; k <= occurrence; k++) {
    index = source.indexOf(text, from);
    assert.notEqual(index, -1, `source contains occurrence ${occurrence} of "${text}"`);
    from = index + 1;
  }
  const before = source.slice(0, index);
  const line = before.split('\n').length - 1;
  const character = index - (before.lastIndexOf('\n') + 1);
  return {
    start: { line, character },
    end: { line, character: character + text.length },
  };
}

function moduleNamed(name: string) {
  const mod = parseSource(FILE, SOURCE).modules.find((m) => m.name === name);
  assert.ok(mod, `module ${name} is parsed`);
  return mod;
}

function methodNamed(moduleName: string, methodName: string) {
  const fn = moduleNamed(moduleName).funcs.find((f) => f.name === methodName);
  assert.ok(fn, `method ${methodName} is parsed in ${moduleName}`);
  return fn;
}

test('parser metadata: package function carries identity and one body site', () => {
  const name = rangeOf(SOURCE, 'drive_pkg');
  const fn = methodNamed('pkg_meta', 'drive_pkg');

  assert.equal(fn.methodKind, 'function');
  assert.equal(fn.modifiers, undefined);
  assert.equal(fn.ownerClass, undefined);
  assert.deepEqual(fn.declRange, name);
  assert.equal(fn.defRange, undefined);
  assert.equal(fn.hasBody, true);
  assert.equal(fn.symbolId, makeSymbolId(FILE, 'function', 'drive_pkg', name));
});

test('parser metadata: class modifiers are read from the declaration header', () => {
  const base = moduleNamed('BaseMeta');
  assert.deepEqual(base.classMeta, { isVirtual: true });

  const iface = moduleNamed('IfaceMeta');
  assert.deepEqual(iface.classMeta, { isInterfaceClass: true });

  const derived = moduleNamed('MetaC');
  assert.deepEqual(derived.classMeta, {
    extendsName: 'BaseMeta',
    implementsNames: ['IfaceMeta'],
  });
});

test('parser metadata: a pure virtual interface method has a declaration but no body', () => {
  const name = rangeOf(SOURCE, 'req_pure');
  const fn = methodNamed('IfaceMeta', 'req_pure');

  assert.equal(fn.methodKind, 'function');
  assert.equal(fn.ownerClass, 'IfaceMeta');
  assert.deepEqual(fn.modifiers, { virtual: true, pureVirtual: true });
  assert.deepEqual(fn.declRange, name);
  assert.equal(fn.defRange, undefined);
  assert.equal(fn.hasBody, false);
  assert.equal(fn.symbolId, makeSymbolId(FILE, 'function', 'IfaceMeta::req_pure', name));
});

test('parser metadata: extern declaration and out-of-class body keep both sites', () => {
  const decl = rangeOf(SOURCE, 'run_ext', 0);
  const body = rangeOf(SOURCE, 'run_ext', 1);
  const fn = methodNamed('MetaC', 'run_ext');

  assert.equal(fn.methodKind, 'function');
  assert.equal(fn.ownerClass, 'MetaC');
  assert.deepEqual(fn.modifiers, { extern: true });
  assert.deepEqual(fn.declRange, decl);
  assert.deepEqual(fn.defRange, body);
  assert.equal(fn.hasBody, true);
  assert.equal(fn.symbolId, makeSymbolId(FILE, 'function', 'MetaC::run_ext', decl));
});

test('parser metadata: bare task declaration and qualifier-heavy methods', () => {
  const taskName = rangeOf(SOURCE, 'tick_task');
  const task = methodNamed('MetaC', 'tick_task');
  assert.equal(task.methodKind, 'task');
  assert.equal(task.ownerClass, 'MetaC');
  assert.deepEqual(task.modifiers, { extern: true });
  assert.deepEqual(task.declRange, taskName);
  assert.equal(task.defRange, undefined);
  assert.equal(task.hasBody, false);
  assert.equal(task.symbolId, makeSymbolId(FILE, 'task', 'MetaC::tick_task', taskName));

  const helperName = rangeOf(SOURCE, 'helper_m', 0);
  const helper = methodNamed('MetaC', 'helper_m');
  assert.equal(helper.methodKind, 'function');
  assert.deepEqual(helper.modifiers, { virtual: true, protected: true, static: true });
  assert.deepEqual(helper.declRange, helperName);
  assert.equal(helper.defRange, undefined);
  assert.equal(helper.hasBody, true);

  const stepName = rangeOf(SOURCE, 'step_task');
  const step = methodNamed('MetaC', 'step_task');
  assert.equal(step.methodKind, 'task');
  assert.deepEqual(step.modifiers, { local: true, automatic: true });
  assert.deepEqual(step.declRange, stepName);
  assert.equal(step.defRange, undefined);
  assert.equal(step.hasBody, true);

  const ctorName = rangeOf(SOURCE, 'new');
  const ctor = methodNamed('MetaC', 'new');
  assert.equal(ctor.methodKind, 'constructor');
  assert.equal(ctor.modifiers, undefined);
  assert.deepEqual(ctor.declRange, ctorName);
  assert.equal(ctor.defRange, undefined);
  assert.equal(ctor.hasBody, true);
  assert.equal(ctor.symbolId, makeSymbolId(FILE, 'constructor', 'MetaC::new', ctorName));
});

test('parser metadata: calls carry receiver, kind, hint, and local target identity', () => {
  const caller = methodNamed('MetaC', 'caller_m');
  const calls = caller.calls ?? [];
  assert.equal(calls.length, 5);

  const helperName = rangeOf(SOURCE, 'helper_m', 0);
  const pkgName = rangeOf(SOURCE, 'drive_pkg');
  const helperSymbol = makeSymbolId(FILE, 'function', 'MetaC::helper_m', helperName);
  const pkgSymbol = makeSymbolId(FILE, 'function', 'drive_pkg', pkgName);

  const thisCall = calls.find((c) => c.name === 'helper_m');
  assert.ok(thisCall);
  assert.equal(thisCall.fullPath, 'this.helper_m');
  assert.deepEqual(thisCall.receiverPath, ['this']);
  assert.equal(thisCall.callKind, 'this');
  assert.equal(thisCall.targetSymbolId, helperSymbol);
  assert.equal(thisCall.resolveHint, undefined);

  const superCall = calls.find((c) => c.name === 'base_ping');
  assert.ok(superCall);
  assert.equal(superCall.fullPath, 'super.base_ping');
  assert.deepEqual(superCall.receiverPath, ['super']);
  assert.equal(superCall.callKind, 'super');
  assert.equal(superCall.targetSymbolId, undefined);

  const pkgCall = calls.find((c) => c.name === 'drive_pkg');
  assert.ok(pkgCall);
  assert.equal(pkgCall.fullPath, 'pkg_meta::drive_pkg');
  assert.equal(pkgCall.receiverPath, undefined);
  assert.equal(pkgCall.callKind, 'pkg');
  assert.equal(pkgCall.targetSymbolId, pkgSymbol);

  const methodCall = calls.find((c) => c.name === 'leaf');
  assert.ok(methodCall);
  assert.equal(methodCall.fullPath, 'obj.inner.leaf');
  assert.deepEqual(methodCall.receiverPath, ['obj', 'inner']);
  assert.equal(methodCall.callKind, 'method');
  assert.equal(methodCall.targetSymbolId, undefined);

  const bareCall = calls.find((c) => c.name === 'fire_external');
  assert.ok(bareCall);
  assert.equal(bareCall.fullPath, 'fire_external');
  assert.equal(bareCall.receiverPath, undefined);
  assert.equal(bareCall.callKind, 'plain');
  assert.equal(bareCall.resolveHint, 'external-bare-task');
  assert.equal(bareCall.targetSymbolId, undefined);
});

test('parser metadata: truncated source still yields partial IR without throwing', () => {
  const broken = `class Trunc;
  extern function void open_ended(
  function void half();
`;
  const result = parseSource('/w/broken.sv', broken);
  assert.equal(result.modules.length, 1);
  assert.equal(result.modules[0].name, 'Trunc');
});
