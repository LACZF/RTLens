// allow: SIZE_OK — the task confines the new schema tests to this file; hand-built IR fixtures are verbose.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import type { CallSite, FunctionDecl, ModuleDef, PortDecl, Range } from '../core/ast';
import { HdlIndex } from '../core/index';
import { hashText, type FileInput } from '../core/relations';
import {
  buildIndexDatabase,
  indexDbStats,
  INDEX_DB_VERSION,
  parseIndexDatabase,
  serializeIndexDatabase,
  type IndexSource,
} from '../core/indexDb';

const ROOT = path.resolve(__dirname, '..', '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures');

const TOP = '/ws/top.v';
const LEAF = '/ws/leaf.v';
const TOP_SRC =
  'module top(input wire x, output wire y); leaf u (.a (x), .s (y)); endmodule\n';
const LEAF_SRC = 'module leaf(input wire a, output wire s); assign s = a; endmodule\n';

const RANGE: Range = {
  start: { line: 4, character: 2 },
  end: { line: 4, character: 7 },
};
const CALL_RANGE: Range = {
  start: { line: 5, character: 4 },
  end: { line: 5, character: 16 },
};
const DEF_RANGE: Range = {
  start: { line: 9, character: 2 },
  end: { line: 11, character: 13 },
};

function makeArg(name: string): PortDecl {
  return {
    name,
    declName: name,
    direction: 'input',
    dataType: { t: 'unknown' },
    range: RANGE,
    nameRange: RANGE,
    ansi: true,
  };
}

function makeFunction(over: Partial<FunctionDecl> & Pick<FunctionDecl, 'name' | 'kind'>): FunctionDecl {
  const base: FunctionDecl = {
    name: over.name,
    kind: over.kind,
    args: [],
    range: RANGE,
    nameRange: RANGE,
  };
  return Object.assign(base, over);
}

function makeModule(over: Partial<ModuleDef> & Pick<ModuleDef, 'name' | 'kind' | 'file'>): ModuleDef {
  const base: ModuleDef = {
    name: over.name,
    kind: over.kind,
    file: over.file,
    range: RANGE,
    nameRange: RANGE,
    portOrder: [],
    ports: [],
    params: [],
    decls: [],
    funcs: [],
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
    startLine: 1,
  };
  return Object.assign(base, over);
}

function makeCall(over: Partial<CallSite> & Pick<CallSite, 'name' | 'fullPath'>): CallSite {
  const base: CallSite = {
    name: over.name,
    fullPath: over.fullPath,
    range: CALL_RANGE,
    callRange: CALL_RANGE,
    argCount: 0,
  };
  return Object.assign(base, over);
}

function stubIndex(defs: ModuleDef[]): IndexSource {
  return {
    modulesInFile: (file) => defs.filter((def) => def.file === file),
    resolveModule: (name) => defs.find((def) => def.name === name),
  };
}

function inputFor(file: string): FileInput {
  return { file, rel: path.basename(file), hash: 'h' };
}

function sample(): { index: HdlIndex; inputs: FileInput[] } {
  const index = new HdlIndex();
  index.addFile(TOP, TOP_SRC);
  index.addFile(LEAF, LEAF_SRC);
  const inputs: FileInput[] = [
    { file: TOP, rel: 'top.v', hash: hashText(TOP_SRC) },
    { file: LEAF, rel: 'leaf.v', hash: hashText(LEAF_SRC) },
  ];
  return { index, inputs };
}

test('indexDb: the database lists files, modules, ports and instantiation edges', () => {
  const { index, inputs } = sample();
  const db = buildIndexDatabase(index, inputs, '2026-01-01T00:00:00Z', 'fp');
  assert.equal(db.version, INDEX_DB_VERSION);
  assert.equal(INDEX_DB_VERSION, 2);
  assert.equal(db.generatedAt, '2026-01-01T00:00:00Z');
  assert.equal(db.source, 'fp');

  assert.deepEqual(Object.keys(db.files), ['leaf.v', 'top.v']);
  assert.deepEqual(Object.keys(db.modules), ['leaf', 'top']);
  assert.deepEqual(db.files['top.v'].modules, ['top']);
  assert.equal(db.files['top.v'].hash, hashText(TOP_SRC));

  const top = db.modules['top'];
  assert.deepEqual(top.portOrder, ['x', 'y']);
  assert.deepEqual(top.ports.map((p) => p.direction), ['input', 'output']);
  assert.equal(top.instances.length, 1);
  assert.equal(top.instances[0].m, 'leaf');
  assert.equal(top.instances[0].i, 'u');
  assert.equal(top.instances[0].ok, true, 'the child module resolves');
  assert.deepEqual(top.methods, []);
  assert.deepEqual(top.calls, []);
  assert.equal(top.classMeta, undefined);
  assert.equal(db.methods, undefined);

  assert.equal(db.modules['leaf'].instances.length, 0);
  assert.ok(db.modules['leaf'].refs > 0, 'the assign reads signals');
});

test('indexDb: an unresolved instantiation is still recorded, flagged not ok', () => {
  const index = new HdlIndex();
  index.addFile('/ws/solo.v', 'module solo; missing u (); endmodule\n');
  const db = buildIndexDatabase(index, [{ file: '/ws/solo.v', rel: 'solo.v', hash: 'h' }], '', '');
  assert.equal(db.modules['solo'].instances[0].ok, false);
});

test('indexDb: stats count files, modules, ports and instances', () => {
  const { index, inputs } = sample();
  const db = buildIndexDatabase(index, inputs, '', '');
  assert.deepEqual(indexDbStats(db), { files: 2, modules: 2, ports: 4, instances: 1 });
  assert.deepEqual(indexDbStats(undefined), { files: 0, modules: 0, ports: 0, instances: 0 });
});

test('indexDb: in-class methods record ranges, modifiers, arguments and calls', () => {
  const call = makeCall({
    name: 'helper',
    fullPath: 'this.helper',
    argCount: 1,
    owner: 'drive',
    ownerRange: RANGE,
    receiverPath: ['this'],
    callKind: 'this',
    targetSymbolId: 'id-helper',
  });
  const drive = makeFunction({
    name: 'drive',
    kind: 'function',
    methodKind: 'function',
    ownerClass: 'C',
    symbolId: 'id-drive',
    modifiers: { virtual: true, protected: true, automatic: true },
    declRange: RANGE,
    hasBody: true,
    args: [makeArg('src')],
    calls: [call],
  });
  const cls = makeModule({
    name: 'C',
    kind: 'class',
    file: '/ws/c.sv',
    superClass: 'Base',
    classMeta: {
      extendsName: 'Base',
      implementsNames: ['Iface', 'Other'],
      isVirtual: true,
    },
    funcs: [drive],
  });
  const db = buildIndexDatabase(stubIndex([cls]), [inputFor(cls.file)], 'now', 'fp');

  const expectedCall = {
    n: 'helper',
    p: 'this.helper',
    r: CALL_RANGE,
    cr: CALL_RANGE,
    ac: 1,
    o: 'drive',
    or: RANGE,
    rp: ['this'],
    ck: 'this',
    t: 'id-helper',
  };
  const expectedMethod = {
    name: 'drive',
    kind: 'function',
    owner: 'C',
    id: 'id-drive',
    decl: RANGE,
    hasBody: true,
    mods: ['virtual', 'protected', 'automatic'],
    args: ['src'],
    calls: [expectedCall],
  };
  const expectedModule = {
    kind: 'class',
    nameRange: RANGE,
    ports: [],
    portOrder: [],
    params: [],
    decls: [],
    refs: 0,
    includes: [],
    instances: [],
    methods: [expectedMethod],
    calls: [],
    classMeta: { extends: 'Base', implements: ['Iface', 'Other'], virtual: true },
  };

  assert.deepEqual(db.modules['C'], expectedModule);
  assert.deepEqual(db.modules['C'].methods, [expectedMethod]);
  assert.deepEqual(db.modules['C'].classMeta, {
    extends: 'Base',
    implements: ['Iface', 'Other'],
    virtual: true,
  });
  assert.equal(db.methods, undefined);
  assert.equal(JSON.stringify(db.modules['C']), JSON.stringify(expectedModule));
  assert.deepEqual(parseIndexDatabase(serializeIndexDatabase(db)), db);
});

test('indexDb: an out-of-class body is re-keyed by symbol id, not folded into its host module', () => {
  const declaration = makeFunction({
    name: 'f',
    kind: 'task',
    methodKind: 'task',
    ownerClass: 'C',
    symbolId: 'id-f',
    declRange: RANGE,
    hasBody: false,
    modifiers: { extern: true },
  });
  const body = makeFunction({
    name: 'f',
    kind: 'task',
    methodKind: 'task',
    ownerClass: 'C',
    symbolId: 'id-f',
    declRange: RANGE,
    defRange: DEF_RANGE,
    hasBody: true,
  });
  const cls = makeModule({ name: 'C', kind: 'class', file: '/ws/c.sv', funcs: [declaration] });
  const impl = makeModule({ name: 'impl', kind: 'module', file: '/ws/impl.sv', funcs: [body] });
  const db = buildIndexDatabase(
    stubIndex([cls, impl]),
    [inputFor(cls.file), inputFor(impl.file)],
    'now',
    'fp',
  );

  assert.deepEqual(db.modules['C'].methods.map((method) => [method.id, method.hasBody]), [
    ['id-f', false],
  ]);
  assert.deepEqual(db.modules['impl'].methods, []);

  const expectedBody = {
    name: 'f',
    kind: 'task',
    owner: 'C',
    id: 'id-f',
    decl: RANGE,
    body: DEF_RANGE,
    hasBody: true,
    args: [],
    calls: [],
  };
  assert.deepEqual(db.methods, { 'id-f': expectedBody });
  assert.equal(JSON.stringify(db.methods), JSON.stringify({ 'id-f': expectedBody }));
  assert.deepEqual(parseIndexDatabase(serializeIndexDatabase(db)), db);
});

test('indexDb: the top-level methods map is key-sorted', () => {
  const makeBody = (name: string, id: string): FunctionDecl =>
    makeFunction({
      name,
      kind: 'function',
      methodKind: 'function',
      ownerClass: 'C',
      symbolId: id,
      defRange: DEF_RANGE,
      hasBody: true,
    });
  const zed = makeBody('zed', 'id-z');
  const alpha = makeBody('alpha', 'id-a');
  const host = makeModule({ name: 'host', kind: 'module', file: '/ws/host.sv', funcs: [zed, alpha] });
  const db = buildIndexDatabase(stubIndex([host]), [inputFor(host.file)], '', '');

  assert.deepEqual(Object.keys(db.methods ?? {}), ['id-a', 'id-z']);
});

test('indexDb: module-level qualified calls keep package path, hint and target', () => {
  const check = makeCall({
    name: 'check',
    fullPath: 'pkg::check',
    argCount: 2,
    callKind: 'pkg',
    resolveHint: 'header-default',
    targetSymbolId: 'id-check',
  });
  const mod = makeModule({ name: 'm', kind: 'module', file: '/ws/m.sv', calls: [check] });
  const db = buildIndexDatabase(stubIndex([mod]), [inputFor(mod.file)], '', '');

  assert.deepEqual(db.modules['m'].calls, [
    {
      n: 'check',
      p: 'pkg::check',
      r: CALL_RANGE,
      cr: CALL_RANGE,
      ac: 2,
      ck: 'pkg',
      rh: 'header-default',
      t: 'id-check',
    },
  ]);
  assert.deepEqual(db.modules['m'].methods, []);
});

test('indexDb: typed receiver calls record the receiver path and owner range', () => {
  const send = makeCall({
    name: 'send',
    fullPath: 'env.agent.send',
    argCount: 1,
    owner: 'run',
    ownerRange: RANGE,
    receiverPath: ['env', 'agent'],
    callKind: 'method',
    targetSymbolId: 'id-send',
  });
  const bare = makeCall({
    name: 'ext_task',
    fullPath: 'ext_task',
    owner: 'run',
    ownerRange: RANGE,
    callKind: 'plain',
    resolveHint: 'external-bare-task',
  });
  const run = makeFunction({
    name: 'run',
    kind: 'task',
    methodKind: 'task',
    ownerClass: 'C',
    symbolId: 'id-run',
    calls: [send, bare],
  });
  const cls = makeModule({ name: 'C', kind: 'class', file: '/ws/c.sv', funcs: [run] });
  const db = buildIndexDatabase(stubIndex([cls]), [inputFor(cls.file)], '', '');

  assert.deepEqual(db.modules['C'].methods[0].calls, [
    {
      n: 'send',
      p: 'env.agent.send',
      r: CALL_RANGE,
      cr: CALL_RANGE,
      ac: 1,
      o: 'run',
      or: RANGE,
      rp: ['env', 'agent'],
      ck: 'method',
      t: 'id-send',
    },
    {
      n: 'ext_task',
      p: 'ext_task',
      r: CALL_RANGE,
      cr: CALL_RANGE,
      ac: 0,
      o: 'run',
      or: RANGE,
      ck: 'plain',
      rh: 'external-bare-task',
    },
  ]);
});

test('indexDb: serialize and parse round-trip, parse rejects junk and stale versions', () => {
  const { index, inputs } = sample();
  const db = buildIndexDatabase(index, inputs, 'now', 'fp');
  assert.deepEqual(parseIndexDatabase(serializeIndexDatabase(db)), db);
  assert.equal(parseIndexDatabase('nope'), undefined);
  assert.equal(parseIndexDatabase(JSON.stringify({ version: 1, files: {}, modules: {} })), undefined);
  assert.equal(parseIndexDatabase(JSON.stringify({ version: 999, files: {}, modules: {} })), undefined);
  assert.equal(parseIndexDatabase(JSON.stringify({ version: INDEX_DB_VERSION })), undefined);
  assert.equal(
    parseIndexDatabase(JSON.stringify({ version: INDEX_DB_VERSION, files: {}, modules: {}, methods: [] })),
    undefined,
  );
});

test('indexDb: the artifact conceals no fixture dependencies', () => {
  // Build over the real fixtures too, so a change to the parser's instance or
  // port shape is caught here and not only in the synthetic cases above.
  const index = new HdlIndex();
  const dir = path.join(FIXTURES, 'lib');
  const inputs: FileInput[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!/\.(v|sv|svh|vh)$/.test(name)) {
      continue;
    }
    const file = path.join(dir, name);
    const src = fs.readFileSync(file, 'utf8');
    index.addFile(file, src);
    inputs.push({ file, rel: name, hash: hashText(src) });
  }
  const db = buildIndexDatabase(index, inputs, '', '');
  assert.ok(db.modules['chip_top'], 'the fixture top is present');
  const stats = indexDbStats(db);
  assert.ok(stats.modules > 0 && stats.instances > 0, 'the design has modules and wiring');
});
