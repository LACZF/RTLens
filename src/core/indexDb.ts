// allow: SIZE_OK — one wire-format model: the schema declarations plus their single build/parse pair.
/**
 * Index database (pure model).
 *
 * Persists the structural base the other classified databases derive from:
 * every module definition (kind, location, ports, params, declarations,
 * references) plus its instantiation edges, keyed by workspace-relative file.
 *
 * Per design (§5.6) this database is an **artifact**: it is written for
 * inspection and diffing and is never read back to skip parsing - activation
 * still builds the in-memory index from source. It exists so the vocabulary of
 * a design ("what modules, which files") is a first-class, reviewable file
 * alongside `hierarchy.json` / `relations.json` / `graph.json`.
 *
 * Schema v2 adds the subroutine/method metadata the class/package/function
 * navigation design needs: declaration and body ranges, modifiers, argument
 * names and call sites. Old payloads are rejected rather than read without
 * those fields (see `parseIndexDatabase`).
 */

import type { HdlIndex } from './index';
import {
  makeSymbolId,
  type CallSite,
  type FunctionDecl,
  type MethodModifiers,
  type ModuleDef,
  type ModuleKind,
  type PortDir,
  type Range,
  type SymbolId,
} from './ast';
import { subroutineKind } from './subroutine';
import type { FileInput } from './relations';

/** One instantiation edge, as `index.json` records it. */
export interface IndexEdge {
  /** Instance name as written, including the generate prefix. */
  i: string;
  /** Instantiated module name. */
  m: string;
  /** Generate prefix, e.g. `g[0]`; empty when not generated. */
  g: string;
  /** Whole instantiation statement range. */
  r: Range;
  /** The child module resolved in the index. */
  ok: boolean;
}

/** One port of a module, with just the facts the index classifies it by. */
export interface IndexPort {
  name: string;
  direction: PortDir;
  /** Interface type name, when the port is an interface. */
  interface?: string;
}

/** How a call was written; mirrors `CallSite.callKind`. */
export type IndexCallKind = NonNullable<CallSite['callKind']>;

/** A rule the resolver needs because the source alone does not settle it. */
export type IndexResolveHint = NonNullable<CallSite['resolveHint']>;

/**
 * One call site, as `index.json` records it.
 *
 * Calls are the most numerous records in the file, so the keys stay short like
 * `IndexEdge`'s; the doc comments are the spelling out.
 */
export interface IndexCall {
  /** Callee leaf name. */
  n: string;
  /** Callee as written, including a package qualifier (`pkg::f`). */
  p: string;
  /** Callee name range. */
  r: Range;
  /** Whole call range, arguments included. */
  cr: Range;
  /** Top-level argument count. */
  ac: number;
  /** Enclosing subroutine name; absent for a call at module scope. */
  o?: string;
  /** Declaration range of `o`, to tell same-named subroutines apart. */
  or?: Range;
  /** Dotted receiver before the callee (`['obj','inner']` for `obj.inner.f()`). */
  rp?: string[];
  /** How the callee was written. */
  ck?: IndexCallKind;
  /** Resolution rule that does not fall out of the source alone. */
  rh?: IndexResolveHint;
  /** Resolved target symbol id, when the call was resolved. */
  t?: SymbolId;
}

/** Canonical order of the modifier flags in the artifact. */
const MODIFIER_ORDER = [
  'virtual',
  'pureVirtual',
  'override',
  'extern',
  'prototype',
  'static',
  'local',
  'protected',
  'automatic',
] as const;

/** One method modifier name, as written in `index.json`. */
export type IndexMethodModifier = (typeof MODIFIER_ORDER)[number];

/**
 * One subroutine/method declaration, as `index.json` records it.
 *
 * `decl` is the prototype/header and `body` is the separate implementation of
 * an out-of-class definition; both point at source ranges so a reader can
 * review where the symbol is written without re-parsing.
 */
export interface IndexMethod {
  /** Declared name. */
  name: string;
  /** `function`, `task` or `constructor`. */
  kind: 'function' | 'task' | 'constructor';
  /** Class that owns the method; the declaring module for a free subroutine. */
  owner: string;
  /** Stable symbol id of the declaration. */
  id: SymbolId;
  /** Declaration range (prototype/header). */
  decl: Range;
  /** Body range when the body is written apart from the declaration. */
  body?: Range;
  /** True when a body was found for this declaration. */
  hasBody: boolean;
  /** Modifier flags actually written, in `MODIFIER_ORDER`. */
  mods?: IndexMethodModifier[];
  /** Argument names, in declaration order. */
  args: string[];
  /** Calls written in this subroutine. */
  calls: IndexCall[];
}

/** Class-only details, recorded on the class's module entry. */
export interface IndexClassMeta {
  /** Superclass named by `extends`. */
  extends?: string;
  /** Names named by `implements`, source order. */
  implements?: string[];
  /** True for a `virtual class`. */
  virtual?: boolean;
  /** True for an `interface class`. */
  interfaceClass?: boolean;
}

/** Everything `index.json` records for one module definition. */
export interface IndexModule {
  kind: ModuleKind;
  nameRange: Range;
  ports: IndexPort[];
  /** Port name order as written in the header. */
  portOrder: string[];
  params: string[];
  decls: string[];
  /** Number of references (the list itself is too large to carry). */
  refs: number;
  includes: string[];
  instances: IndexEdge[];
  /** Subroutines declared in this module, source order. */
  methods: IndexMethod[];
  /** Every call in this module, including calls inside subroutine bodies. */
  calls: IndexCall[];
  /** Class-only details, when the module is a class. */
  classMeta?: IndexClassMeta;
}

/** The modules declared in one file, plus the hash they were computed at. */
export interface IndexFile {
  hash: string;
  modules: string[];
}

export const INDEX_DB_VERSION = 2;

/** The on-disk database: module name → definition, file → its modules. */
export interface IndexDatabase {
  version: number;
  generatedAt: string;
  /** Fingerprint of the source files this was built from; empty means unknown. */
  source: string;
  files: Record<string, IndexFile>;
  modules: Record<string, IndexModule>;
  /**
   * Methods whose body is written outside the module that declares them, keyed
   * by `SymbolId` and only present when there is at least one. The declaring
   * class still lists the declaration in its own `methods`; this map re-keys
   * the body so a cross-module reader finds it without scanning every module.
   */
  methods?: Record<string, IndexMethod>;
}

/** The minimum index surface this database needs. */
export type IndexSource = Pick<HdlIndex, 'modulesInFile' | 'resolveModule'>;

function keySorted<T>(map: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(map).sort()) {
    out[key] = map[key];
  }
  return out;
}

function modifierFlags(mods: MethodModifiers | undefined): IndexMethodModifier[] {
  const out: IndexMethodModifier[] = [];
  if (!mods) {
    return out;
  }
  for (const flag of MODIFIER_ORDER) {
    if (mods[flag]) {
      out.push(flag);
    }
  }
  return out;
}

function indexCall(call: CallSite): IndexCall {
  const out: IndexCall = {
    n: call.name,
    p: call.fullPath,
    r: call.range,
    cr: call.callRange,
    ac: call.argCount,
  };
  if (call.owner !== undefined) {
    out.o = call.owner;
  }
  if (call.ownerRange) {
    out.or = call.ownerRange;
  }
  if (call.receiverPath && call.receiverPath.length > 0) {
    out.rp = [...call.receiverPath];
  }
  if (call.callKind) {
    out.ck = call.callKind;
  }
  if (call.resolveHint) {
    out.rh = call.resolveHint;
  }
  if (call.targetSymbolId) {
    out.t = call.targetSymbolId;
  }
  return out;
}

function indexMethod(fn: FunctionDecl, mod: ModuleDef): IndexMethod {
  const kind = subroutineKind(fn);
  const declaredBody =
    fn.hasBody ??
    !(fn.modifiers?.extern || fn.modifiers?.prototype || fn.modifiers?.pureVirtual);
  const mods = modifierFlags(fn.modifiers);
  const owner = fn.ownerClass ?? mod.name;
  const classLike =
    mod.kind === 'class' || mod.kind === 'interface' || mod.classMeta?.isInterfaceClass === true;
  const idName = classLike || fn.ownerClass ? `${owner}::${fn.name}` : fn.name;
  return {
    name: fn.name,
    kind,
    owner,
    id: fn.symbolId ?? makeSymbolId(mod.file, kind, idName, fn.declRange ?? fn.nameRange),
    decl: fn.declRange ?? fn.range,
    ...(fn.defRange ? { body: fn.defRange } : {}),
    hasBody: declaredBody,
    ...(mods.length > 0 ? { mods } : {}),
    args: fn.args.map((arg) => arg.name),
    calls: (fn.calls ?? []).map(indexCall),
  };
}

function indexClassMeta(def: ModuleDef): IndexClassMeta | undefined {
  const meta = def.classMeta;
  const out: IndexClassMeta = {};
  const parent = def.superClass ?? meta?.extendsName;
  if (parent) {
    out.extends = parent;
  }
  if (meta?.implementsNames && meta.implementsNames.length > 0) {
    out.implements = [...meta.implementsNames];
  }
  if (meta?.isVirtual) {
    out.virtual = true;
  }
  if (meta?.isInterfaceClass) {
    out.interfaceClass = true;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Build the index database from the index and the file set already collected
 * for a refresh. Modules are keyed by name; a name defined twice (an RTL module
 * and a stub) keeps the first definition, matching `resolveModule`.
 *
 * A subroutine belongs to its declaring module's `methods`; one whose
 * `ownerClass` names a different module is additionally re-keyed by `SymbolId`
 * in the top-level `methods` map, which is how an out-of-class body stays
 * reachable without duplicating it into the class's own list.
 */
export function buildIndexDatabase(
  index: IndexSource,
  inputs: FileInput[],
  generatedAt: string,
  source: string,
): IndexDatabase {
  const files: Record<string, IndexFile> = {};
  const modules: Record<string, IndexModule> = {};
  const externalMethods: Record<string, IndexMethod> = {};
  for (const input of inputs) {
    const defs = index.modulesInFile(input.file).slice().sort((a, b) => a.name.localeCompare(b.name));
    files[input.rel] = { hash: input.hash, modules: defs.map((d) => d.name) };
    for (const def of defs) {
      if (modules[def.name]) {
        continue;
      }
      const methods = def.funcs.map((fn) => indexMethod(fn, def));
      const classMeta = indexClassMeta(def);
      modules[def.name] = {
        kind: def.kind,
        nameRange: def.nameRange,
        ports: def.ports.map((p) => {
          const port: IndexPort = { name: p.name, direction: p.direction };
          if (p.interfaceName) {
            port.interface = p.interfaceName;
          }
          return port;
        }),
        portOrder: [...def.portOrder],
        params: def.params.map((p) => p.name),
        decls: def.decls.filter((d) => !d.implicit).map((d) => d.name),
        refs: def.refs.length,
        includes: [...def.includes],
        instances: def.instances.map((inst) => {
          const child = index.resolveModule(inst.moduleName, def.file);
          return {
            i: inst.genPrefix ? `${inst.genPrefix}.${inst.name}` : inst.name,
            m: inst.moduleName,
            g: inst.genPrefix ?? '',
            r: inst.range,
            ok: !!child,
          };
        }),
        methods: methods.filter((method) => method.owner === def.name),
        calls: (def.calls ?? []).map(indexCall),
        ...(classMeta ? { classMeta } : {}),
      };
      for (const method of methods) {
        if (method.owner !== def.name && !externalMethods[method.id]) {
          externalMethods[method.id] = method;
        }
      }
    }
  }
  return {
    version: INDEX_DB_VERSION,
    generatedAt,
    source,
    files: keySorted(files),
    modules: keySorted(modules),
    ...(Object.keys(externalMethods).length > 0 ? { methods: keySorted(externalMethods) } : {}),
  };
}

/** Compact, stable serialisation. Every map is inserted key-sorted. */
export function serializeIndexDatabase(db: IndexDatabase): string {
  return JSON.stringify(db);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Parse a database written by an earlier run; `undefined` when unusable. */
export function parseIndexDatabase(text: string): IndexDatabase | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.version !== INDEX_DB_VERSION) {
    return undefined;
  }
  if (!isRecord(value.files) || !isRecord(value.modules)) {
    return undefined;
  }
  if (value.methods !== undefined && !isRecord(value.methods)) {
    return undefined;
  }
  const methods = isRecord(value.methods) ? (value.methods as Record<string, IndexMethod>) : undefined;
  return {
    version: INDEX_DB_VERSION,
    generatedAt: typeof value.generatedAt === 'string' ? value.generatedAt : '',
    source: typeof value.source === 'string' ? value.source : '',
    files: value.files as Record<string, IndexFile>,
    modules: value.modules as Record<string, IndexModule>,
    ...(methods ? { methods } : {}),
  };
}

export interface IndexDbStats {
  files: number;
  modules: number;
  ports: number;
  instances: number;
}

export function indexDbStats(db: IndexDatabase | undefined): IndexDbStats {
  const out: IndexDbStats = { files: 0, modules: 0, ports: 0, instances: 0 };
  if (!db) {
    return out;
  }
  out.files = Object.keys(db.files).length;
  for (const mod of Object.values(db.modules)) {
    out.modules++;
    out.ports += mod.ports.length;
    out.instances += mod.instances.length;
  }
  return out;
}
