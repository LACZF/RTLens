/**
 * Workspace index: the single source of truth for every language feature.
 *
 * Deliberately free of any `vscode` import so it can be unit tested and reused.
 * The index is rebuilt on activation; `addFile` / `removeFile` keep it in sync
 * as documents change.
 */

import { parseSource } from './parser';
import type { CallSite, ModuleDef, ModuleKind, PortDecl, VarDecl, ParamDecl, FunctionDecl, FileScopeDecls, DataType, InstanceSite, MacroDef, MethodModifiers, Range, SymbolId } from './ast';
import { MapScope, typeWidth } from './fold';
import { buildFileJumps, lookupInTable, type FileJumps, type JumpEntry } from './jump';
import { unresolvedInstances } from './problems';
import { invalidateScopeIndex, scopeIndexOf } from './scopeIndex';
import { resolveSubroutine, splitScopePath, subroutineKind, symbolIdOf } from './subroutine';

/**
 * How many files keep their saved relations at once, and how many relations
 * they may hold together.
 *
 * A saved relation is small next to the parse tree it came from, but a large
 * design resolves names in a great many files and the maps would otherwise grow
 * with everything ever queried. Tables are kept least-recently-used-first and
 * the least recently used ones are dropped once either bound is reached; the
 * table being built is never dropped, so a single file bigger than the entry
 * budget still works - it is just the only one kept.
 */
export const MAX_JUMP_TABLES = 128;
export const MAX_JUMP_ENTRIES = 262144;

/** A saved table plus the index epochs it was built at. */
interface StoredJumps {
  table: FileJumps;
  /** `missEpoch` when built: a miss may resolve once a file is added. */
  missEpoch: number;
  /** `preferEpoch` when built: a name changed precedence. */
  preferEpoch: number;
}

export interface IndexStats {
  files: number;
  modules: number;
  unresolvedInstances: number;
  parseMs: number;
}

/** One place a class/interface method is written: a declaration or a body. */
export interface MethodSite {
  /** File that holds this site. */
  file: string;
  /** Module the `FunctionDecl` was found in, for scope and ownership queries. */
  module: ModuleDef;
  /** The IR declaration behind this site. */
  decl: FunctionDecl;
  /** Identifier range - the jump target. */
  nameRange: Range;
  /** Whole declaration / body extent. */
  range: Range;
  /** True when this site carries the method body. */
  hasBody: boolean;
  /** Stable identity of the site; equal to the declaration's id when it has one. */
  symbolId: SymbolId;
}

/**
 * A class/interface method after its declaration and any out-of-class body have
 * been reconciled.
 *
 * The parser may write `extern function void run();` inside class `C` and
 * `function void C::run();` in another file as two separate declarations. The
 * record joins them by owner and name; a method with only a body has the same
 * site as both declaration and definition.
 */
export interface MethodRecord {
  /** Owner as written: `C`, or a qualified `pkg::C`. */
  owner: string;
  /** Method name; `new` for a constructor. */
  name: string;
  kind: 'function' | 'task' | 'constructor';
  /** Stable id of the reconciled symbol. */
  symbolId: SymbolId;
  /** Qualifiers from the declaration, falling back to the body. */
  modifiers?: MethodModifiers;
  /** Declaration / prototype site, when one exists (else the body site). */
  declaration: MethodSite;
  /** Body site, when one exists (else the declaration site). */
  definition: MethodSite;
  /** Every contributing site, declaration first, in deterministic order. */
  sites: MethodSite[];
}

/** One method site a file contributed, so removal can take it back. */
interface MethodContribution {
  owner: string;
  name: string;
  site: MethodSite;
}

interface IndexedCallSite {
  mod: ModuleDef;
  site: CallSite;
}

/**
 * One reverse edge of the instance graph: a module that instantiates
 * `inst.moduleName`. Kept in `HdlIndex.parentIndex` and maintained
 * incrementally, so "who instantiates this module" is O(parents) instead of a
 * scan over every module's instance list.
 */
export interface ParentRef {
  /** The instantiating module definition. */
  parent: ModuleDef;
  /** The instantiating module's name (== `parent.name`). */
  parentModule: string;
  /** The file holding the instantiation (== `parent.file`). */
  file: string;
  /** The instantiation site. */
  inst: InstanceSite;
}

export interface TopCandidate {
  name: string;
  def: ModuleDef;
  /** Instantiation count across the workspace. */
  instantiatedBy: number;
  reason: 'never-instantiated' | 'explicit' | 'not-a-module';
}

export class HdlIndex {
  /** Module name -> definitions (more than one when a name is defined twice). */
  private byName = new Map<string, ModuleDef[]>();
  /** Absolute file path -> modules found in it. */
  private byFile = new Map<string, ModuleDef[]>();
  /** File paths currently indexed. */
  private files = new Set<string>();
  /**
   * Every file handed to `addFile`, headers included. `files` only holds files
   * that have a module in them - that is what `stats.files` counts - but an
   * `` `include `` has to be able to name a header, which has none.
   */
  private parsed = new Set<string>();
  /**
   * A file that declares something outside any module and holds no module
   * itself - a header. Its declarations have no module to live on, so they are
   * kept here and lent to the modules of the files that `` `include `` it.
   */
  private headerScope = new Map<string, FileScopeDecls>();
  /** File path -> the files it `` `include ``s, as written. */
  private fileIncludes = new Map<string, string[]>();
  /**
   * File path -> the `` `define `` macros declared there, by name. A macro is
   * textual, so a reference (`WIDTH) does not resolve like a symbol in a scope -
   * it lands on the definition that was seen.
   */
  private macrosByFile = new Map<string, Map<string, MacroDef>>();
  /**
   * Saved navigation relations per file: identifier occurrence -> declaration.
   * Insertion order is least-recently-used first, which is what the eviction
   * uses; `lookupJump` re-inserts a table on every hit to keep it fresh.
   */
  private jumpTables = new Map<string, StoredJumps>();
  /** Relations held across every table, the budget the eviction watches. */
  private jumpEntries = 0;
  /** Bumped when a file is (re)indexed, because a miss may now resolve. */
  private missEpoch = 0;
  /**
   * Bumped when a name changes the answer it will get: a duplicate module name
   * appeared, or an included header lent declarations into a module. Only then
   * can a *saved hit* take the user somewhere else, so hits survive every other
   * change and the tables do not have to be rebuilt while typing.
   */
  private preferEpoch = 0;
  /** Tables built so far - read by tests to see the cache at work. */
  private jumpBuilds = 0;
  /**
   * Class/interface methods, keyed by owner and name. The sites are kept apart
   * from the reconciled record so a body written in another file can be added
   * or removed without rebuilding the whole table.
   */
  private methodSites = new Map<string, Map<string, MethodSite[]>>();
  /** File -> the method sites it contributed, so `removeFile` can take them back. */
  private methodContribsByFile = new Map<string, MethodContribution[]>();
  /** `${owner}\0${name}` -> the reconciled record. */
  private methodRecords = new Map<string, MethodRecord>();
  private callSitesByName = new Map<string, IndexedCallSite[]>();
  private callSitesByFile = new Map<string, IndexedCallSite[]>();
  /**
   * Reverse instance edges, module name -> the sites that instantiate it.
   * Maintained incrementally by `addFile`/`removeFile` (see {@link addEdges}),
   * so a reverse query never scans the whole index.
   */
  private parentIndex = new Map<string, ParentRef[]>();
  /** Reverse edges a single file contributed, so `removeFile` can take them back. */
  private fileEdges = new Map<string, ParentRef[]>();
  /** Bumped whenever the instance edges change, so derived caches can invalidate. */
  private edgeEpochValue = 0;
  /** Modules registered, maintained as files are added and removed. */
  private moduleCount = 0;
  /**
   * Unresolved-instance count, computed on first read after a change.
   *
   * Counting it inside `addFile` would rescan every module and every instance
   * of the workspace per file - quadratic over a scan, and the extension host
   * runs that scan synchronously. Nothing reads the number during the scan, so
   * it is paid once, on demand, and invalidated by the next change.
   */
  private unresolvedCache: number | undefined;
  /** Time spent in the parser, accumulated per file. */
  private parseMs = 0;

  get stats(): IndexStats {
    if (this.unresolvedCache === undefined) {
      this.unresolvedCache = this.countUnresolvedInstances();
    }
    return {
      files: this.files.size,
      modules: this.moduleCount,
      unresolvedInstances: this.unresolvedCache,
      parseMs: this.parseMs,
    };
  }

  /** Parse and register a file. Returns the modules found. */
  addFile(file: string, source: string): ModuleDef[] {
    this.removeFile(file);
    const parseStart = Date.now();
    const res = parseSource(file, source);
    this.parseMs += Date.now() - parseStart;
    const mods = res.modules;
    this.parsed.add(file);
    if (res.includes.length > 0) {
      this.fileIncludes.set(file, res.includes);
    }
    if (res.macros.length > 0) {
      const byName = new Map<string, MacroDef>();
      // A redefinition wins: the compiler sees the last `define. The map is
      // rebuilt per file, so a renamed macro cannot leave a stale target.
      for (const m of res.macros) {
        byName.set(m.name, m);
      }
      this.macrosByFile.set(file, byName);
    } else {
      this.macrosByFile.delete(file);
    }
    if (mods.length === 0) {
      // No module to hang the types on, so this is a header: keep them for the
      // files that include it.
      if (res.fileScoped.decls.length > 0 || res.fileScoped.params.length > 0) {
        this.headerScope.set(file, res.fileScoped);
        // Files added before this header cannot have seen it, so they get
        // another chance now.
        for (const other of [...this.byFile.keys()]) {
          if (other !== file) {
            this.lendHeaderDecls(other);
          }
        }
      }
    }
    return this.registerModules(file, mods);
  }

  /**
   * Register already-parsed module definitions for `file`, replacing whatever
   * the index held for it. `addFile` parses first and lands here; this entry
   * point is for IR produced elsewhere (tests, an external parser).
   */
  addModules(file: string, mods: ModuleDef[]): ModuleDef[] {
    this.removeFile(file);
    this.parsed.add(file);
    return this.registerModules(file, mods);
  }

  private registerModules(file: string, mods: ModuleDef[]): ModuleDef[] {
    if (mods.length > 0) {
      // `moduleAtLine` binary-searches this list, so source order has to be the
      // invariant. The parser already emits modules in that order; sorting here
      // is what keeps the lookup honest if that ever changes.
      mods.sort((a, b) => a.range.start.line - b.range.start.line);
      this.byFile.set(file, mods);
      this.files.add(file);
      for (const m of mods) {
        const list = this.byName.get(m.name);
        if (list) {
          // Another file already defines this name, so which definition a bare
          // name resolves to can now change for saved relations too.
          list.push(m);
          this.preferEpoch++;
        } else {
          this.byName.set(m.name, [m]);
        }
      }
    }
    this.addEdges(file, mods);
    this.moduleCount += mods.length;
    this.unresolvedCache = undefined;
    for (const m of mods) {
      this.classifyImportedRefs(m);
    }
    this.lendHeaderDecls(file);
    this.addCallSites(file, mods);
    const methodKeys = this.addMethods(file, mods);
    this.invalidateMethodJumpTables(methodKeys);
    this.annotateCallSites(file, methodKeys);
    // A name that did not resolve before may resolve now, so saved misses are
    // stale even though saved hits are not.
    this.missEpoch++;
    return mods;
  }

  /**
   * Give every module of `file` the declarations of the headers it includes.
   *
   * A `typedef` in a header is visible to every module that includes that
   * header - and to nothing else, which is the rule the language gives and the
   * only one that keeps a shared `bus_t` from leaking into a module that never
   * saw the file. Inside the including module the declaration sits in `decls`
   * like a file-scope typedef of its own file does, so jumps, find-references,
   * hover, the netlist and the generator all pick it up without a second code
   * path. `d.file` stays the header, so a jump opens the header.
   */
  private lendHeaderDecls(file: string): void {
    const mods = this.byFile.get(file);
    if (!mods || mods.length === 0) {
      return;
    }
    const headers = this.includedHeaders(file);
    if (headers.length === 0) {
      return;
    }
    const decls: VarDecl[] = [];
    const params: ParamDecl[] = [];
    for (const h of headers) {
      const scope = this.headerScope.get(h);
      if (scope) {
        decls.push(...scope.decls);
        params.push(...scope.params);
      }
    }
    let lentChanged = false;
    for (const m of mods) {
      // The declarations the header lends are the borrowed ones; if the set of
      // borrowed names is the same before and after, re-adding an unchanged
      // include changed nothing and saved hits stay valid.
      const before = this.borrowedNames(m);
      // Drop the copies from a previous pass first, so adding the same file
      // twice cannot duplicate them, and so a header that stops declaring a
      // name stops lending it.
      m.decls = m.decls.filter((d) => d.file === undefined || d.file === m.file);
      m.params = m.params.filter((p) => p.file === undefined || p.file === m.file);
      const ownDecls = new Set(m.decls.map((d) => d.name));
      const ownParams = new Set(m.params.map((p) => p.name));
      for (const d of decls) {
        if (!ownDecls.has(d.name)) {
          m.decls.unshift(d);
          ownDecls.add(d.name);
        }
      }
      for (const p of params) {
        if (!ownParams.has(p.name)) {
          m.params.unshift(p);
          ownParams.add(p.name);
        }
      }
      // The name tables were built from `decls`/`params` as they were before
      // the header was lent, so they no longer describe this module.
      invalidateScopeIndex(m);
      const after = this.borrowedNames(m);
      if (before.size !== after.size || [...before].some((k) => !after.has(k))) {
        lentChanged = true;
      }
    }
    if (lentChanged) {
      // A borrowed name appeared or vanished: a saved hit may now mean the
      // imported declaration or the header's, so the tables have to be rebuilt
      // rather than only the misses retried.
      this.preferEpoch++;
    }
  }

  /** Names a module holds that its own file did not declare: its headers'. */
  private borrowedNames(mod: ModuleDef): Set<string> {
    const out = new Set<string>();
    for (const d of mod.decls) {
      if (d.file !== undefined && d.file !== mod.file) {
        out.add(`d:${d.name}`);
      }
    }
    for (const p of mod.params) {
      if (p.file !== undefined && p.file !== mod.file) {
        out.add(`p:${p.name}`);
      }
    }
    return out;
  }

  /**
   * The indexed files `file` reaches through `` `include ``, nearest first.
   * An include is written the way the compiler sees it, so an exact path is
   * tried first, then the same directory, then any file with that name; a
   * header that includes another header is followed, with a guard against a
   * cycle.
   */
  private includedHeaders(file: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>([file]);
    const queue = [...(this.fileIncludes.get(file) ?? [])];
    while (queue.length > 0) {
      const inc = queue.shift() as string;
      const hit = this.resolveIncludeFile(inc, file);
      if (!hit || seen.has(hit)) {
        continue;
      }
      seen.add(hit);
      out.push(hit);
      queue.push(...(this.fileIncludes.get(hit) ?? []));
    }
    return out;
  }

  resolveInclude(fromFile: string, include: string): string | undefined {
    return this.resolveIncludeFile(include, fromFile);
  }

  private resolveIncludeFile(include: string, fromFile: string): string | undefined {
    if (this.parsed.has(include)) {
      return include;
    }
    const dir = dirname(fromFile);
    const sameDir = `${dir}/${include}`;
    if (this.parsed.has(sameDir)) {
      return sameDir;
    }
    const want = basename(include);
    for (const f of this.parsed) {
      if (basename(f) === want) {
        return f;
      }
    }
    return undefined;
  }

  /**
   * The parser can only read the packages in the file it is walking, so a name
   * imported from another file is still `unknown` by the time it finishes. The
   * index sees every file, so it settles those kinds here: a constant borrowed
   * from a package is a parameter wherever the package lives.
   */
  private classifyImportedRefs(mod: ModuleDef): void {
    if (mod.imports.length === 0) {
      return;
    }
    for (const r of mod.refs) {
      if (r.kind !== 'unknown') {
        continue;
      }
      const hit = this.findDecl(mod, r.name);
      if (!hit) {
        continue;
      }
      if (hit.kind === 'param') {
        r.kind = 'param';
      } else if (hit.kind === 'function') {
        r.kind = 'function';
      } else {
        r.kind = hit.kind === 'var' && hit.decl.kind === 'typedef' ? 'type' : 'signal';
      }
    }
  }

  removeFile(file: string): void {
    // Saved relations are dropped granularly: the file's own table, and every
    // table whose targets live in the file - their ranges just moved or went
    // away. A table that only points elsewhere stays valid, which is what keeps
    // one edited file from invalidating the whole workspace.
    this.dropJumpTable(file);
    for (const [other, stored] of this.jumpTables) {
      if (stored.table.targetFiles.has(file)) {
        this.dropJumpTable(other);
      }
    }
    this.removeCallSites(file);
    // A body that vanished can change which file a method jump lands in even
    // though that file itself did not change, so the method tables go first.
    this.invalidateMethodJumpTables(this.removeMethods(file));
    // A header is in the index without holding a module, so the bookkeeping
    // below has to happen before the early return.
    const wasHeader = this.headerScope.delete(file);
    this.fileIncludes.delete(file);
    this.macrosByFile.delete(file);
    this.parsed.delete(file);
    this.removeEdges(file);
    const mods = this.byFile.get(file);
    if (!mods) {
      if (wasHeader) {
        for (const other of [...this.byFile.keys()]) {
          this.lendHeaderDecls(other);
        }
      }
      return;
    }
    for (const m of mods) {
      const list = this.byName.get(m.name);
      if (!list) {
        continue;
      }
      const kept = list.filter((x) => x.file !== file);
      if (kept.length) {
        this.byName.set(m.name, kept);
      } else {
        this.byName.delete(m.name);
      }
    }
    this.byFile.delete(file);
    this.files.delete(file);
    this.moduleCount -= mods.length;
    this.unresolvedCache = undefined;
  }

  clear(): void {
    this.byName.clear();
    this.byFile.clear();
    this.files.clear();
    this.headerScope.clear();
    this.fileIncludes.clear();
    this.macrosByFile.clear();
    this.parsed.clear();
    this.jumpTables.clear();
    this.jumpEntries = 0;
    this.methodSites.clear();
    this.methodContribsByFile.clear();
    this.methodRecords.clear();
    this.callSitesByName.clear();
    this.callSitesByFile.clear();
    this.parentIndex.clear();
    this.fileEdges.clear();
    this.edgeEpochValue++;
    this.moduleCount = 0;
    this.unresolvedCache = undefined;
    this.parseMs = 0;
  }

  /**
   * Where the identifier under the cursor lands, from the relations saved for
   * `file`.
   *
   * The table is built on the first query and kept until something invalidates
   * it: the file changed, a target inside it changed, or a name it resolved
   * appears somewhere new. A saved hit keeps pointing at a file that did not
   * change, so typing in one file does not force every other open file to be
   * rebuilt on its next jump. Everything after the build is a per-line lookup.
   */
  lookupJump(file: string, source: string, line: number, character: number): JumpEntry | undefined {
    if (!this.byFile.has(file)) {
      // No module of this file is in the index, so there is no scope to resolve
      // names against - a file the scan excluded, for instance.
      return undefined;
    }
    const stored = this.jumpTables.get(file);
    if (stored) {
      const entry = lookupInTable(stored.table, line, character);
      const missStale = stored.missEpoch !== this.missEpoch;
      const preferStale = stored.preferEpoch !== this.preferEpoch;
      if (!preferStale && (!missStale || (entry && entry.target))) {
        // Nothing a later file could change: a hit keeps its target (a changed
        // target file would have dropped the table), a miss with no file added
        // since is still a miss, and only a targetless instance or a miss has
        // to be retried after a file was added.
        this.touchJumpTable(file, stored);
        return entry;
      }
    }
    const table = buildFileJumps(this, file, source);
    this.jumpBuilds++;
    this.insertJumpTable(file, { table, missEpoch: this.missEpoch, preferEpoch: this.preferEpoch });
    return lookupInTable(table, line, character);
  }

  /** The freshly built table goes in as most-recently-used, evicting the rest. */
  private insertJumpTable(file: string, stored: StoredJumps): void {
    this.dropJumpTable(file);
    this.jumpTables.set(file, stored);
    this.jumpEntries += stored.table.count;
    while (
      (this.jumpEntries > MAX_JUMP_ENTRIES || this.jumpTables.size > MAX_JUMP_TABLES) &&
      this.jumpTables.size > 1
    ) {
      const lru = this.jumpTables.keys().next();
      if (lru.done) {
        break;
      }
      // The table just inserted is the last, so the first is never it while
      // more than one is held - a single table may exceed the budget.
      this.dropJumpTable(lru.value);
    }
  }

  /** A lookup that hit marks the table as recently used, so it is evicted last. */
  private touchJumpTable(file: string, stored: StoredJumps): void {
    this.jumpTables.delete(file);
    this.jumpTables.set(file, stored);
  }

  private dropJumpTable(file: string): void {
    const stored = this.jumpTables.get(file);
    if (stored) {
      this.jumpEntries -= stored.table.count;
      this.jumpTables.delete(file);
    }
  }

  /** Tables currently held, for the index log and the tests. */
  get jumpTableCount(): number {
    return this.jumpTables.size;
  }

  /** Relations currently held across all tables. */
  get jumpEntryCount(): number {
    return this.jumpEntries;
  }

  /** How many tables were built, which is the cache's own hit counter. */
  get jumpBuildCount(): number {
    return this.jumpBuilds;
  }

  get indexedFiles(): string[] {
    return [...this.files];
  }

  private countUnresolvedInstances(): number {
    // The same rule the Problems view shows - gate primitives are built in and
    // several instances sharing one line are one missing module - so the count
    // in the log can never disagree with the rows the user reads.
    return unresolvedInstances(this).length;
  }

  /** All definitions of a module name. */
  allDefs(name: string): ModuleDef[] {
    return this.byName.get(name) ?? [];
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  /** All indexed module names. */
  moduleNames(): string[] {
    return [...this.byName.keys()];
  }

  /** Every indexed module definition. */
  allModules(): ModuleDef[] {
    const out: ModuleDef[] = [];
    for (const list of this.byName.values()) {
      out.push(...list);
    }
    return out;
  }

  /**
   * The reverse instance edges of `moduleName`: every site that instantiates
   * it, with the instantiating definition and file. Backed by the incrementally
   * maintained `parentIndex`, so this is O(parents) and never scans the
   * workspace - the upward walk (`containingDesign`, trace) is the hot path.
   */
  parentsOf(moduleName: string): ParentRef[] {
    return this.parentIndex.get(moduleName) ?? [];
  }

  /**
   * Every place `moduleName` is instantiated: the instantiating module's name
   * together with the instance, wherever it sits. A thin view over
   * {@link parentsOf} kept for callers that only need the name.
   */
  instantiatorsOf(moduleName: string): { parent: string; inst: InstanceSite }[] {
    return this.parentsOf(moduleName).map((p) => ({ parent: p.parentModule, inst: p.inst }));
  }

  /** The epoch of the instance-edge database; changes when an edge is added or removed. */
  get edgeEpoch(): number {
    return this.edgeEpochValue;
  }

  /** Record the reverse edges a file's modules contribute. */
  private addEdges(file: string, mods: ModuleDef[]): void {
    const edges: ParentRef[] = [];
    for (const m of mods) {
      for (const inst of m.instances) {
        const ref: ParentRef = { parent: m, parentModule: m.name, file: m.file, inst };
        edges.push(ref);
        const list = this.parentIndex.get(inst.moduleName);
        if (list) {
          list.push(ref);
        } else {
          this.parentIndex.set(inst.moduleName, [ref]);
        }
      }
    }
    if (edges.length > 0) {
      this.fileEdges.set(file, edges);
    }
    this.edgeEpochValue++;
  }

  /** Take back the reverse edges a file contributed, when it is reindexed or removed. */
  private removeEdges(file: string): void {
    const edges = this.fileEdges.get(file);
    if (!edges) {
      return;
    }
    for (const ref of edges) {
      const list = this.parentIndex.get(ref.inst.moduleName);
      if (!list) {
        continue;
      }
      const i = list.indexOf(ref);
      if (i >= 0) {
        list.splice(i, 1);
      }
      if (list.length === 0) {
        this.parentIndex.delete(ref.inst.moduleName);
      }
    }
    this.fileEdges.delete(file);
    this.edgeEpochValue++;
  }

  get fileCount(): number {
    return this.files.size;
  }

  /** Every indexed file path. */
  allFiles(): string[] {
    return [...this.files];
  }

  /** Modules declared in a file. */
  modulesInFile(file: string): ModuleDef[] {
    return this.byFile.get(file) ?? [];
  }

  /**
   * The module enclosing a 0-based line, or undefined when the line is outside
   * every module of the file. `addFile` keeps the list sorted by start line, so
   * the module that could contain the line is found by binary search instead of
   * by walking: the last one starting at or before the line. Modules cannot
   * nest, so that single candidate is the answer - a line in the gap between
   * two modules belongs to neither, and the walk stops there.
   */
  moduleAtLine(file: string, line0: number): ModuleDef | undefined {
    const mods = this.byFile.get(file);
    if (!mods || mods.length === 0) {
      return undefined;
    }
    let lo = 0;
    let hi = mods.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (mods[mid].range.start.line <= line0) {
        at = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (at < 0) {
      return undefined;
    }
    const candidate = mods[at];
    return candidate.range.end.line >= line0 ? candidate : undefined;
  }

  /**
   * Best definition of a module name. Prefers a definition in the same
   * directory as `fromFile` (RTL and its testbench are often both in scope and
   * a module may legitimately be defined twice, e.g. a black-box stub).
   */
  resolveModule(name: string, fromFile?: string): ModuleDef | undefined {
    const list = this.byName.get(name);
    if (!list || list.length === 0) {
      return undefined;
    }
    if (list.length === 1) {
      return list[0];
    }
    if (fromFile) {
      const dir = dirname(fromFile);
      const same = list.find((m) => dirname(m.file) === dir);
      if (same) {
        return same;
      }
    }
    return list[0];
  }

  /** Resolve an interface / modport definition. */
  resolveInterface(name: string): ModuleDef | undefined {
    const def = this.resolveModule(name);
    return def && (def.kind === 'interface' || def.kind === 'class') ? def : undefined;
  }

  /**
   * The `` `define `` a reference names. A macro is textual, so there is no
   * scope to search: a definition in the same file wins (a macro is usually
   * used right below its `define), then one in the same directory, then any.
   * The last `define of a file wins, matching what the compiler sees.
   */
  resolveMacro(name: string, fromFile?: string): MacroDef | undefined {
    let first: MacroDef | undefined;
    let sameDir: MacroDef | undefined;
    const from = fromFile ? dirname(fromFile) : undefined;
    for (const defs of this.macrosByFile.values()) {
      const def = defs.get(name);
      if (!def) {
        continue;
      }
      if (fromFile && def.file === fromFile) {
        return def;
      }
      if (!first) {
        first = def;
      }
      if (from !== undefined && dirname(def.file) === from) {
        sameDir = def;
      }
    }
    return sameDir ?? first;
  }

  /** Find a signal / port / parameter / function declaration by name in a module. */
  /**
   * The declaration of `name` visible in `mod`, with the scope that declares it.
   * `owner` is normally `mod` itself; it differs when the name was borrowed with
   * `import`, because then the package holds the declaration, and a caller that
   * wants to navigate there has to know that.
   */
  findDecl(mod: ModuleDef, name: string):
    | { kind: 'port'; decl: PortDecl; owner: ModuleDef }
    | { kind: 'param'; decl: ParamDecl; owner: ModuleDef }
    | { kind: 'var'; decl: VarDecl; owner: ModuleDef }
    | { kind: 'function'; decl: FunctionDecl; owner: ModuleDef }
    | { kind: 'arg'; decl: PortDecl; owner: ModuleDef }
    | undefined {
    return this.findDeclIn(mod, name, new Set([mod]));
  }

  /**
   * `import pkg::name;` makes the package's declaration this module's own, in
   * every file the index holds - not only the ones the parser could read while
   * it walked the module. `seen` stops two packages importing each other from
   * looping.
   */
  private findDeclIn(
    mod: ModuleDef,
    name: string,
    seen: Set<ModuleDef>,
  ): ReturnType<HdlIndex['findDecl']> {
    const ix = scopeIndexOf(mod);
    const port = ix.ports.get(name);
    if (port) {
      return { kind: 'port', decl: port, owner: mod };
    }
    const param = ix.params.get(name);
    if (param) {
      return { kind: 'param', decl: param, owner: mod };
    }
    const v = ix.decls.get(name);
    if (v) {
      return { kind: 'var', decl: v, owner: mod };
    }
    const f = ix.funcs.get(name);
    if (f) {
      return { kind: 'function', decl: f, owner: mod };
    }
    // An argument of a function or task is a declaration too: a reference in the
    // body has nothing else to resolve against.
    const arg = ix.args.get(name);
    if (arg) {
      return { kind: 'arg', decl: arg, owner: mod };
    }
    if (mod.kind === 'class' && mod.superClass) {
      const base = this.resolveModule(mod.superClass, mod.file);
      if (base && !seen.has(base)) {
        seen.add(base);
        const hit = this.findDeclIn(base, name, seen);
        if (hit) {
          return hit;
        }
      }
    }
    for (const imp of mod.imports) {
      if (!imp.wildcard && !imp.names.some((n) => n.name === name)) {
        continue;
      }
      const pkg = this.resolveModule(imp.pkg, mod.file);
      if (!pkg || seen.has(pkg)) {
        continue;
      }
      seen.add(pkg);
      const hit = this.findDeclIn(pkg, name, seen);
      if (hit) {
        return hit;
      }
    }
    return undefined;
  }

  /**
   * The method `owner::name` after reconciling an in-class declaration with an
   * out-of-class body, or undefined when the owner declares no such method.
   *
   * `owner` may be written exactly as the class/interface is named, or as a
   * qualified `pkg::C`; an exact owner wins and the last `::` segment is the
   * fallback. When the owner does not declare the name itself, its implemented
   * interfaces and superclass are searched, in that order, so an inherited
   * method resolves without a second lookup in the caller.
   */
  findMethod(owner: string, name: string, fromFile?: string): MethodRecord | undefined {
    const seenOwners = new Set<string>();
    const seenModules = new Set<ModuleDef>();
    const walk = (ownerName: string): MethodRecord | undefined => {
      for (const key of this.ownerKeyCandidates(ownerName, fromFile)) {
        if (seenOwners.has(key)) {
          continue;
        }
        seenOwners.add(key);
        const hit = this.methodRecords.get(methodKey(key, name));
        if (hit) {
          return hit;
        }
      }
      const mod = this.findOwnerModule(ownerName, fromFile);
      if (!mod || seenModules.has(mod)) {
        return undefined;
      }
      seenModules.add(mod);
      const parents: string[] = [];
      const base = mod.classMeta?.extendsName ?? mod.superClass;
      if (base) {
        parents.push(base);
      }
      for (const impl of mod.classMeta?.implementsNames ?? []) {
        parents.push(impl);
      }
      for (const parent of parents) {
        const hit = walk(parent);
        if (hit) {
          return hit;
        }
      }
      return undefined;
    };
    return walk(owner);
  }

  /**
   * Every method the owner declares, sorted by name. Inherited methods are not
   * included: `findMethod` is the lookup that walks the hierarchy.
   */
  methodsOf(owner: string, fromFile?: string): MethodRecord[] {
    const key = this.pickOwnerKey(owner, fromFile);
    if (key === undefined) {
      return [];
    }
    const byName = this.methodSites.get(key);
    if (!byName) {
      return [];
    }
    const out: MethodRecord[] = [];
    for (const name of [...byName.keys()].sort(compareText)) {
      const record = this.methodRecords.get(methodKey(key, name));
      if (record) {
        out.push(record);
      }
    }
    return out;
  }

  private collectMethodContributions(file: string, mods: ModuleDef[]): MethodContribution[] {
    const out: MethodContribution[] = [];
    for (const mod of mods) {
      const classLike =
        mod.kind === 'class' ||
        mod.kind === 'interface' ||
        mod.classMeta?.isInterfaceClass === true;
      for (const decl of mod.funcs) {
        const owner = decl.ownerClass ?? (classLike ? mod.name : undefined);
        if (!owner) {
          continue;
        }
        const hasBody = functionHasBody(decl);
        const declRange = decl.declRange;
        const defRange = decl.defRange;
        if (declRange && defRange && !sameRange(declRange, defRange)) {
          out.push({
            owner,
            name: decl.name,
            site: makeMethodSite(file, mod, decl, declRange, false),
          });
          out.push({
            owner,
            name: decl.name,
            site: makeMethodSite(file, mod, decl, defRange, true),
          });
        } else {
          const nameRange = defRange ?? declRange ?? decl.nameRange;
          out.push({
            owner,
            name: decl.name,
            site: makeMethodSite(file, mod, decl, nameRange, hasBody),
          });
        }
      }
    }
    return out;
  }

  private addMethods(file: string, mods: ModuleDef[]): Set<string> {
    const contributions = this.collectMethodContributions(file, mods);
    if (contributions.length === 0) {
      return new Set();
    }
    this.methodContribsByFile.set(file, contributions);
    const keys = new Set<string>();
    for (const contribution of contributions) {
      let byName = this.methodSites.get(contribution.owner);
      if (!byName) {
        byName = new Map();
        this.methodSites.set(contribution.owner, byName);
      }
      const list = byName.get(contribution.name);
      if (list) {
        list.push(contribution.site);
      } else {
        byName.set(contribution.name, [contribution.site]);
      }
      keys.add(methodKey(contribution.owner, contribution.name));
    }
    for (const key of keys) {
      this.refreshMethodRecord(key);
    }
    return keys;
  }

  private addCallSites(file: string, mods: ModuleDef[]): void {
    const refs: IndexedCallSite[] = [];
    for (const mod of mods) {
      for (const site of mod.calls ?? []) {
        refs.push({ mod, site });
      }
    }
    if (refs.length === 0) {
      return;
    }
    this.callSitesByFile.set(file, refs);
    for (const ref of refs) {
      const list = this.callSitesByName.get(ref.site.name);
      if (list) {
        list.push(ref);
      } else {
        this.callSitesByName.set(ref.site.name, [ref]);
      }
    }
  }

  private removeCallSites(file: string): void {
    const refs = this.callSitesByFile.get(file);
    if (!refs) {
      return;
    }
    this.callSitesByFile.delete(file);
    for (const ref of refs) {
      const list = this.callSitesByName.get(ref.site.name);
      if (!list) {
        continue;
      }
      const at = list.indexOf(ref);
      if (at >= 0) {
        list.splice(at, 1);
      }
      if (list.length === 0) {
        this.callSitesByName.delete(ref.site.name);
      }
    }
  }

  private annotateCallSites(file: string, methodKeys: Set<string>): void {
    const names = new Set<string>();
    for (const ref of this.callSitesByFile.get(file) ?? []) {
      names.add(ref.site.name);
    }
    for (const key of methodKeys) {
      names.add(splitMethodKey(key).name);
    }
    for (const name of names) {
      for (const ref of this.callSitesByName.get(name) ?? []) {
        if (ref.site.targetSymbolId) {
          continue;
        }
        const symbolId = this.resolveCallSite(ref);
        if (symbolId) {
          ref.site.targetSymbolId = symbolId;
        }
      }
    }
  }

  private resolveCallSite(ref: IndexedCallSite): SymbolId | undefined {
    const { mod, site } = ref;
    const qualified = site.fullPath.includes('::');
    const receiverPath =
      site.receiverPath ??
      (!qualified && site.fullPath.includes('.') ? site.fullPath.split('.').slice(0, -1) : undefined);
    const qualifier = qualified ? splitScopePath(site.fullPath).slice(0, -1) : undefined;
    return resolveSubroutine(this, mod, {
      name: site.name,
      receiverPath,
      qualifier,
      callKind: site.callKind,
      resolveHint: site.resolveHint,
      fullPath: site.fullPath,
    })?.symbolId;
  }

  private removeMethods(file: string): Set<string> {
    const contributions = this.methodContribsByFile.get(file);
    if (!contributions) {
      return new Set();
    }
    this.methodContribsByFile.delete(file);
    const keys = new Set<string>();
    for (const contribution of contributions) {
      keys.add(methodKey(contribution.owner, contribution.name));
      const byName = this.methodSites.get(contribution.owner);
      const list = byName?.get(contribution.name);
      if (!list) {
        continue;
      }
      const at = list.indexOf(contribution.site);
      if (at >= 0) {
        list.splice(at, 1);
      }
      if (list.length === 0) {
        byName?.delete(contribution.name);
      }
      if (byName && byName.size === 0) {
        this.methodSites.delete(contribution.owner);
      }
    }
    for (const key of keys) {
      this.refreshMethodRecord(key);
    }
    return keys;
  }

  private refreshMethodRecord(key: string): void {
    const { owner, name } = splitMethodKey(key);
    const byName = this.methodSites.get(owner);
    const sites = byName?.get(name);
    if (!byName || !sites || sites.length === 0) {
      this.methodRecords.delete(key);
      if (byName) {
        byName.delete(name);
        if (byName.size === 0) {
          this.methodSites.delete(owner);
        }
      }
      return;
    }
    this.methodRecords.set(key, this.buildMethodRecord(owner, name, sites));
  }

  private buildMethodRecord(owner: string, name: string, raw: MethodSite[]): MethodRecord {
    const sites = [...raw].sort(compareMethodSites);
    let declaration: MethodSite | undefined;
    let definition: MethodSite | undefined;
    for (const site of sites) {
      if (site.hasBody) {
        definition ??= site;
      } else {
        declaration ??= site;
      }
    }
    const first = declaration ?? definition ?? sites[0];
    const kind = subroutineKind(first.decl);
    const explicit = declaration?.decl.symbolId ?? definition?.decl.symbolId;
    const symbolId = explicit ?? symbolIdOf(first.module, first.decl);
    const declarationSite = declaration ?? definition ?? first;
    const definitionSite = definition ?? declaration ?? first;
    const withId = (site: MethodSite): MethodSite => ({
      ...site,
      symbolId,
    });
    return {
      owner,
      name,
      kind,
      symbolId,
      modifiers: declarationSite.decl.modifiers ?? definitionSite.decl.modifiers,
      declaration: withId(declarationSite),
      definition: withId(definitionSite),
      sites: sites.map(withId),
    };
  }

  /**
   * Drop the cached jump tables whose result an owner/name change can alter:
   * the files that write the method and the files that call or reference its
   * name. A table that never mentions the name stays valid.
   */
  private invalidateMethodJumpTables(keys: Set<string>): void {
    if (keys.size === 0 || this.jumpTables.size === 0) {
      return;
    }
    const names = new Set<string>();
    const files = new Set<string>();
    for (const key of keys) {
      const { owner, name } = splitMethodKey(key);
      names.add(name);
      for (const mod of this.modulesForOwner(owner)) {
        files.add(mod.file);
      }
      const sites = this.methodSites.get(owner)?.get(name);
      if (sites) {
        for (const site of sites) {
          files.add(site.file);
        }
      }
    }
    for (const file of [...this.jumpTables.keys()]) {
      if (files.has(file) || this.fileMentionsMethods(file, names)) {
        this.dropJumpTable(file);
      }
    }
  }

  private fileMentionsMethods(file: string, names: Set<string>): boolean {
    const mods = this.byFile.get(file);
    if (!mods) {
      return false;
    }
    for (const mod of mods) {
      for (const site of mod.calls ?? []) {
        if (names.has(site.name)) {
          return true;
        }
      }
      for (const ref of mod.refs) {
        if ((ref.kind === 'function' || ref.kind === 'unknown') && names.has(ref.name)) {
          return true;
        }
      }
    }
    return false;
  }

  private modulesForOwner(owner: string): ModuleDef[] {
    const exact = this.byName.get(owner);
    if (exact && exact.length > 0) {
      return exact;
    }
    const leaf = lastSegment(owner);
    return leaf === owner ? [] : this.byName.get(leaf) ?? [];
  }

  private pickOwnerKey(owner: string, fromFile?: string, skipExact = false): string | undefined {
    if (!skipExact && this.methodSites.has(owner)) {
      return owner;
    }
    const leaf = lastSegment(owner);
    const candidates: string[] = [];
    for (const [key, byName] of this.methodSites) {
      if (key !== owner && byName.size > 0 && lastSegment(key) === leaf) {
        candidates.push(key);
      }
    }
    if (candidates.length === 0) {
      return undefined;
    }
    if (candidates.length === 1) {
      return candidates[0];
    }
    candidates.sort(compareText);
    if (fromFile) {
      const dir = dirname(fromFile);
      for (const key of candidates) {
        const mod = this.findOwnerModule(key, fromFile);
        if (mod && dirname(mod.file) === dir) {
          return key;
        }
      }
    }
    return candidates[0];
  }

  private ownerKeyCandidates(owner: string, fromFile?: string): string[] {
    const exact = this.pickOwnerKey(owner, fromFile);
    const fallback = this.pickOwnerKey(owner, fromFile, true);
    const out: string[] = [];
    if (exact !== undefined) {
      out.push(exact);
    }
    if (fallback !== undefined && fallback !== exact) {
      out.push(fallback);
    }
    return out;
  }

  private findOwnerModule(owner: string, fromFile?: string): ModuleDef | undefined {
    const exact = this.pickOwnerModule(this.byName.get(owner), fromFile);
    if (exact) {
      return exact;
    }
    const leaf = lastSegment(owner);
    return leaf === owner ? undefined : this.pickOwnerModule(this.byName.get(leaf), fromFile);
  }

  private pickOwnerModule(list: ModuleDef[] | undefined, fromFile?: string): ModuleDef | undefined {
    if (!list || list.length === 0) {
      return undefined;
    }
    const classLike = list.filter(
      (m) => m.kind === 'class' || m.kind === 'interface' || m.classMeta?.isInterfaceClass === true,
    );
    const pool = classLike.length > 0 ? classLike : list;
    if (fromFile) {
      const dir = dirname(fromFile);
      const same = pool.find((m) => dirname(m.file) === dir);
      if (same) {
        return same;
      }
    }
    const meta = pool.find((m) => m.classMeta !== undefined || m.superClass !== undefined);
    return meta ?? pool[0];
  }

  /** Ports of a module by name, for connection lookups. */
  portMap(mod: ModuleDef | undefined): Map<string, PortDecl> {
    const m = new Map<string, PortDecl>();
    if (!mod) {
      return m;
    }
    for (const p of mod.ports) {
      m.set(p.name, p);
    }
    return m;
  }

  /**
   * Top module candidates. A module is a top when nothing instantiates it.
   * `explicit` names from configuration always win.
   */
  tops(explicit: string[] = []): TopCandidate[] {
    const instantiated = new Map<string, number>();
    for (const [name, refs] of this.parentIndex) {
      instantiated.set(name, refs.length);
    }
    const out: TopCandidate[] = [];
    const seen = new Set<string>();
    for (const name of explicit) {
      const def = this.resolveModule(name);
      if (def) {
        out.push({ name, def, instantiatedBy: instantiated.get(name) ?? 0, reason: 'explicit' });
        seen.add(name);
      }
    }
    for (const [name, list] of this.byName) {
      if (seen.has(name)) {
        continue;
      }
      const def = list[0];
      if (def.kind !== 'module' && def.kind !== 'interface') {
        continue;
      }
      const count = instantiated.get(name) ?? 0;
      if (count === 0) {
        out.push({ name, def, instantiatedBy: 0, reason: 'never-instantiated' });
      }
    }
    return out;
  }

  /**
   * A scope in which a module's constant expressions can be folded. Module
   * parameters are seeded with their defaults (or an override when supplied).
   */
  scopeFor(mod: ModuleDef, overrides?: Map<string, number>): MapScope {
    const scope = new MapScope();
    // Typedef names fold through the same visibility a declaration has: the
    // module's own types, headers lent into it, `import`ed package members.
    scope.setTypeResolver((name) => this.underlyingType(mod, name));
    if (overrides) {
      for (const [k, v] of overrides) {
        scope.set(k, v);
      }
    }
    for (const p of mod.params) {
      if (overrides?.has(p.name)) {
        continue;
      }
      const v = p.value?.value;
      if (v !== undefined) {
        scope.set(p.name, v);
      }
    }
    // Seed widths so that `$bits(WIDTH)` style calls fold.
    for (const p of mod.params) {
      const w = typeWidth(p.dataType, scope);
      if (w !== undefined) {
        scope.setWidth(p.name, w);
      }
    }
    return scope;
  }

  /**
   * The type a `typedef` renames, so a signal written with it has a width:
   * `typedef logic [7:0] byte_t; byte_t data;` is 8 bits and not 1. An
   * unqualified name is looked up exactly where a declaration would be - the
   * module's own scope, a header lent into it, `import`ed package members -
   * while `pkg::type` goes straight to the package, the way the parser wrote
   * the name into the declaration. `undefined` means "not a typedef the IR can
   * size" (no such name, or a struct/union), and the width stays unknown.
   */
  underlyingType(mod: ModuleDef, name: string): DataType | undefined {
    const sep = name.lastIndexOf('::');
    if (sep >= 0) {
      const pkg = this.resolveModule(name.slice(0, sep), mod.file);
      const leaf = name.slice(sep + 2);
      const param = pkg?.params.find((p) => p.name === leaf && p.isType);
      if (param) {
        return param.typeValue;
      }
      const hit = pkg?.decls.find((d) => d.name === leaf && d.kind === 'typedef');
      return hit?.underlying;
    }
    const hit = this.findDecl(mod, name);
    if (hit?.kind === 'param') {
      return hit.decl.isType ? hit.decl.typeValue : undefined;
    }
    return hit && hit.kind === 'var' && hit.decl.kind === 'typedef' ? hit.decl.underlying : undefined;
  }
}

function methodKey(owner: string, name: string): string {
  return `${owner}\u0000${name}`;
}

function splitMethodKey(key: string): { owner: string; name: string } {
  const sep = key.indexOf('\u0000');
  return { owner: key.slice(0, sep), name: key.slice(sep + 1) };
}

function lastSegment(name: string): string {
  const sep = name.lastIndexOf('::');
  return sep < 0 ? name : name.slice(sep + 2);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function functionHasBody(decl: FunctionDecl): boolean {
  if (decl.hasBody !== undefined) {
    return decl.hasBody;
  }
  const modifiers = decl.modifiers;
  return !(modifiers?.extern || modifiers?.prototype || modifiers?.pureVirtual);
}

function sameRange(a: Range, b: Range): boolean {
  return (
    a.start.line === b.start.line &&
    a.start.character === b.start.character &&
    a.end.line === b.end.line &&
    a.end.character === b.end.character
  );
}

function compareMethodSites(a: MethodSite, b: MethodSite): number {
  if (a.hasBody !== b.hasBody) {
    return a.hasBody ? 1 : -1;
  }
  return (
    compareText(a.file, b.file) ||
    a.nameRange.start.line - b.nameRange.start.line ||
    a.nameRange.start.character - b.nameRange.start.character ||
    a.nameRange.end.line - b.nameRange.end.line ||
    a.nameRange.end.character - b.nameRange.end.character
  );
}

function makeMethodSite(
  file: string,
  module: ModuleDef,
  decl: FunctionDecl,
  nameRange: Range,
  hasBody: boolean,
): MethodSite {
  return { file, module, decl, nameRange, range: decl.range, hasBody, symbolId: symbolIdOf(module, decl) };
}

export function dirname(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i < 0 ? '' : p.slice(0, i);
}

export function basename(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i < 0 ? p : p.slice(i + 1);
}

export function isModuleLike(kind: ModuleKind): boolean {
  return kind === 'module' || kind === 'interface' || kind === 'primitive';
}

/**
 * The generate scopes a module declares, by label: `g[0]`, `g[1][2]` and `g`
 * are all the scope `g`, since the copies differ only in the index.
 */
export function generateScopes(mod: ModuleDef): Set<string> {
  const out = new Set<string>();
  const add = (path: string | undefined) => {
    if (path) {
      out.add(path.replace(/\[[^\]]*\]/g, ''));
    }
  };
  for (const d of mod.decls) {
    add(d.generate);
  }
  for (const a of mod.assigns) {
    add(a.generate);
  }
  for (const p of mod.params) {
    add(p.generate);
  }
  for (const i of mod.instances) {
    if (i.inGenerate) {
      add(i.genPrefix);
    }
  }
  return out;
}

/**
 * The name a reference has inside its own module, when it is written through a
 * generate block of that module (`scopes` from {@link generateScopes}): `g[0].t` is one way of writing the copy of `t`
 * that the block declares, and a netlist of the module has one `t` rather than
 * one per copy. A path whose head is a child instance is left alone - that net
 * belongs to the child, and the parent lists it under the path as written.
 *
 * Returns undefined when the path is not written through a generate scope, so
 * the caller keeps the text as it stands.
 */
export function generateScopedName(name: string, scopes: Set<string>): string | undefined {
  const dot = name.indexOf('.');
  if (dot < 0) {
    return undefined;
  }
  const head = name.slice(0, dot);
  if (!scopes.has(head.replace(/\[[^\]]*\]/g, ''))) {
    return undefined;
  }
  return name.slice(dot + 1).split('.')[0];
}
