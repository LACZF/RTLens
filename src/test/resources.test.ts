import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import { HdlIndex } from '../core/index';
import {
  collectRegisterDetailReportFor,
  collectResourceReportFor,
  renderRegisterDetailCsv,
  renderResourceCsv,
  type RegisterDeclarationDetail,
  type RegisterDetailReport,
  type ResourceReport,
} from '../core/resources';

const ROOT = path.resolve(__dirname, '..', '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'lib');

function indexFixtures(): HdlIndex {
  const index = new HdlIndex();
  for (const entry of fs.readdirSync(FIXTURES, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.(v|sv|svh|vh)$/.test(entry.name)) {
      continue;
    }
    const file = path.join(FIXTURES, entry.name);
    index.addFile(file, fs.readFileSync(file, 'utf8'));
  }
  return index;
}

function indexSource(src: string): HdlIndex {
  const index = new HdlIndex();
  index.addFile('/w/resources.sv', src);
  return index;
}

function report(index: HdlIndex, moduleName: string, fromFile?: string): ResourceReport {
  const result = collectResourceReportFor(index, moduleName, fromFile);
  assert.ok(result, `report for ${moduleName}`);
  return result;
}

function detailReport(index: HdlIndex, moduleName: string, fromFile?: string): RegisterDetailReport {
  const result = collectRegisterDetailReportFor(index, moduleName, fromFile);
  assert.ok(result, `detail report for ${moduleName}`);
  return result;
}

test('resources: control counts clocked state/cycle/busy, not combinational next_state/op outputs', () => {
  const index = indexFixtures();
  const r = report(index, 'control', path.join(FIXTURES, 'control.v'));
  assert.deepEqual(r.root.self, { registers: 3, bits: 6 });
  assert.deepEqual(r.root.total, { registers: 3, bits: 6 });
  assert.equal(r.root.instances, 0);
  assert.deepEqual(r.missingModules, []);
});

test('resources: chip_top aggregates the register file declared as a wire array', () => {
  const index = indexFixtures();
  const r = report(index, 'chip_top', path.join(FIXTURES, 'chip_top.v'));
  assert.deepEqual(r.totals, { registers: 7, bits: 38 });
  assert.equal(r.root.instances, 4);
  assert.deepEqual(r.root.self, { registers: 0, bits: 0 });

  const datapath = r.rows.find((row) => row.path === 'chip_top.u_dpath');
  assert.ok(datapath);
  assert.deepEqual(datapath!.self, { registers: 0, bits: 0 });
  assert.deepEqual(datapath!.submodules, { registers: 4, bits: 32 });
  assert.equal(datapath!.instances, 2);

  const regfile = r.rows.find((row) => row.path === 'chip_top.u_dpath.u_regfile');
  assert.ok(regfile);
  assert.deepEqual(regfile!.self, { registers: 4, bits: 32 });
  assert.deepEqual(regfile!.total, { registers: 4, bits: 32 });
});

test('resources: a type parameter follows the instantiated width', () => {
  const index = new HdlIndex();
  const file = path.join(ROOT, 'test', 'fixtures', 'sv.sv');
  index.addFile(file, fs.readFileSync(file, 'utf8'));
  const r = report(index, 'soc', file);
  const alu = r.rows.find((row) => row.path === 'soc.u_alu');
  assert.ok(alu);
  assert.deepEqual(alu!.self, { registers: 4, bits: 68 });
  assert.deepEqual(alu!.total, { registers: 4, bits: 68 });
});

test('resources: parameter overrides change the stored width', () => {
  const index = indexSource(`
module child #(parameter int WIDTH = 4) (input logic clk);
  logic [WIDTH-1:0] q;
  always_ff @(posedge clk) q <= '0;
endmodule

module top (input logic clk);
  child #(.WIDTH(16)) u_child (.clk(clk));
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.totals, { registers: 1, bits: 16 });
  assert.deepEqual(r.root.self, { registers: 0, bits: 0 });
});

test('resources: duplicate module names use the selected definition file', () => {
  const index = new HdlIndex();
  index.addFile(
    '/w/left/top.sv',
    `
module top #(parameter int WIDTH = 4) (input logic clk);
  logic [WIDTH-1:0] q;
  always_ff @(posedge clk) q <= '0;
endmodule
`,
  );
  index.addFile(
    '/w/right/top.sv',
    `
module top #(parameter int WIDTH = 16) (input logic clk);
  logic [WIDTH-1:0] q;
  always_ff @(posedge clk) q <= '0;
endmodule
`,
  );
  assert.deepEqual(report(index, 'top', '/w/left/top.sv').totals, { registers: 1, bits: 4 });
  assert.deepEqual(report(index, 'top', '/w/right/top.sv').totals, { registers: 1, bits: 16 });
});

test('resources: unpacked dimensions count elements, packed dimensions count bits', () => {
  const index = indexSource(`
module top (input logic clk);
  reg [7:0] mem [0:3];
  logic [3:0][7:0] packed_bus;
  always_ff @(posedge clk) begin
    mem[0] <= '0;
    packed_bus <= '0;
  end
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.root.self, { registers: 5, bits: 64 });
});

test('resources: a missing child is a miss row and stays in the parent total', () => {
  const index = indexSource(`
module top (input logic clk);
  missing u_missing ();
  child u_child (.clk(clk));
endmodule

module child #(parameter int WIDTH = 8) (input logic clk);
  logic [WIDTH-1:0] q;
  always_ff @(posedge clk) q <= '0;
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.totals, { registers: 1, bits: 8 });
  assert.deepEqual(r.missingModules, ['missing']);
  const missing = r.rows.find((row) => row.path === 'top.u_missing');
  assert.ok(missing);
  assert.equal(missing!.status, 'miss');
  assert.deepEqual(missing!.self, { registers: 0, bits: 0 });
  assert.deepEqual(missing!.missingModules, ['missing']);
});

test('resources: an output reg and its Verilog-1995 body declaration count once', () => {
  const index = indexSource(`
module top (output [7:0] q, input logic clk);
  reg [7:0] q;
  always_ff @(posedge clk) q <= '0;
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.root.self, { registers: 1, bits: 8 });
});

test('resources: CSV marks missing rows and keeps self and cumulative columns', () => {
  const index = indexSource(`
module top (input logic clk);
  child u_child (.clk(clk));
  missing u_missing ();
endmodule
module child (input logic clk);
  logic q;
  always_ff @(posedge clk) q <= '0;
endmodule
`);
  const csv = renderResourceCsv(report(index, 'top'), {
    displayFile: (file) => (file === '/w/resources.sv' ? 'resources.sv' : file),
  });
  const lines = csv.trimEnd().split('\n');
  assert.equal(
    lines[0],
    'path,module,file,depth,status,self_registers,self_register_bits,submodule_registers,submodule_register_bits,total_registers,total_register_bits,self_comb_depth,submodule_comb_depth,total_comb_depth,instances,missing_modules',
  );
  assert.deepEqual(lines[1], 'top,top,resources.sv,0,ok,0,0,1,1,1,1,0,0,0,2,missing');
  assert.equal(lines[2], 'top.u_child,child,resources.sv,1,ok,1,1,0,0,1,1,0,0,0,0,');
  assert.equal(lines[3], 'top.u_missing,missing,resources.sv,1,miss,0,0,0,0,0,0,0,0,0,0,missing');
});

test('resources: SystemVerilog logic and reg count only sequential state', () => {
  const index = indexSource(`
module top (
  input logic clk,
  input logic a,
  input logic b,
  output logic y,
  output logic q,
  output logic latch_q
);
  logic comb;
  logic seq;
  logic unused;
  reg comb_reg;
  reg seq_reg;

  always_comb begin
    comb = a & b;
    comb_reg = a | b;
    y = comb;
  end

  always @(a or b) comb_reg = a ^ b;

  always_latch if (a) latch_q <= b;

  always_ff @(posedge clk) begin
    seq <= a;
    seq_reg <= b;
    q <= seq;
  end
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.root.self, { registers: 4, bits: 4 });
  assert.deepEqual(r.root.total, { registers: 4, bits: 4 });
  assert.equal(r.root.selfCombDepth, 2);
});

test('resources: unique and priority if conditions are reads, not storage', () => {
  const index = indexSource(`
module top (
  input logic clk,
  input logic a,
  input logic d,
  output logic q,
  output logic q_priority
);
  logic en;
  logic pri_en;

  always_comb begin
    en = a;
    pri_en = ~a;
  end

  always_ff @(posedge clk) unique if (en) q <= d;
  always_ff @(posedge clk) priority if (pri_en) q_priority <= d;
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.root.self, { registers: 2, bits: 2 });
});

test('resources: blocking temporaries in a clocked block are combinational, not storage', () => {
  const index = indexSource(`
module top (input logic clk, input logic a, input logic b, output logic q);
  logic t, u;

  always_ff @(posedge clk) begin
    logic v;
    t = a & b;
    u = t | a;
    v = u;
    q <= v;
  end
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.root.self, { registers: 1, bits: 1 });
  assert.equal(r.root.selfCombDepth, 3);
});

test('resources: blocking writes observed outside the block are still state', () => {
  const index = indexSource(`
module top (
  input logic clk,
  input logic d,
  output logic q,
  output logic state_q
);
  logic state;

  always_ff @(posedge clk) begin
    q = d;
    state = d;
  end

  assign state_q = state;
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.root.self, { registers: 2, bits: 2 });
});

test('resources: a blocking self-update in a clocked block is state', () => {
  const index = indexSource(`
module top (input logic clk, output logic q);
  always_ff @(posedge clk) q = q + 1;
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.root.self, { registers: 1, bits: 1 });
});

test('resources: continuous assignment to logic is not storage', () => {
  const index = indexSource(`
module top (input logic a, output logic y);
  logic t;
  assign t = a;
  assign y = t;
endmodule
`);
  const r = report(index, 'top');
  assert.deepEqual(r.root.self, { registers: 0, bits: 0 });
  assert.equal(r.root.selfCombDepth, 2);
});

test('resources: combinational depth is the longest assignment chain', () => {
  const index = indexSource(`
module top (input logic a, input logic b, input logic c, output logic y);
  logic t, u;
  assign t = a & b;
  assign u = t | c;
  assign y = u;
endmodule
`);
  const r = report(index, 'top');
  assert.equal(r.root.selfCombDepth, 3);
  assert.equal(r.root.totalCombDepth, 3);
});

test('resources: hierarchy depth is the deepest combinational chain in the subtree', () => {
  const index = indexSource(`
module top (input logic a, output logic y);
  child u_child (.a(a), .y(y));
endmodule

module child (input logic a, output logic y);
  logic t;
  assign t = ~a;
  assign y = t;
endmodule
`);
  const r = report(index, 'top');
  assert.equal(r.root.selfCombDepth, 0);
  assert.equal(r.root.submoduleCombDepth, 2);
  assert.equal(r.root.totalCombDepth, 2);
});

test('resources: register detail reports module summary and declaration total bits', () => {
  const index = indexSource(`
module top (input logic clk, output logic [1:0] out_q);
  reg [7:0] mem [0:2];
  logic [3:0] packed_bus [0:1];

  always_ff @(posedge clk) begin
    mem[0] <= '0;
    packed_bus[0] <= '0;
    out_q <= '0;
  end
endmodule
`);
  const summary = report(index, 'top');
  const detail = detailReport(index, 'top');
  const moduleRows = detail.rows.filter((row) => row.rowKind === 'module');
  const declarations = detail.rows.filter(
    (row): row is RegisterDeclarationDetail => row.rowKind === 'register',
  );
  assert.deepEqual(detail.totals, summary.root.self);
  assert.equal(detail.rows.length, 4);
  assert.equal(moduleRows.length, 1);
  assert.deepEqual(
    [moduleRows[0].registers, moduleRows[0].bits],
    [6, 34],
  );
  assert.deepEqual(declarations.map((row) => row.declaration), ['mem', 'packed_bus', 'out_q']);
  assert.deepEqual(declarations.map((row) => row.registers), [1, 1, 1]);
  assert.deepEqual(declarations.map((row) => row.bits), [24, 8, 2]);
  assert.deepEqual(declarations.map((row) => row.origin), ['decl', 'decl', 'port']);
  assert.deepEqual(declarations.map((row) => row.kind), ['reg', 'reg', 'port']);
  assert.ok(declarations.every((row) => row.path === 'top' && row.depth === 0 && row.status === 'ok'));
  assert.ok(declarations.every((row) => row.file === '/w/resources.sv' && row.line > 0 && row.column > 0));
  assert.ok(declarations.every((row) => row.submoduleRegisters === 0 && row.submoduleRegisterBits === 0));
  assert.ok(declarations.every((row) => row.totalRegisters === 6 && row.totalRegisterBits === 34));
  assert.ok(declarations.every((row) => row.selfCombDepth === 0 && row.totalCombDepth === 0));
  assert.ok(declarations.every((row) => row.instances === 0 && row.missingModules.length === 0));
});

test('resources: register detail follows hierarchy parameter overrides and keeps missing modules', () => {
  const index = indexSource(`
module child #(parameter int WIDTH = 4, parameter int DEPTH = 2) (input logic clk);
  logic [WIDTH-1:0] q [0:DEPTH-1];
  always_ff @(posedge clk) q[0] <= '0;
endmodule

module top (input logic clk);
  child #(.WIDTH(16), .DEPTH(3)) u_child (.clk(clk));
  missing u_missing ();
  missing_b u_missing_b ();
endmodule
`);
  const summary = report(index, 'top');
  const detail = detailReport(index, 'top');
  const moduleRows = detail.rows.filter((row) => row.rowKind === 'module');
  const declarations = detail.rows.filter(
    (row): row is RegisterDeclarationDetail => row.rowKind === 'register',
  );
  assert.deepEqual(detail.totals, { registers: 3, bits: 48 });
  assert.deepEqual(detail.missingModules, summary.missingModules);
  assert.deepEqual(detail.missingModules, ['missing', 'missing_b']);
  assert.equal(detail.rows.length, 5);
  assert.deepEqual(moduleRows.map((row) => `${row.path}:${row.status}`), [
    'top:ok',
    'top.u_child:ok',
    'top.u_missing:miss',
    'top.u_missing_b:miss',
  ]);
  assert.deepEqual(
    moduleRows.map((row) => [row.registers, row.bits, row.totalRegisters, row.totalRegisterBits]),
    [
      [0, 0, 3, 48],
      [3, 48, 3, 48],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
  );
  assert.deepEqual(
    moduleRows.map((row) => row.missingModules),
    [
      ['missing', 'missing_b'],
      [],
      ['missing'],
      ['missing_b'],
    ],
  );
  assert.equal(declarations.length, 1);
  const [row] = declarations;
  assert.equal(row.path, 'top.u_child');
  assert.equal(row.declaration, 'q');
  assert.equal(row.moduleName, 'child');
  assert.equal(row.depth, 1);
  assert.equal(row.registers, 1);
  assert.equal(row.bits, 48);
  assert.equal(row.submoduleRegisters, 0);
  assert.equal(row.submoduleRegisterBits, 0);
  assert.equal(row.totalRegisters, 3);
  assert.equal(row.totalRegisterBits, 48);
  assert.equal(row.instances, 0);
  assert.deepEqual(row.missingModules, []);
});

test('resources: register detail CSV emits module summaries and declaration rows', () => {
  const index = indexSource(`
module child (input logic a, output logic y);
  logic t;
  assign t = ~a;
  assign y = t;
endmodule

module top (input logic clk, input logic a, output logic y);
  logic [3:0] q;
  child u_child (.a(a), .y(y));
  always_ff @(posedge clk) q <= '0;
endmodule
`);
  const csv = renderRegisterDetailCsv(detailReport(index, 'top'), {
    displayFile: (file) => (file === '/w/resources.sv' ? 'resources.sv' : file),
  });
  const lines = csv.trimEnd().split('\n');
  assert.equal(
    lines[0],
    'path,module,file,depth,status,self_registers,self_register_bits,submodule_registers,submodule_register_bits,total_registers,total_register_bits,self_comb_depth,submodule_comb_depth,total_comb_depth,instances,missing_modules',
  );
  assert.deepEqual(lines.slice(1), [
    'top,top,resources.sv,0,ok,1,4,0,0,1,4,0,2,2,1,',
    'top.q,top,resources.sv,0,ok,1,4,0,0,1,4,0,2,2,1,',
    'top.u_child,child,resources.sv,1,ok,0,0,0,0,0,0,2,0,2,0,',
  ]);
});
