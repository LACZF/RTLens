import * as vscode from 'vscode';

interface BlockPair {
  open: string;
  close: string;
  label: string;
  detail: string;
}

const PAIRS: BlockPair[] = [
  { open: 'begin', close: 'end', label: 'begin / end', detail: 'Sequential block' },
  { open: 'fork', close: 'join', label: 'fork / join', detail: 'Parallel block (wait all)' },
  { open: 'fork', close: 'join_any', label: 'fork / join_any', detail: 'Parallel block (wait any)' },
  { open: 'fork', close: 'join_none', label: 'fork / join_none', detail: 'Parallel block (no wait)' },
  { open: 'case', close: 'endcase', label: 'case / endcase', detail: 'Case statement' },
  { open: 'casex', close: 'endcase', label: 'casex / endcase', detail: 'CaseX statement' },
  { open: 'casez', close: 'endcase', label: 'casez / endcase', detail: 'CaseZ statement' },
  { open: 'class', close: 'endclass', label: 'class / endclass', detail: 'Class declaration' },
  { open: 'clocking', close: 'endclocking', label: 'clocking / endclocking', detail: 'Clocking block' },
  { open: 'config', close: 'endconfig', label: 'config / endconfig', detail: 'Configuration' },
  { open: 'covergroup', close: 'endgroup', label: 'covergroup / endgroup', detail: 'Covergroup' },
  { open: 'function', close: 'endfunction', label: 'function / endfunction', detail: 'Function declaration' },
  { open: 'generate', close: 'endgenerate', label: 'generate / endgenerate', detail: 'Generate block' },
  { open: 'interface', close: 'endinterface', label: 'interface / endinterface', detail: 'Interface declaration' },
  { open: 'module', close: 'endmodule', label: 'module / endmodule', detail: 'Module declaration' },
  { open: 'macromodule', close: 'endmodule', label: 'macromodule / endmodule', detail: 'Macromodule declaration' },
  { open: 'package', close: 'endpackage', label: 'package / endpackage', detail: 'Package declaration' },
  { open: 'primitive', close: 'endprimitive', label: 'primitive / endprimitive', detail: 'UDP declaration' },
  { open: 'program', close: 'endprogram', label: 'program / endprogram', detail: 'Program declaration' },
  { open: 'property', close: 'endproperty', label: 'property / endproperty', detail: 'Property declaration' },
  { open: 'sequence', close: 'endsequence', label: 'sequence / endsequence', detail: 'Sequence declaration' },
  { open: 'specify', close: 'endspecify', label: 'specify / endspecify', detail: 'Specify block' },
  { open: 'table', close: 'endtable', label: 'table / endtable', detail: 'UDP table' },
  { open: 'task', close: 'endtask', label: 'task / endtask', detail: 'Task declaration' },
  { open: 'checker', close: 'endchecker', label: 'checker / endchecker', detail: 'Checker declaration' },
  { open: 'randcase', close: 'endcase', label: 'randcase / endcase', detail: 'Random case statement' },
  { open: 'randsequence', close: 'endsequence', label: 'randsequence / endsequence', detail: 'Random sequence' },
];

const END_KEYWORDS = [
  'end', 'endcase', 'endclass', 'endclocking', 'endconfig', 'endchecker', 'endfunction',
  'endgenerate', 'endgroup', 'endinterface', 'endmodule', 'endpackage', 'endprimitive',
  'endprogram', 'endproperty', 'endsequence', 'endspecify', 'endtable', 'endtask',
  'join', 'join_any', 'join_none',
];

function stripCode(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < line.length) {
        if (line[i] === '\\') { i += 2; continue; }
        if (line[i] === '"') { i++; break; }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function closesForOpener(line: string): string[] {
  const code = stripCode(line).trimEnd();
  if (!code) return [];
  if (/\)\s*$/.test(code) && /\b(?:case|casex|casez|randcase)\b/.test(code)) {
    return ['endcase'];
  }
  const word = /([A-Za-z_][A-Za-z0-9_$]*)\s*$/.exec(code)?.[1];
  if (!word) return [];
  const closes: string[] = [];
  for (const pair of PAIRS) {
    if (pair.open === word && !closes.includes(pair.close)) closes.push(pair.close);
  }
  return closes;
}

export function closeKeywordForLine(line: string): string | undefined {
  return closesForOpener(line)[0];
}

export function closeInsertion(openerLine: string, close: string): string {
  const indent = /^[ \t]*/.exec(openerLine)?.[0] ?? '';
  return `\n${indent}${close}`;
}

function isHdl(document: vscode.TextDocument): boolean {
  return document.languageId === 'verilog' || document.languageId === 'systemverilog';
}

// autoClosingPairs would fire as soon as `begin` is typed, breaking identifiers
// such as `beginning`, so the close is inserted on Enter instead.
async function typeHandler(args: { text: string }): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const enter = args.text === '\n' || args.text === '\r\n';
  if (!enter || !editor || !isHdl(editor.document) || editor.selections.length !== 1 || !editor.selection.isEmpty) {
    await vscode.commands.executeCommand('default:type', args);
    return;
  }
  const document = editor.document;
  const position = editor.selection.active;
  const prefix = document.lineAt(position.line).text.slice(0, position.character);
  const closes = isCommentOrString(prefix) ? [] : closesForOpener(prefix);
  if (closes.length === 0) {
    await vscode.commands.executeCommand('default:type', args);
    return;
  }
  const close = closes[0];
  const below = nextNonEmptyLineText(document, position.line);
  const belowWord = below.match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0];
  if (belowWord && closes.includes(belowWord)) {
    await vscode.commands.executeCommand('default:type', args);
    return;
  }
  // Run VS Code's own Enter first so the newline and auto-indent are already in
  // the document; editing from a change event raced the same command in the
  // old implementation and was rejected or overwritten.
  await vscode.commands.executeCommand('default:type', args);
  const innerLine = position.line + 1;
  if (innerLine >= document.lineCount) return;
  const insertion = closeInsertion(document.lineAt(position.line).text, close);
  const inner = document.lineAt(innerLine);
  await editor.edit((builder) => {
    builder.insert(new vscode.Position(innerLine, inner.text.length), insertion);
  });
  const caret = new vscode.Position(innerLine, inner.text.length);
  editor.selection = new vscode.Selection(caret, caret);
}

function isCommentOrString(linePrefix: string): boolean {
  let inString = false;
  let inBlock = false;
  for (let i = 0; i < linePrefix.length; i++) {
    const ch = linePrefix[i];
    const next = linePrefix[i + 1];
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i++; }
      continue;
    }
    if (inString) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '/' && next === '/') return true;
    if (ch === '/' && next === '*') { inBlock = true; i++; continue; }
    if (ch === '"') { inString = true; continue; }
  }
  return inString || inBlock;
}

function nextNonEmptyLineText(document: vscode.TextDocument, line: number): string {
  for (let i = line + 1; i < document.lineCount; i++) {
    const text = document.lineAt(i).text.trim();
    if (text.length > 0) return text;
  }
  return '';
}

function shouldSuggestClose(document: vscode.TextDocument, position: vscode.Position, _close: string): boolean {
  const next = nextNonEmptyLineText(document, position.line);
  if (next.length === 0) return true;
  const token = next.match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0];
  if (!token) return true;
  return !END_KEYWORDS.includes(token);
}

export class HdlBlockCompletionProvider implements vscode.CompletionItemProvider {
  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.CompletionItem[] {
    const linePrefix = document.lineAt(position.line).text.slice(0, position.character);
    if (isCommentOrString(linePrefix)) return [];

    const wordMatch = linePrefix.match(/([A-Za-z_][A-Za-z0-9_$]*)$/);
    if (!wordMatch) return [];
    const typed = wordMatch[1];

    const items: vscode.CompletionItem[] = [];
    for (const pair of PAIRS) {
      if (!pair.open.startsWith(typed)) continue;
      const item = new vscode.CompletionItem(pair.open, vscode.CompletionItemKind.Snippet);
      item.detail = pair.detail;
      item.filterText = pair.open;
      item.sortText = '0_' + pair.open + '_' + pair.close;
      const range = new vscode.Range(position.line, position.character - typed.length, position.line, position.character);
      item.range = range;
      // Keep the block item selected even when another provider offers the
      // same word. HDL defaults turn word suggestions off, so Enter accepts
      // this snippet; when no widget is open the type handler closes instead.
      if (typed === pair.open) item.preselect = true;

      const includeClose = shouldSuggestClose(document, position, pair.close);
      if (includeClose) {
        const snippet = new vscode.SnippetString();
        snippet.appendText(pair.open);
        snippet.appendText('\n\t');
        snippet.appendTabstop(0);
        snippet.appendText('\n');
        snippet.appendText(pair.close);
        item.insertText = snippet;
        item.documentation = new vscode.MarkdownString(`Inserts \`${pair.open} ... ${pair.close}\``);
      } else {
        item.insertText = pair.open;
        item.documentation = new vscode.MarkdownString(`Inserts \`${pair.open}\` (closing \`${pair.close}\` already nearby)`);
      }
      items.push(item);
    }
    return items;
  }
}

export function registerBlockCompletions(context: vscode.ExtensionContext): void {
  const provider = new HdlBlockCompletionProvider();
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider({ language: 'verilog' }, provider),
    vscode.languages.registerCompletionItemProvider({ language: 'systemverilog' }, provider),
  );
  // `type` is a well-known command that other extensions (notably VSCodeVim)
  // also intercept. Registering it twice throws "command 'type' already
  // exists"; when that command is already taken, keep the completion provider
  // and simply skip Enter auto-close instead of failing activation.
  try {
    context.subscriptions.push(vscode.commands.registerCommand('type', typeHandler));
  } catch {
    // Another extension owns `type`; block close-on-Enter is unavailable.
  }
}
