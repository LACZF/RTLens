import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { makeSymbolId, type FunctionDecl, type Range } from '../core/ast';
import { parseSource } from '../core/parser';
import { scopeIndexOf } from '../core/scopeIndex';

const RANGE: Range = {
  start: { line: 3, character: 7 },
  end: { line: 3, character: 12 },
};

test('irmeta: makeSymbolId is deterministic and covers every id component', () => {
  const id = makeSymbolId('/w/a.sv', 'function', 'drive', RANGE);

  assert.equal(id, makeSymbolId('/w/a.sv', 'function', 'drive', { ...RANGE }));
  for (const piece of ['/w/a.sv', 'function', 'drive', '3:7', '3:12']) {
    assert.ok(id.includes(piece), `symbol id ${id} is missing ${piece}`);
  }

  const variants = [
    makeSymbolId('/w/b.sv', 'function', 'drive', RANGE),
    makeSymbolId('/w/a.sv', 'task', 'drive', RANGE),
    makeSymbolId('/w/a.sv', 'function', 'other', RANGE),
    makeSymbolId('/w/a.sv', 'function', 'drive', {
      start: { line: 4, character: 7 },
      end: RANGE.end,
    }),
    makeSymbolId('/w/a.sv', 'function', 'drive', {
      start: RANGE.start,
      end: { line: 3, character: 13 },
    }),
  ];
  for (const other of variants) {
    assert.notEqual(id, other);
  }
});

test('irmeta: methodsByName keeps every same-named subroutine, funcs stays first-wins', () => {
  const src = `
module m;
  function int f(input int a);
  endfunction
endmodule
`;
  const mod = parseSource('/w/m.sv', src).modules.find((m) => m.name === 'm');
  assert.ok(mod);
  const first = mod.funcs[0];
  assert.ok(first);

  const second: FunctionDecl = {
    ...first,
    range: { start: { line: 5, character: 2 }, end: { line: 6, character: 13 } },
    nameRange: { start: { line: 5, character: 15 }, end: { line: 5, character: 16 } },
  };
  mod.funcs.push(second);

  const index = scopeIndexOf(mod);
  assert.equal(index.funcs.get('f'), first);
  assert.deepEqual(index.methodsByName?.get('f'), [first, second]);
});

test('irmeta: argsByType records user and interface argument types', () => {
  const src = `
interface bus_if;
endinterface

module m;
  function int drive(input item_t it, input bus_if bus);
  endfunction
endmodule
`;
  const mod = parseSource('/w/m.sv', src).modules.find((m) => m.name === 'm');
  assert.ok(mod);
  const arg = mod.funcs[0]?.args[0];
  assert.ok(arg);

  const index = scopeIndexOf(mod);
  assert.deepEqual(index.argsByType?.get('item_t'), { name: 'item_t', kind: 'user' });
  assert.deepEqual(index.argsByType?.get('bus_if'), { name: 'bus_if', kind: 'interface' });
  assert.equal(index.args.get('it'), arg);
});
