import * as vscode from 'vscode';

import type { FunctionDecl, MethodModifiers, ModuleDef, Range as HdlRange } from '../core/ast';
import { makeSymbolId } from '../core/ast';
import type { HdlIndex } from '../core/index';
import { basename } from '../core/index';
import {
  calleesOf,
  callersOf,
  functionPositionAt,
  moduleCalls,
  type CallHit,
  type FunctionRef,
} from '../core/calls';
import { resolveAt } from '../core/resolve';
import { symbolIdOf } from '../core/subroutine';

export class HdlCallHierarchyProvider implements vscode.CallHierarchyProvider {
  constructor(private readonly getIndex: () => Promise<HdlIndex>) {}

  async prepareCallHierarchy(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyItem[] | undefined> {
    const index = await this.getIndex();
    const source = document.getText();
    const found = functionPositionAt(
      index,
      document.fileName,
      source,
      position.line,
      position.character,
    );
    if (found) {
      // On a definition the cursor itself says which file the item belongs in;
      // a call site names the callee, so the function's own location decides.
      const onCursor =
        found.fn.nameRange.start.line === position.line &&
        found.fn.nameRange.start.character === position.character;
      const file =
        found.onDefinition && onCursor
          ? document.fileName
          : functionFile(index, found.mod, found.fn);
      return [functionItem(index, found.mod, found.fn, file)];
    }
    const hit = resolveAt(index, document.fileName, source, position.line, position.character);
    const direct = functionAtPosition(index, document.fileName, position.line, position.character);
    if (direct) {
      return [functionItem(index, direct.mod, direct.fn, functionFile(index, direct.mod, direct.fn))];
    }
    const mod = index.moduleAtLine(document.fileName, position.line);
    if (!mod) {
      return undefined;
    }
    if (hit?.resolution.ok && hit.resolution.decl.kind === 'module' && hit.resolution.decl.name === mod.name) {
      if (hit.word.nameRange.start.line === mod.nameRange.start.line && hit.word.nameRange.start.character === mod.nameRange.start.character) {
        return [moduleItem(mod)];
      }
    }
    if (hit?.resolution.ok && hit.resolution.decl.kind === 'instance') {
      const decl = hit.resolution.decl;
      const def = index.resolveModule(decl.moduleName ?? decl.name, decl.file);
      if (def) {
        return [moduleItem(def)];
      }
    }
    return undefined;
  }

  async provideCallHierarchyIncomingCalls(
    item: vscode.CallHierarchyItem,
    _token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyIncomingCall[]> {
    const index = await this.getIndex();
    if (isModuleItem(item)) {
      const mod = moduleFor(index, item);
      if (!mod) {
        return [];
      }
      const hits: CallHit[] = [];
      for (const parent of index.allModules()) {
        for (const inst of parent.instances ?? []) {
          const instDef = index.resolveModule(inst.moduleName, parent.file);
          if (instDef && instDef.file === mod.file && instDef.name === mod.name) {
            hits.push({
              mod: parent,
              site: { name: inst.name, fullPath: inst.name, range: inst.nameRange, callRange: inst.nameRange, argCount: 0 },
              target: { mod, fn: mod.funcs[0] },
            });
          }
        }
      }
      const g2 = new Map<string, { item: vscode.CallHierarchyItem; ranges: vscode.Range[] }>();
      for (const h of hits) {
        const from = moduleItem(h.mod);
        addGroup(g2, itemKey(from), from, h);
      }
      return [...g2.values()].map((group) => new vscode.CallHierarchyIncomingCall(group.item, group.ranges));
    }
    const def = definitionFor(index, item);
    if (!def) {
      return [];
    }
    const groups = new Map<string, { item: vscode.CallHierarchyItem; ranges: vscode.Range[] }>();
    for (const hit of callersOf(index, def.mod, def.fn)) {
      if (hit.owner) {
        const file = functionFile(index, hit.mod, hit.owner);
        const from = functionItem(index, hit.mod, hit.owner, file);
        addGroup(groups, functionKey(hit.owner, file), from, hit);
      } else {
        const from = moduleItem(hit.mod);
        addGroup(groups, itemKey(from), from, hit);
      }
    }
    return [...groups.values()].map(
      (group) => new vscode.CallHierarchyIncomingCall(group.item, group.ranges),
    );
  }

  async provideCallHierarchyOutgoingCalls(
    item: vscode.CallHierarchyItem,
    _token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyOutgoingCall[]> {
    const index = await this.getIndex();
    let hits: CallHit[];
    if (isModuleItem(item)) {
      const mod = moduleFor(index, item);
      if (!mod) {
        return [];
      }
      hits = moduleCalls(index, mod);
    } else {
      // A split body can sit outside every module's source range, so the item's
      // line is not enough to find the owner; resolve the function instead.
      const def = definitionFor(index, item);
      if (!def) {
        return [];
      }
      hits = calleesOf(index, def.mod, def.fn);
    }
    const groups = new Map<string, { item: vscode.CallHierarchyItem; ranges: vscode.Range[] }>();
    for (const hit of hits) {
      const file = functionFile(index, hit.target.mod, hit.target.fn);
      const to = functionItem(index, hit.target.mod, hit.target.fn, file);
      addGroup(groups, functionKey(hit.target.fn, file), to, hit);
    }
    return [...groups.values()].map(
      (group) => new vscode.CallHierarchyOutgoingCall(group.item, group.ranges),
    );
  }
}

/**
 * The declaration of a function/task by name range, falling back to every
 * indexed module when the line-based lookup misses. An out-of-class body is
 * written in a different file from the class that declares it, so the module
 * around the body is not the module that owns the declaration.
 */
export function findFunctionDecl(
  index: HdlIndex,
  file: string,
  nameRange: HdlRange,
): FunctionRef | undefined {
  const mod = index.moduleAtLine(file, nameRange.start.line);
  const local = mod?.funcs.find((f) => sameHdlRange(f.nameRange, nameRange));
  if (mod && local) {
    return { mod, fn: local };
  }
  let fallback: FunctionRef | undefined;
  for (const m of index.allModules()) {
    const fn = m.funcs.find((f) => sameHdlRange(f.nameRange, nameRange));
    if (!fn) {
      continue;
    }
    if (m.file === file) {
      return { mod: m, fn };
    }
    fallback ??= { mod: m, fn };
  }
  return fallback;
}

function functionAtPosition(
  index: HdlIndex,
  file: string,
  line: number,
  character: number,
): FunctionRef | undefined {
  const pos = { line, character };
  let byRange: FunctionRef | undefined;
  let fallback: FunctionRef | undefined;
  for (const m of index.allModules()) {
    for (const fn of m.funcs) {
      if (
        !containsPos(fn.nameRange, pos) &&
        !(fn.declRange !== undefined && containsPos(fn.declRange, pos)) &&
        !(fn.defRange !== undefined && containsPos(fn.defRange, pos))
      ) {
        continue;
      }
      if (m.file === file) {
        return { mod: m, fn };
      }
      if (containsPos(m.range, pos)) {
        byRange ??= { mod: m, fn };
      }
      fallback ??= { mod: m, fn };
    }
  }
  return byRange ?? fallback;
}

function definitionFor(index: HdlIndex, item: vscode.CallHierarchyItem): FunctionRef | undefined {
  if (isModuleItem(item)) {
    return undefined;
  }
  const mod = moduleFor(index, item);
  const local = mod?.funcs.find((f) => samePos(f.nameRange, item.selectionRange));
  if (mod && local) {
    return { mod, fn: local };
  }
  const byRange = findFunctionDecl(index, item.uri.fsPath, toHdlRange(item.selectionRange));
  if (byRange) {
    return byRange;
  }
  // The item may have been re-created by VS Code without the declaration
  // object we built it from; its stable symbol id still names the same method.
  const ids = symbolIdsForItem(item);
  if (ids.size > 0) {
    for (const m of index.allModules()) {
      for (const fn of m.funcs) {
        if (fn.symbolId && ids.has(fn.symbolId)) {
          return { mod: m, fn };
        }
      }
    }
  }
  return undefined;
}

function moduleFor(index: HdlIndex, item: vscode.CallHierarchyItem): ModuleDef | undefined {
  return index.moduleAtLine(item.uri.fsPath, item.selectionRange.start.line);
}

function isModuleItem(item: vscode.CallHierarchyItem): boolean {
  return item.kind === vscode.SymbolKind.Module;
}

/**
 * The file a function's ranges are written in. An out-of-class body is indexed
 * with the class it belongs to, so `mod.file` is the class file while the
 * declaration ranges sit in the body's file; the module that actually contains
 * the name range is the one whose file the item must open.
 */
function functionFile(index: HdlIndex, mod: ModuleDef, fn: FunctionDecl): string {
  if (mod.funcs.includes(fn) && containsPos(mod.range, fn.nameRange.start)) {
    return mod.file;
  }
  let objectFile: string | undefined;
  let symbolFile: string | undefined;
  let rangeFile: string | undefined;
  for (const m of index.allModules()) {
    for (const f of m.funcs) {
      const sameObject = f === fn;
      const sameSymbol = !!fn.symbolId && f.symbolId === fn.symbolId;
      const sameRange = f.name === fn.name && f.kind === fn.kind && sameHdlRange(f.nameRange, fn.nameRange);
      if (!sameObject && !sameSymbol && !sameRange) {
        continue;
      }
      const contains = containsPos(m.range, fn.nameRange.start);
      if (sameObject) {
        objectFile ??= m.file;
        if (contains) {
          return m.file;
        }
      } else if (sameSymbol) {
        symbolFile ??= m.file;
        if (contains) {
          return m.file;
        }
      } else {
        rangeFile ??= m.file;
        if (contains) {
          return m.file;
        }
      }
    }
  }
  return objectFile ?? symbolFile ?? rangeFile ?? mod.file;
}

function functionItem(index: HdlIndex, mod: ModuleDef, fn: FunctionDecl, file: string): vscode.CallHierarchyItem {
  return new vscode.CallHierarchyItem(
    functionSymbolKind(fn),
    fn.name,
    functionDetail(index, mod, fn, file),
    vscode.Uri.file(file),
    toRange(fn.range),
    toRange(fn.nameRange),
  );
}

function functionSymbolKind(fn: FunctionDecl): vscode.SymbolKind {
  if (fn.methodKind === 'constructor') {
    return vscode.SymbolKind.Constructor;
  }
  return fn.kind === 'task' ? vscode.SymbolKind.Method : vscode.SymbolKind.Function;
}

/**
 * An out-of-class body can omit the qualifiers written on its declaration. Use
 * the shared symbol id to find that declaration when the body itself has none.
 */
function modifiersFor(index: HdlIndex, mod: ModuleDef, fn: FunctionDecl): MethodModifiers | undefined {
  if (fn.modifiers) {
    return fn.modifiers;
  }
  const id = symbolIdOf(mod, fn);
  for (const candidateMod of index.allModules()) {
    for (const candidate of candidateMod.funcs) {
      if (candidate === fn || !candidate.modifiers) {
        continue;
      }
      if (symbolIdOf(candidateMod, candidate) === id) {
        return candidate.modifiers;
      }
    }
  }
  return undefined;
}

/**
 * Item detail built only from metadata the IR already carries: the owner, the
 * modifiers, and where the declaration and its body sit when they differ.
 */
function functionDetail(index: HdlIndex, mod: ModuleDef, fn: FunctionDecl, file: string): string {
  // The index joins a declaration and its out-of-class body, so the detail can
  // show both sites even when the body itself carries only the definition half.
  const owner = fn.ownerClass ?? mod.name;
  const record = index.findMethod(owner, fn.name, mod.file);
  const kind = fn.methodKind ?? record?.kind ?? fn.kind;
  const ownerClass = fn.ownerClass ?? record?.owner;
  const modifiers = methodModifierLabels(fn.modifiers ?? record?.modifiers ?? modifiersFor(index, mod, fn));
  const hasBody = fn.hasBody ?? record?.definition.hasBody;
  const declRange = fn.declRange ?? record?.declaration.nameRange;
  const defRange = fn.defRange ?? record?.definition.nameRange;
  const parts = [kind, mod.name, fileLabel(file)];
  if (ownerClass && ownerClass !== mod.name) {
    parts.push(`class ${ownerClass}`);
  }
  if (modifiers.length > 0) {
    parts.push(modifiers.join(' '));
  }
  if (hasBody === false) {
    parts.push('prototype');
  } else if (declRange && defRange && !sameHdlRange(declRange, defRange)) {
    parts.push(`decl ${declRange.start.line + 1}`, `body ${defRange.start.line + 1}`);
  } else if (defRange && (ownerClass !== undefined || declRange !== undefined)) {
    parts.push(`body ${defRange.start.line + 1}`);
  }
  return parts.join(' · ');
}

/** The modifiers worth showing, in a stable order. */
export function methodModifierLabels(modifiers: MethodModifiers | undefined): string[] {
  if (!modifiers) {
    return [];
  }
  const out: string[] = [];
  if (modifiers.virtual) {
    out.push('virtual');
  }
  if (modifiers.pureVirtual) {
    out.push('pure virtual');
  }
  if (modifiers.override) {
    out.push('override');
  }
  if (modifiers.extern) {
    out.push('extern');
  }
  if (modifiers.static) {
    out.push('static');
  }
  if (modifiers.local) {
    out.push('local');
  }
  if (modifiers.protected) {
    out.push('protected');
  }
  return out;
}

function moduleItem(mod: ModuleDef): vscode.CallHierarchyItem {
  return new vscode.CallHierarchyItem(
    vscode.SymbolKind.Module,
    mod.name,
    `${mod.kind} · ${fileLabel(mod.file)}`,
    vscode.Uri.file(mod.file),
    toRange(mod.range),
    toRange(mod.nameRange),
  );
}

function fileLabel(file: string): string {
  const rel = vscode.workspace.asRelativePath(file, false);
  return rel === file ? basename(file) : rel;
}

/** A stable group key for one method: its symbol id when the IR has one. */
function functionKey(fn: FunctionDecl, file: string): string {
  return fn.symbolId ?? `${file}|${fn.kind}|${fn.name}|${rangeKey(fn.nameRange)}`;
}

/** Module grouping keeps its original file/name-position key. */
function itemKey(item: vscode.CallHierarchyItem): string {
  return `${item.uri.toString()}:${item.selectionRange.start.line}:${item.selectionRange.start.character}`;
}

function rangeKey(r: HdlRange): string {
  return `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`;
}

/** The symbol ids an item could name, so a re-created item still resolves. */
function symbolIdsForItem(item: vscode.CallHierarchyItem): Set<string> {
  const range = toHdlRange(item.range);
  const ids = new Set<string>();
  for (const kind of ['function', 'task', 'constructor', 'method']) {
    ids.add(makeSymbolId(item.uri.fsPath, kind, item.name, range));
  }
  return ids;
}

function addGroup(
  groups: Map<string, { item: vscode.CallHierarchyItem; ranges: vscode.Range[] }>,
  key: string,
  item: vscode.CallHierarchyItem,
  hit: CallHit,
): void {
  const range = toRange(hit.site.range);
  const group = groups.get(key);
  if (!group) {
    groups.set(key, { item, ranges: [range] });
    return;
  }
  if (!group.ranges.some((r) => sameVscodeRange(r, range))) {
    group.ranges.push(range);
  }
}

function toRange(r: HdlRange): vscode.Range {
  return new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);
}

function toHdlRange(r: vscode.Range): HdlRange {
  return {
    start: { line: r.start.line, character: r.start.character },
    end: { line: r.end.line, character: r.end.character },
  };
}

function containsPos(r: HdlRange, p: { line: number; character: number }): boolean {
  const afterStart = p.line > r.start.line || (p.line === r.start.line && p.character >= r.start.character);
  const beforeEnd = p.line < r.end.line || (p.line === r.end.line && p.character <= r.end.character);
  return afterStart && beforeEnd;
}

export function sameHdlRange(a: HdlRange, b: HdlRange): boolean {
  return (
    a.start.line === b.start.line &&
    a.start.character === b.start.character &&
    a.end.line === b.end.line &&
    a.end.character === b.end.character
  );
}

function samePos(a: HdlRange, b: vscode.Range): boolean {
  return (
    a.start.line === b.start.line &&
    a.start.character === b.start.character &&
    a.end.line === b.end.line &&
    a.end.character === b.end.character
  );
}

function sameVscodeRange(a: vscode.Range, b: vscode.Range): boolean {
  return (
    a.start.line === b.start.line &&
    a.start.character === b.start.character &&
    a.end.line === b.end.line &&
    a.end.character === b.end.character
  );
}
