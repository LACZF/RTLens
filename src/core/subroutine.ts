/**
 * Shared subroutine / method lookup.
 *
 * Every feature that needs "which function or task does this name mean?" -
 * definition, call hierarchy, F3/F4, and the saved jump table - goes through
 * this module. It owns the rules that are too easy to duplicate wrongly:
 *
 * - a bare call is visible through the module/class scope, its superclasses and
 *   its package imports, in that order;
 * - `this.` stays in the class, `super.` starts at the first superclass;
 * - `obj.f()` / `obj.inner.f()` follow the declared type of every receiver
 *   segment, and an unresolved receiver is a miss, never a same-named function
 *   elsewhere in the workspace;
 * - `pkg::f` and `pkg::Class::f` resolve through the package scope;
 * - a `targetSymbolId` on the call site wins over every name rule.
 *
 * The module is deliberately free of `resolve.ts` / `calls.ts` imports so both
 * can depend on it without a cycle. `HdlIndex` is a type-only import; the
 * instance is passed in by the caller.
 */

import type { CallSite, FunctionDecl, ModuleDef, Range, SymbolId } from './ast';
import { makeSymbolId } from './ast';
import type { HdlIndex } from './index';
import { scopeIndexOf } from './scopeIndex';

/**
 * A resolved subroutine together with the module that owns the declaration.
 *
 * `fn` is the declaration site when one exists (the stable identity a call
 * hierarchy groups by); `site` is where navigation should land, which is the
 * body when the declaration and the body are written apart.
 */
export interface FunctionRef {
  mod: ModuleDef;
  fn: FunctionDecl;
  /** Navigation target: body site when split, else the declaration name. */
  site?: Range;
  /** File holding `site`, when the body lives in another file. */
  siteFile?: string;
  /** Stable identity of the subroutine, shared by declaration and body. */
  symbolId?: SymbolId;
}

/** Everything a caller knows about the subroutine it is looking for. */
export interface SubroutineQuery {
  /** Callee leaf name. */
  name: string;
  /** Dotted receiver before the callee: `['obj']`, `['obj', 'inner']`. */
  receiverPath?: string[];
  /** `::`-qualified scope before the callee: `['pkg']`, `['pkg', 'Class']`. */
  qualifier?: string[];
  /** Call kind recorded by the parser, when it knows more than the text. */
  callKind?: CallSite['callKind'];
  /** A rule that only the parser can establish. */
  resolveHint?: CallSite['resolveHint'];
  /** Exact symbol the parser already matched. */
  targetSymbolId?: SymbolId;
  /** Callee as written, used to recover qualifiers/receivers when absent. */
  fullPath?: string;
}

type CallKind = NonNullable<CallSite['callKind']>;

interface Candidate {
  mod: ModuleDef;
  fn: FunctionDecl;
}

// ---------------------------------------------------------------------------
// Identity and navigation site
// ---------------------------------------------------------------------------

function classLike(mod: ModuleDef): boolean {
  return mod.kind === 'class' || mod.kind === 'interface';
}

/** The class that owns a method declaration, when it is one. */
function methodOwner(mod: ModuleDef, fn: FunctionDecl): string | undefined {
  return fn.ownerClass ?? (classLike(mod) ? mod.name : undefined);
}

/**
 * The kind a subroutine is navigated as. A constructor is a function in the
 * grammar but its own symbol kind here, so every index agrees on one identity.
 */
export function subroutineKind(fn: FunctionDecl): 'function' | 'task' | 'constructor' {
  if (fn.methodKind) {
    return fn.methodKind;
  }
  return fn.name === 'new' ? 'constructor' : fn.kind;
}

/**
 * Stable id of one declaration; falls back to the declaration's own range.
 *
 * A class method is named `Owner::name` so a call resolved through the class
 * scope, the saved jump table and `findMethod` all produce the same id. A
 * package/module subroutine keeps its bare name, matching `indexDb`.
 */
export function symbolIdOf(mod: ModuleDef, fn: FunctionDecl): SymbolId {
  if (fn.symbolId) {
    return fn.symbolId;
  }
  const owner = methodOwner(mod, fn);
  const name = owner ? `${owner}::${fn.name}` : fn.name;
  return makeSymbolId(mod.file, subroutineKind(fn), name, fn.declRange ?? fn.nameRange);
}

/** Where a jump for this declaration should land. */
export function subroutineSite(fn: FunctionDecl): Range {
  return fn.defRange ?? fn.declRange ?? fn.nameRange;
}

/**
 * Build the result for a set of same-named declarations.
 *
 * The declaration site is the identity (`fn`), but navigation prefers the body
 * (`site`). A body stored as its own declaration contributes its file so a
 * cross-file implementation opens the right buffer.
 */
function refFor(cands: Candidate[]): FunctionRef | undefined {
  if (cands.length === 0) {
    return undefined;
  }
  const decl = cands.find((c) => c.fn.declRange !== undefined) ?? cands.find((c) => c.fn.hasBody) ?? cands[0];
  const body = cands.find((c) => c.fn.defRange !== undefined);
  const site = decl.fn.defRange ?? body?.fn.defRange ?? decl.fn.declRange ?? decl.fn.nameRange;
  const siteFile = decl.fn.defRange !== undefined ? decl.mod.file : body?.mod.file;
  const symbolId = decl.fn.symbolId ?? body?.fn.symbolId ?? symbolIdOf(decl.mod, decl.fn);
  return { mod: decl.mod, fn: decl.fn, site, siteFile, symbolId };
}

function declaresBody(fn: FunctionDecl): boolean {
  if (fn.hasBody !== undefined) {
    return fn.hasBody;
  }
  if (fn.defRange) {
    return true;
  }
  const modifiers = fn.modifiers;
  return !(modifiers?.extern || modifiers?.prototype || modifiers?.pureVirtual);
}

/** Every declaration of `name` a class scope can see, local bodies included. */
function nameCandidates(index: HdlIndex, mod: ModuleDef, name: string): Candidate[] {
  const out: Candidate[] = [];
  const local = scopeIndexOf(mod).methodsByName?.get(name) ?? mod.funcs.filter((f) => f.name === name);
  for (const fn of local) {
    out.push({ mod, fn });
  }
  // A body written outside the class (`function void C::f();`) may be stored on
  // the module that physically holds it, with `ownerClass` naming the class.
  if (mod.kind === 'class' && !out.some((c) => declaresBody(c.fn))) {
    for (const other of index.allModules()) {
      if (other === mod) {
        continue;
      }
      for (const fn of other.funcs) {
        if (fn.ownerClass === mod.name && fn.name === name) {
          out.push({ mod: other, fn });
        }
      }
    }
  }
  return out;
}

/** Names `super` may mean: the base class, never an implemented interface. */
function superNames(mod: ModuleDef): string[] {
  const names: string[] = [];
  const add = (name: string | undefined): void => {
    if (name && !names.includes(name)) {
      names.push(name);
    }
  };
  add(mod.classMeta?.extendsName);
  add(mod.superClass);
  return names;
}

/** The superclasses / implemented interfaces of a class, in lookup order. */
function parentNames(mod: ModuleDef): string[] {
  const names = superNames(mod);
  for (const name of mod.classMeta?.implementsNames ?? []) {
    if (!names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

/** The first superclass that is indexed, or undefined. */
export function superModule(index: HdlIndex, mod: ModuleDef): ModuleDef | undefined {
  for (const name of superNames(mod)) {
    const parent = index.resolveModule(name, mod.file);
    if (parent) {
      return parent;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Visibility
// ---------------------------------------------------------------------------

/**
 * Resolve `name` where `mod` can see it: own declarations, then superclasses,
 * then package imports. `seen` makes a superclass/import cycle terminate.
 */
function lookupVisible(
  index: HdlIndex,
  mod: ModuleDef,
  name: string,
  seen: Set<ModuleDef>,
  allowImports: boolean,
): FunctionRef | undefined {
  if (seen.has(mod)) {
    return undefined;
  }
  seen.add(mod);
  const local = refFor(nameCandidates(index, mod, name));
  if (local) {
    return local;
  }
  for (const parentName of parentNames(mod)) {
    const parent = index.resolveModule(parentName, mod.file);
    if (!parent) {
      continue;
    }
    const hit = lookupVisible(index, parent, name, seen, false);
    if (hit) {
      return hit;
    }
  }
  if (allowImports) {
    for (const imp of mod.imports) {
      if (!imp.wildcard && !imp.names.some((n) => n.name === name)) {
        continue;
      }
      const pkg = index.resolveModule(imp.pkg, mod.file);
      if (!pkg) {
        continue;
      }
      const hit = lookupVisible(index, pkg, name, seen, true);
      if (hit) {
        return hit;
      }
    }
  }
  return undefined;
}

/** A bare name in a module/class scope: local, inherited, imported. */
export function findSubroutine(index: HdlIndex, mod: ModuleDef, name: string): FunctionRef | undefined {
  return lookupVisible(index, mod, name, new Set(), true);
}

/** `this.f()`: the current class and its ancestors, never an imported package. */
function lookupThis(index: HdlIndex, mod: ModuleDef, name: string): FunctionRef | undefined {
  return lookupVisible(index, mod, name, new Set(), false);
}

/** `super.f()`: the first ancestor that declares `f`, never the override. */
function lookupSuper(index: HdlIndex, mod: ModuleDef, name: string): FunctionRef | undefined {
  const seen = new Set<ModuleDef>([mod]);
  for (const parentName of parentNames(mod)) {
    const parent = index.resolveModule(parentName, mod.file);
    if (!parent || seen.has(parent)) {
      continue;
    }
    const hit = lookupVisible(index, parent, name, seen, false);
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Declared-type receivers
// ---------------------------------------------------------------------------

function resolveType(index: HdlIndex, from: ModuleDef, name: string): ModuleDef | undefined {
  const sep = name.lastIndexOf('::');
  if (sep >= 0) {
    const scope = index.resolveModule(name.slice(0, sep), from.file);
    const def = scope ? moduleInScope(index, scope, name.slice(sep + 2)) : undefined;
    return def && (def.kind === 'class' || def.kind === 'interface') ? def : undefined;
  }
  const def = index.resolveModule(name, from.file);
  return def && (def.kind === 'class' || def.kind === 'interface') ? def : undefined;
}

function typeNameOf(decl: { dataType: { t: string; name?: string }; typeRef?: { name: string } }): string | undefined {
  if (decl.typeRef?.name) {
    return decl.typeRef.name;
  }
  if ((decl.dataType.t === 'user' || decl.dataType.t === 'interface') && decl.dataType.name) {
    return decl.dataType.name;
  }
  return undefined;
}

/** The type a receiver segment names, looked up where the source can see it. */
function nameType(index: HdlIndex, mod: ModuleDef, name: string): ModuleDef | undefined {
  const hit = index.findDecl(mod, name);
  if (hit && (hit.kind === 'port' || hit.kind === 'param' || hit.kind === 'var' || hit.kind === 'arg')) {
    const typeName = typeNameOf(hit.decl);
    if (typeName) {
      return resolveType(index, hit.owner, typeName);
    }
  }
  const inst = scopeIndexOf(mod).instances.get(name)?.inst;
  if (inst) {
    const child = index.resolveModule(inst.moduleName, mod.file);
    if (child && (child.kind === 'class' || child.kind === 'interface')) {
      return child;
    }
  }
  return resolveType(index, mod, name);
}

/** The type of one field/member of an already-resolved receiver type. */
function memberType(index: HdlIndex, owner: ModuleDef, name: string): ModuleDef | undefined {
  const hit = index.findDecl(owner, name);
  if (hit && (hit.kind === 'port' || hit.kind === 'param' || hit.kind === 'var' || hit.kind === 'arg')) {
    const typeName = typeNameOf(hit.decl);
    if (typeName) {
      return resolveType(index, hit.owner, typeName);
    }
  }
  return resolveType(index, owner, name);
}

/** Walk `obj.inner.leaf` to the module its declared types name. */
function resolveReceiver(index: HdlIndex, mod: ModuleDef, receiverPath: string[]): ModuleDef | undefined {
  let scope: ModuleDef | undefined;
  for (let i = 0; i < receiverPath.length; i++) {
    const segment = receiverPath[i];
    if (i === 0) {
      if (segment === 'this') {
        scope = mod;
        continue;
      }
      if (segment === 'super') {
        scope = superModule(index, mod);
        if (!scope) {
          return undefined;
        }
        continue;
      }
      scope = nameType(index, mod, segment);
      if (!scope) {
        return undefined;
      }
      continue;
    }
    if (!scope) {
      return undefined;
    }
    scope = memberType(index, scope, segment);
    if (!scope) {
      return undefined;
    }
  }
  return scope;
}

// ---------------------------------------------------------------------------
// Qualified scopes (`pkg::f`, `pkg::Class::f`)
// ---------------------------------------------------------------------------

/** Split a `::`-qualified path at the separators outside a `#(...)` list. */
export function splitScopePath(path: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ':' && path[i + 1] === ':' && depth === 0) {
      out.push(path.slice(start, i));
      i++;
      start = i + 1;
    }
  }
  out.push(path.slice(start));
  return out;
}

/** A scope segment without its parameter list: `uvm_queue#(int)` -> `uvm_queue`. */
export function scopeName(segment: string): string {
  const at = segment.indexOf('#');
  return at < 0 ? segment : segment.slice(0, at);
}

/** A nested class/package name inside `scope`, preferring the same extent. */
function moduleInScope(index: HdlIndex, scope: ModuleDef, name: string): ModuleDef | undefined {
  for (const mod of index.modulesInFile(scope.file)) {
    if (
      mod.name === name &&
      mod.range.start.line >= scope.range.start.line &&
      mod.range.end.line <= scope.range.end.line
    ) {
      return mod;
    }
  }
  return index.resolveModule(name, scope.file);
}

function resolveQualified(index: HdlIndex, mod: ModuleDef, query: SubroutineQuery): FunctionRef | undefined {
  const qualifiers = (query.qualifier ?? []).map(scopeName);
  if (qualifiers.length === 0) {
    return undefined;
  }
  let scope: ModuleDef | undefined;
  for (const name of qualifiers) {
    scope = scope ? moduleInScope(index, scope, name) : index.resolveModule(name, mod.file);
    if (!scope) {
      return undefined;
    }
  }
  if (!scope) {
    return undefined;
  }
  // A package can import names of its own; a class only inherits its members.
  return lookupVisible(index, scope, query.name, new Set(), scope.kind === 'package');
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function normalize(query: SubroutineQuery): SubroutineQuery {
  let qualifier = query.qualifier;
  let receiverPath = query.receiverPath;
  const fullPath = query.fullPath;
  if (fullPath && fullPath.includes('::')) {
    qualifier = qualifier ?? splitScopePath(fullPath).slice(0, -1);
  } else if (fullPath && fullPath.includes('.')) {
    receiverPath = receiverPath ?? fullPath.split('.').slice(0, -1);
  }
  return { ...query, qualifier, receiverPath };
}

function callKindOf(query: SubroutineQuery): CallKind {
  if (query.qualifier && query.qualifier.length > 0) {
    return 'pkg';
  }
  if (query.callKind === 'pkg') {
    return 'pkg';
  }
  if (query.callKind === 'ctor') {
    return 'ctor';
  }
  const receiver = query.receiverPath ?? [];
  if (query.callKind === 'super' || receiver[0] === 'super') {
    return receiver.length <= 1 ? 'super' : 'method';
  }
  if (query.callKind === 'this' || receiver[0] === 'this') {
    return receiver.length <= 1 ? 'this' : 'method';
  }
  if (query.callKind === 'method' || receiver.length > 0) {
    return 'method';
  }
  return 'plain';
}

/** Last resort for the two hints that explicitly ask for a workspace search. */
function globalLookup(index: HdlIndex, name: string, hint: NonNullable<CallSite['resolveHint']>): FunctionRef | undefined {
  for (const mod of index.allModules()) {
    const ref = refFor(nameCandidates(index, mod, name));
    if (!ref) {
      continue;
    }
    if (hint === 'external-bare-task' && ref.fn.kind !== 'task') {
      continue;
    }
    return ref;
  }
  return undefined;
}

/** Exact-symbol lookup, used when the parser already matched the declaration. */
function findBySymbolId(index: HdlIndex, symbolId: SymbolId): FunctionRef | undefined {
  const cands: Candidate[] = [];
  for (const mod of index.allModules()) {
    for (const fn of mod.funcs) {
      if (symbolIdOf(mod, fn) === symbolId) {
        cands.push({ mod, fn });
      }
    }
  }
  return refFor(cands);
}

/**
 * A call's `targetSymbolId` names the declaration, which may live in one file
 * while the body is written in another. Reconcile it with the owner's method
 * record so navigation lands on the body and the id is the canonical one.
 */
function reconcileTarget(index: HdlIndex, ref: FunctionRef): FunctionRef {
  const owner = methodOwner(ref.mod, ref.fn);
  if (!owner) {
    return ref;
  }
  const record = index.findMethod(owner, ref.fn.name, ref.mod.file);
  if (!record || (record.declaration.decl !== ref.fn && record.definition.decl !== ref.fn)) {
    return ref;
  }
  return {
    mod: record.declaration.module,
    fn: record.declaration.decl,
    site: record.definition.nameRange,
    siteFile: record.definition.file,
    symbolId: record.symbolId,
  };
}

/**
 * The shared lookup. A `targetSymbolId` wins; otherwise the call kind and the
 * receiver/qualifier metadata decide the scope, and only an explicit hint may
 * reach the workspace-wide search.
 */
export function resolveSubroutine(
  index: HdlIndex,
  mod: ModuleDef,
  rawQuery: SubroutineQuery,
): FunctionRef | undefined {
  if (rawQuery.targetSymbolId) {
    const direct = findBySymbolId(index, rawQuery.targetSymbolId);
    return direct ? reconcileTarget(index, direct) : undefined;
  }
  const query = normalize(rawQuery);
  switch (callKindOf(query)) {
    case 'pkg':
      return resolveQualified(index, mod, query);
    case 'super':
      return lookupSuper(index, mod, query.name);
    case 'this':
      return lookupThis(index, mod, query.name);
    case 'method': {
      const scope = resolveReceiver(index, mod, query.receiverPath ?? []);
      return scope ? lookupVisible(index, scope, query.name, new Set(), false) : undefined;
    }
    case 'ctor':
      return lookupThis(index, mod, query.name);
    case 'plain': {
      const hit = lookupVisible(index, mod, query.name, new Set(), true);
      if (hit) {
        return hit;
      }
      return query.resolveHint ? globalLookup(index, query.name, query.resolveHint) : undefined;
    }
  }
}
