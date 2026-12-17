import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Module } from 'node:module';
import type * as vscodeApi from 'vscode';
import { vscode } from './vscodeStub';

function hasLoad(value: unknown): value is { _load: (request: string, ...rest: unknown[]) => unknown } {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return false;
  return '_load' in value && typeof value._load === 'function';
}

const loader = Module;
assert.ok(hasLoad(loader));
const originalLoad = loader._load;
loader._load = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscode : originalLoad(request, ...rest);
};

function makeDoc(lines: string[]): vscodeApi.TextDocument {
  return {
    lineCount: lines.length,
    lineAt: (line: number) => ({ text: lines[line] ?? '' }),
  } as unknown as vscodeApi.TextDocument;
}

test('block completion: begin suggests matching end', async () => {
  const { HdlBlockCompletionProvider } = await import('../vscode/blockCompletion');
  const provider = new HdlBlockCompletionProvider();
  const doc = makeDoc(['  beg']);
  const items = provider.provideCompletionItems(doc, new vscode.Position(0, 5)) as vscodeApi.CompletionItem[];
  const begin = items.find((item) => item.label === 'begin');
  assert.ok(begin);
  const insert = begin.insertText as vscodeApi.SnippetString;
  assert.match(insert.value, /^begin\n\t\$0\nend$/);
});

test('block completion: skips closing when next token is already an end keyword', async () => {
  const { HdlBlockCompletionProvider } = await import('../vscode/blockCompletion');
  const provider = new HdlBlockCompletionProvider();
  const doc = makeDoc(['  beg', '  end']);
  const items = provider.provideCompletionItems(doc, new vscode.Position(0, 5)) as vscodeApi.CompletionItem[];
  const begin = items.find((item) => item.label === 'begin');
  assert.ok(begin);
  assert.equal(begin.insertText, 'begin');
});

test('block completion: preselects the block item when the keyword is complete', async () => {
  const { HdlBlockCompletionProvider } = await import('../vscode/blockCompletion');
  const provider = new HdlBlockCompletionProvider();
  const doc = makeDoc(['  begin']);
  const items = provider.provideCompletionItems(doc, new vscode.Position(0, 7)) as vscodeApi.CompletionItem[];
  const begin = items.find((item) => item.label === 'begin');
  assert.ok(begin);
  assert.equal(begin.preselect, true);
  const insert = begin.insertText as vscodeApi.SnippetString;
  assert.match(insert.value, /^begin\n\t\$0\nend$/);
});

test('block completion: ignores comment context', async () => {
  const { HdlBlockCompletionProvider } = await import('../vscode/blockCompletion');
  const provider = new HdlBlockCompletionProvider();
  const doc = makeDoc(['  // beg']);
  const items = provider.provideCompletionItems(doc, new vscode.Position(0, 8)) as vscodeApi.CompletionItem[];
  assert.equal(items.length, 0);
});

test('block completion: covers configured block openings', async () => {
  const { HdlBlockCompletionProvider } = await import('../vscode/blockCompletion');
  const provider = new HdlBlockCompletionProvider();
  const opens = [
    'begin','fork','case','casex','casez','class','clocking','config','covergroup','function','generate',
    'interface','module','macromodule','package','primitive','program','property','sequence','specify','table','task',
    'checker','randcase','randsequence',
  ];
  for (const open of opens) {
    const doc = makeDoc([open.slice(0, 2)]);
    const items = provider.provideCompletionItems(doc, new vscode.Position(0, 2)) as vscodeApi.CompletionItem[];
    assert.ok(items.some((i) => i.label === open), `missing ${open}`);
  }
});

test('block opener detection ignores comments and strings', async () => {
  const { closesForOpener } = await import('../vscode/blockCompletion');
  assert.deepEqual(closesForOpener('  begin'), ['end']);
  assert.deepEqual(closesForOpener('  begin // done'), ['end']);
  assert.deepEqual(closesForOpener('// begin'), []);
  assert.deepEqual(closesForOpener('"begin"'), []);
  assert.deepEqual(closesForOpener('end'), []);
  assert.deepEqual(closesForOpener('case (sel)'), ['endcase']);
  assert.deepEqual(closesForOpener('fork'), ['join', 'join_any', 'join_none']);
});

test('close insertion aligns with opener indentation', async () => {
  const { closeInsertion } = await import('../vscode/blockCompletion');
  assert.equal(closeInsertion('\tbegin', 'end'), '\n\tend');
});

type EnterResult = { lines: string[]; selection?: vscodeApi.Selection };

async function pressEnterAfter(opener: string, indent: string, below?: string): Promise<EnterResult> {
  const lines = below === undefined ? [opener] : [opener, below];
  const doc = {
    languageId: 'verilog',
    uri: { scheme: 'file', fsPath: '/tmp/a.v', path: '/tmp/a.v', toString: () => 'file:///tmp/a.v' },
    get lineCount() {
      return lines.length;
    },
    lineAt: (line: number) => ({ text: lines[line] ?? '' }),
  };
  let selection: vscodeApi.Selection = new vscode.Selection(
    new vscode.Position(0, opener.length),
    new vscode.Position(0, opener.length),
  );
  const editor = {
    document: doc,
    get selection() {
      return selection;
    },
    set selection(value: vscodeApi.Selection) {
      selection = value;
    },
    get selections() {
      return [selection];
    },
    edit(cb: (builder: { insert: (p: vscodeApi.Position, text: string) => void }) => void): Promise<boolean> {
      let at: vscodeApi.Position | undefined;
      let text = '';
      cb({
        insert(p, value) {
          at = p;
          text = value;
        },
      });
      if (at) {
        const line = lines[at.line];
        const joined = line.slice(0, at.character) + text + line.slice(at.character);
        lines.splice(at.line, 1, ...joined.split('\n'));
      }
      return Promise.resolve(true);
    },
  };
  vscode.window.activeTextEditor = editor as unknown as vscodeApi.TextEditor;

  // Stand in for VS Code's default Enter command: newline plus auto-indent.
  vscode.commands.registerCommand('default:type', (args: { text: string }) => {
    const at = editor.selection.active;
    const line = lines[at.line];
    const entered = args.text + indent;
    const joined = line.slice(0, at.character) + entered + line.slice(at.character);
    lines.splice(at.line, 1, ...joined.split('\n'));
    const caret = new vscode.Position(at.line + 1, indent.length);
    editor.selection = new vscode.Selection(caret, caret);
  });

  await vscode.commands.executeCommand('type', { text: '\n' });
  return { lines, selection };
}

test('enter after an opener inserts its close on its own line', async () => {
  const { registerBlockCompletions } = await import('../vscode/blockCompletion');
  const subscriptions: { dispose(): void }[] = [];
  registerBlockCompletions({ subscriptions } as unknown as vscodeApi.ExtensionContext);

  const begin = await pressEnterAfter('  begin', '  ');
  assert.deepEqual(begin.lines, ['  begin', '  ', '  end']);
  assert.ok(begin.selection);
  assert.equal(begin.selection.start.line, 1);
  assert.equal(begin.selection.start.character, 2);

  assert.deepEqual((await pressEnterAfter('  case (sel)', '  ')).lines, ['  case (sel)', '  ', '  endcase']);
  assert.deepEqual((await pressEnterAfter('\tfork', '\t')).lines, ['\tfork', '\t', '\tjoin']);
  assert.deepEqual((await pressEnterAfter('  generate', '  ')).lines, ['  generate', '  ', '  endgenerate']);
});

test('enter keeps an existing close below', async () => {
  const { registerBlockCompletions } = await import('../vscode/blockCompletion');
  const subscriptions: { dispose(): void }[] = [];
  registerBlockCompletions({ subscriptions } as unknown as vscodeApi.ExtensionContext);

  const result = await pressEnterAfter('  begin', '  ', '  end');
  assert.deepEqual(result.lines, ['  begin', '  ', '  end']);
});

test('block completion: another owner of the type command does not break activation', async () => {
  const { registerBlockCompletions } = await import('../vscode/blockCompletion');
  const commands = vscode.commands as unknown as {
    registerCommand: (id: string, fn: (...args: unknown[]) => unknown) => { dispose(): void };
  };
  const original = commands.registerCommand;
  commands.registerCommand = (id: string) => {
    if (id === 'type') throw new Error("command 'type' already exists");
    return { dispose() {} };
  };
  try {
    const subscriptions: { dispose(): void }[] = [];
    assert.doesNotThrow(() =>
      registerBlockCompletions({ subscriptions } as unknown as vscodeApi.ExtensionContext),
    );
    assert.equal(subscriptions.length, 2);
  } finally {
    commands.registerCommand = original;
  }
});
