import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const configPath = path.resolve(__dirname, '../../language-configuration.json');
const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
  indentationRules: { increaseIndentPattern: string; decreaseIndentPattern: string };
};

const inc = new RegExp(cfg.indentationRules.increaseIndentPattern);
const dec = new RegExp(cfg.indentationRules.decreaseIndentPattern);

function check(line: string, ei: boolean, ed: boolean): void {
  assert.equal(inc.test(line), ei, `increaseIndentPattern: ${JSON.stringify(line)}`);
  assert.equal(dec.test(line), ed, `decreaseIndentPattern: ${JSON.stringify(line)}`);
}

test('language config: block keywords increase indent', () => {
  check('module foo (', true, false);
  check('endmodule', false, true);
  check('  begin', true, false);
  check('  end', false, true);
  check('  always @(posedge clk) begin', true, false);
  check('  function void f();', true, false);
  check('  endfunction', false, true);
  check('  interface foo;', true, false);
  check('  endinterface', false, true);
  check('  case (x)', true, false);
  check('  casez (x)', true, false);
  check('  casex (x)', true, false);
  check('  endcase', false, true);
  check('  fork', true, false);
  check('  join', false, true);
  check('  join_any', false, true);
  check('  join_none', false, true);
  check('  generate', true, false);
  check('  endgenerate', false, true);
  check('  task t;', true, false);
  check('  endtask', false, true);
  check('  class C;', true, false);
  check('  endclass', false, true);
  check('  package p;', true, false);
  check('  endpackage', false, true);
});

test('language config: else-begin is both decrease and increase', () => {
  check('  end else begin', true, true);
});

test('language config: comments and plain statements do not change indent', () => {
  check('  // begin', false, false);
  check('  assign x = y;', false, false);
  check('  wire a;', false, false);
  check('  busy  <= (state == ST_RUN);', false, false);
  check('  else                cycle <= cycle + 3\'d1;', false, false);
  check('  foo(bar);', false, false);
});

test('language config: unclosed delimiters increase indent until closed', () => {
  check('  foo(bar,', true, false);
  check('  foo[', true, false);
});
