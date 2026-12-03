/**
 * Source-level resource statistics.
 *
 * The report counts what the RTL declares and writes, not what a synthesiser
 * would infer after optimisation: a sequential write is storage only when its
 * value can outlive the process (nonblocking, output port, read elsewhere, or
 * self-update); a blocking temporary read later in the same process is
 * combinational. A net written that way is storage too (the fixture register
 * file declares its array as `wire`). Generated loops are already unrolled by
 * the parser, so counting the declaration's unpacked dimensions keeps each
 * element once instead of once per generated assignment.
 *
 * The report is deliberately pure: it takes the already-built hierarchy and
 * returns rows plus CSV text, with no `vscode` import.
 */

import type {
  AssignSite,
  DataType,
  HierarchyNode,
  ModuleDef,
  PortDecl,
  Range,
  RefSite,
  ValueRange,
  VarDecl,
  VarKind,
} from './ast';
import type { FoldScope } from './fold';
import { evalExpression, typeWidth } from './fold';
import { buildHierarchy, paramScopeForPath } from './hierarchy';
import type { HdlIndex } from './index';

export interface ResourceCounts {
  /** Number of storage elements; a memory array contributes one per element. */
  registers: number;
  /** Total declared bits across those elements. */
  bits: number;
}

export type ResourceStatus = 'ok' | 'miss' | 'cycle' | 'truncated';

export interface ResourceRow {
  /** Dotted instance path, rooted at the requested module. */
  path: string;
  moduleName: string;
  /** Definition file when resolved, otherwise the instantiating file. */
  file?: string;
  depth: number;
  status: ResourceStatus;
  /** Counts for this module instance only, excluding its submodules. */
  self: ResourceCounts;
  /** Counts for all descendant instances, excluding this module. */
  submodules: ResourceCounts;
  /** Self plus every descendant. */
  total: ResourceCounts;
  /** Longest combinational-assignment chain inside this module. */
  selfCombDepth: number;
  /** Deepest combinational-assignment chain among descendant instances. */
  submoduleCombDepth: number;
  /** Deepest combinational-assignment chain in this row's subtree. */
  totalCombDepth: number;
  /** Number of descendant hierarchy nodes. */
  instances: number;
  /** Missing module names anywhere in this row's subtree, deduplicated. */
  missingModules: string[];
  children: ResourceRow[];
}

export interface ResourceReport {
  root: ResourceRow;
  /** Depth-first rows, parents before children. */
  rows: ResourceRow[];
  totals: ResourceCounts;
  missingModules: string[];
  truncated: boolean;
  hasCycles: boolean;
}

export type RegisterOrigin = 'decl' | 'port';

export interface RegisterDetailBase {
  /** Dotted instance path of the module; declaration rows append the signal name in CSV. */
  path: string;
  moduleName: string;
  /** Module definition file. */
  file?: string;
  depth: number;
  status: ResourceStatus;
  /** Self register count in the CSV: module self count, or 1 for a declaration row. */
  registers: number;
  /** Self register bits in the CSV: module self bits, or declaration total bits. */
  bits: number;
  /** Summary columns for the containing module instance, copied from the non-detail CSV row. */
  submoduleRegisters: number;
  submoduleRegisterBits: number;
  totalRegisters: number;
  totalRegisterBits: number;
  selfCombDepth: number;
  submoduleCombDepth: number;
  totalCombDepth: number;
  instances: number;
  missingModules: string[];
}

export interface RegisterModuleDetail extends RegisterDetailBase {
  rowKind: 'module';
}

export interface RegisterDeclarationDetail extends RegisterDetailBase {
  rowKind: 'register';
  /** Declared signal name, without unpacked array indices. */
  declaration: string;
  origin: RegisterOrigin;
  kind: VarKind | 'port';
  /** One-based source line of the declaration name. */
  line: number;
  /** One-based source column of the declaration name. */
  column: number;
}

export type RegisterDetail = RegisterModuleDetail | RegisterDeclarationDetail;

export interface RegisterDetailReport {
  /** Depth-first rows: each module summary followed by its storage declarations. */
  rows: RegisterDetail[];
  totals: ResourceCounts;
  missingModules: string[];
  truncated: boolean;
  hasCycles: boolean;
}

export interface ResourceCsvOptions {
  /** Rewrite the file column, e.g. to a workspace-relative path. */
  displayFile?: (file: string) => string;
}

const ZERO: ResourceCounts = { registers: 0, bits: 0 };

function add(a: ResourceCounts, b: ResourceCounts): ResourceCounts {
  return { registers: a.registers + b.registers, bits: a.bits + b.bits };
}

function mergeMissing(target: string[], extra: readonly string[]): void {
  for (const name of extra) {
    if (!target.includes(name)) {
      target.push(name);
    }
  }
}

/**
 * Bounds of a range as seen in this parameter scope.
 *
 * The parser prefers a value folded at parse time, which is the declaration's
 * default and therefore wrong at an instance with `#(...)` overrides. Evaluate
 * the source expression again against the effective scope first, and fall back
 * to the parse-time value when it names something this scope cannot resolve.
 */
function rangeBounds(r: ValueRange, scope: FoldScope): { msb: number; lsb: number } | undefined {
  const msb = evalExpression(r.msb.raw, scope).value ?? r.msb.value;
  const lsb = evalExpression(r.lsb.raw, scope).value ?? r.lsb.value;
  if (msb === undefined || lsb === undefined) {
    return undefined;
  }
  return { msb, lsb };
}

function rangeBits(r: ValueRange, scope: FoldScope): number | undefined {
  const bounds = rangeBounds(r, scope);
  return bounds ? Math.abs(bounds.msb - bounds.lsb) + 1 : undefined;
}

function typeBits(dt: DataType, scope: FoldScope, seen = new Set<string>()): number | undefined {
  switch (dt.t) {
    case 'logic':
    case 'nets':
      return dt.range ? rangeBits(dt.range, scope) : 1;
    case 'scalar':
      return typeWidth(dt, scope);
    case 'array': {
      const inner = typeBits(dt.elem, scope, seen);
      if (inner === undefined) {
        return undefined;
      }
      let total = inner;
      for (const dim of dt.dims ?? []) {
        total *= rangeBits(dim, scope) ?? 1;
      }
      return total;
    }
    case 'user': {
      if (dt.range) {
        return rangeBits(dt.range, scope);
      }
      if (seen.has(dt.name)) {
        return 1;
      }
      seen.add(dt.name);
      const target = scope.typeOf?.(dt.name);
      return target ? typeBits(target, scope, seen) ?? 1 : 1;
    }
    default:
      return undefined;
  }
}

/** A width of zero is not a useful storage width; keep at least one bit. */
function shape(
  dt: DataType,
  packed: readonly ValueRange[] | undefined,
  unpacked: readonly ValueRange[] | undefined,
  scope: FoldScope,
): ResourceCounts {
  let bits = typeBits(dt, scope) ?? 1;
  for (const dim of packed ?? []) {
    bits *= rangeBits(dim, scope) ?? 1;
  }
  let registers = 1;
  for (const dim of unpacked ?? []) {
    registers *= rangeBits(dim, scope) ?? 1;
  }
  return { registers, bits: bits * registers };
}

function isNonStorageType(dt: DataType): boolean {
  if (dt.t !== 'scalar') {
    return false;
  }
  return dt.kind === 'real' || dt.kind === 'time' || dt.kind === 'string' || dt.kind === 'event' || dt.kind === 'chandle';
}

function isSequentialAssign(a: AssignSite): boolean {
  return a.inAlways && (a.proceduralKind === 'ff' || a.proceduralKind === 'latch');
}

function localRefName(ref: RefSite): string | undefined {
  return ref.system || ref.pathSuffix ? undefined : ref.name;
}

function posBefore(a: { line: number; character: number }, b: { line: number; character: number }): boolean {
  return a.line < b.line || (a.line === b.line && a.character < b.character);
}

function posKey(p: { line: number; character: number }): string {
  return `${p.line}:${p.character}`;
}

/**
 * A blocking write is state when its value can outlive the assignment: the
 * signal is read in another process, by continuous logic, or before/inside the
 * same assignment (a self-update). A write only read later in the same process
 * is an ordinary temporary.
 */
function isObservedWrite(name: string, a: AssignSite, reads: readonly RefSite[]): boolean {
  return reads.some((ref) => {
    if (ref.name !== name) {
      return false;
    }
    if (ref.procId !== a.procId) {
      return true;
    }
    return posBefore(ref.range.start, a.range.start) || posBefore(ref.range.start, a.range.end);
  });
}

function storageNames(def: ModuleDef): Set<string> {
  const outputPorts = new Set<string>();
  for (const p of def.ports) {
    if (p.direction === 'output') {
      outputPorts.add(p.name);
      outputPorts.add(p.declName);
    }
  }
  const declStarts = new Set<string>();
  for (const v of def.decls) {
    declStarts.add(posKey(v.nameRange.start));
  }
  for (const p of def.ports) {
    declStarts.add(posKey(p.nameRange.start));
  }
  const reads = def.refs.filter(
    (ref) => !ref.isWrite && !ref.isDecl && !declStarts.has(posKey(ref.range.start)),
  );
  const storage = new Set<string>();
  for (const a of def.assigns) {
    if (!isSequentialAssign(a) || a.local) {
      continue;
    }
    for (const lhs of a.lhs) {
      if (lhs.pathSuffix) {
        continue;
      }
      if (a.nonblocking === true || outputPorts.has(lhs.name) || isObservedWrite(lhs.name, a, reads)) {
        storage.add(lhs.name);
      }
    }
  }
  return storage;
}

function isStorageDecl(v: VarDecl, storage: ReadonlySet<string>): boolean {
  if (v.local || v.implicit) {
    return false;
  }
  if (v.kind === 'typedef' || v.kind === 'genvar' || v.kind === 'event' || v.kind === 'specparam') {
    return false;
  }
  return storage.has(v.name) && !isNonStorageType(v.dataType);
}

function isRegisterPort(p: PortDecl, storage: ReadonlySet<string>): boolean {
  if (p.direction !== 'output' || p.isInterface || isNonStorageType(p.dataType)) {
    return false;
  }
  return storage.has(p.declName) || storage.has(p.name);
}

interface StorageEntry {
  declaration: string;
  dataType: DataType;
  packed?: readonly ValueRange[];
  unpacked?: readonly ValueRange[];
  origin: RegisterOrigin;
  kind: VarKind | 'port';
  range: Range;
}

function storageEntries(def: ModuleDef, storage: ReadonlySet<string>): StorageEntry[] {
  const entries: StorageEntry[] = [];
  const counted = new Set<string>();
  for (const v of def.decls) {
    if (!isStorageDecl(v, storage)) {
      continue;
    }
    entries.push({
      declaration: v.name,
      dataType: v.dataType,
      packed: v.packedDims,
      unpacked: v.dims,
      origin: 'decl',
      kind: v.kind,
      range: v.nameRange,
    });
    counted.add(v.name);
  }
  for (const p of def.ports) {
    if (!isRegisterPort(p, storage)) {
      continue;
    }
    if (counted.has(p.name) || counted.has(p.declName)) {
      continue;
    }
    entries.push({
      declaration: p.name,
      dataType: p.dataType,
      packed: p.packed,
      unpacked: p.unpacked,
      origin: 'port',
      kind: 'port',
      range: p.nameRange,
    });
    counted.add(p.name);
    counted.add(p.declName);
  }
  return entries;
}

/** Storage declared by one module definition, in the parameter scope given. */
export function moduleResourceCounts(index: HdlIndex, def: ModuleDef, scope?: FoldScope): ResourceCounts {
  const foldScope = scope ?? index.scopeFor(def);
  const storage = storageNames(def);

  let total = { ...ZERO };
  for (const entry of storageEntries(def, storage)) {
    total = add(total, shape(entry.dataType, entry.packed, entry.unpacked, foldScope));
  }
  return total;
}

interface StorageDetail {
  declaration: string;
  origin: RegisterOrigin;
  kind: VarKind | 'port';
  bits: number;
  line: number;
  column: number;
}

function moduleRegisterDetails(index: HdlIndex, def: ModuleDef, scope?: FoldScope): StorageDetail[] {
  const foldScope = scope ?? index.scopeFor(def);
  const storage = storageNames(def);
  const details: StorageDetail[] = [];
  for (const entry of storageEntries(def, storage)) {
    const counts = shape(entry.dataType, entry.packed, entry.unpacked, foldScope);
    details.push({
      declaration: entry.declaration,
      origin: entry.origin,
      kind: entry.kind,
      bits: counts.bits,
      line: entry.range.start.line + 1,
      column: entry.range.start.character + 1,
    });
  }
  return details;
}

/**
 * Longest chain of combinational assignments in one module definition.
 *
 * Storage writes are boundaries; a blocking procedural write that is only a
 * temporary still extends the combinational chain. The result counts
 * assignment stages, not gate delays.
 */
export function moduleCombDepth(def: ModuleDef): number {
  const storage = storageNames(def);
  const drivers = new Map<string, AssignSite[]>();
  for (const a of def.assigns) {
    if (a.local) {
      continue;
    }
    if (a.inAlways && a.proceduralKind !== 'comb') {
      if (!isSequentialAssign(a) || a.nonblocking !== false) {
        continue;
      }
      const writesStorage = a.lhs.some((lhs) => {
        const name = localRefName(lhs);
        return name !== undefined && storage.has(name);
      });
      if (writesStorage) {
        continue;
      }
    }
    for (const lhs of a.lhs) {
      const name = localRefName(lhs);
      if (!name) {
        continue;
      }
      const list = drivers.get(name);
      if (list) {
        list.push(a);
      } else {
        drivers.set(name, [a]);
      }
    }
  }

  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (name: string): number => {
    const cached = memo.get(name);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(name)) {
      return 0;
    }
    visiting.add(name);
    let depth = 0;
    for (const a of drivers.get(name) ?? []) {
      let input = 0;
      for (const ref of a.rhs) {
        const rhs = localRefName(ref);
        if (rhs && rhs !== name) {
          input = Math.max(input, depthOf(rhs));
        }
      }
      depth = Math.max(depth, input + 1);
    }
    visiting.delete(name);
    memo.set(name, depth);
    return depth;
  };

  let max = 0;
  for (const name of drivers.keys()) {
    max = Math.max(max, depthOf(name));
  }
  return max;
}

function statusOf(node: HierarchyNode): ResourceStatus {
  if (node.unresolved) {
    return 'miss';
  }
  if (node.cycle) {
    return 'cycle';
  }
  if (node.truncated) {
    return 'truncated';
  }
  return 'ok';
}

function buildRow(index: HdlIndex, node: HierarchyNode, rootFile?: string): ResourceRow {
  const def = index.resolveModule(node.moduleName, node.file);
  const self = def ? moduleResourceCounts(index, def, paramScopeForPath(index, node.path, rootFile)) : { ...ZERO };
  const selfCombDepth = def ? moduleCombDepth(def) : 0;
  const children = (node.children ?? []).map((child) => buildRow(index, child, rootFile));

  let submodules = { ...ZERO };
  let submoduleCombDepth = 0;
  let instances = 0;
  const missingModules: string[] = [];
  for (const child of children) {
    submodules = add(submodules, child.total);
    submoduleCombDepth = Math.max(submoduleCombDepth, child.totalCombDepth);
    instances += 1 + child.instances;
    mergeMissing(missingModules, child.missingModules);
  }
  if (node.unresolved) {
    mergeMissing(missingModules, [node.moduleName]);
  }

  return {
    path: node.path,
    moduleName: node.moduleName,
    file: def?.file ?? node.defFile ?? node.file,
    depth: node.depth,
    status: statusOf(node),
    self,
    submodules,
    total: add(self, submodules),
    selfCombDepth,
    submoduleCombDepth,
    totalCombDepth: Math.max(selfCombDepth, submoduleCombDepth),
    instances,
    missingModules,
    children,
  };
}

function flatten(root: ResourceRow, out: ResourceRow[] = []): ResourceRow[] {
  out.push(root);
  for (const child of root.children) {
    flatten(child, out);
  }
  return out;
}

/** Build a report from an already-expanded hierarchy. */
export function collectResourceReport(index: HdlIndex, root: HierarchyNode): ResourceReport {
  const row = buildRow(index, root, root.file);
  const rows = flatten(row);
  return {
    root: row,
    rows,
    totals: row.total,
    missingModules: row.missingModules,
    truncated: rows.some((r) => r.status === 'truncated'),
    hasCycles: rows.some((r) => r.status === 'cycle'),
  };
}

/** Build a per-module and per-declaration register report from an already-expanded hierarchy. */
export function collectRegisterDetailReport(index: HdlIndex, root: HierarchyNode): RegisterDetailReport {
  const rootRow = buildRow(index, root, root.file);
  const summaryRows = flatten(rootRow);
  const rows: RegisterDetail[] = [];

  for (const summary of summaryRows) {
    rows.push({
      rowKind: 'module',
      path: summary.path,
      moduleName: summary.moduleName,
      file: summary.file,
      depth: summary.depth,
      status: summary.status,
      registers: summary.self.registers,
      bits: summary.self.bits,
      submoduleRegisters: summary.submodules.registers,
      submoduleRegisterBits: summary.submodules.bits,
      totalRegisters: summary.total.registers,
      totalRegisterBits: summary.total.bits,
      selfCombDepth: summary.selfCombDepth,
      submoduleCombDepth: summary.submoduleCombDepth,
      totalCombDepth: summary.totalCombDepth,
      instances: summary.instances,
      missingModules: [...summary.missingModules],
    });

    const def = index.resolveModule(summary.moduleName, summary.file);
    if (!def) {
      continue;
    }
    const scope = paramScopeForPath(index, summary.path, root.file);
    for (const detail of moduleRegisterDetails(index, def, scope)) {
      rows.push({
        ...detail,
        rowKind: 'register',
        path: summary.path,
        moduleName: summary.moduleName,
        file: summary.file,
        depth: summary.depth,
        status: summary.status,
        registers: 1,
        submoduleRegisters: summary.submodules.registers,
        submoduleRegisterBits: summary.submodules.bits,
        totalRegisters: summary.total.registers,
        totalRegisterBits: summary.total.bits,
        selfCombDepth: summary.selfCombDepth,
        submoduleCombDepth: summary.submoduleCombDepth,
        totalCombDepth: summary.totalCombDepth,
        instances: summary.instances,
        missingModules: [...summary.missingModules],
      });
    }
  }

  return {
    rows,
    totals: rootRow.total,
    missingModules: rootRow.missingModules,
    truncated: summaryRows.some((row) => row.status === 'truncated'),
    hasCycles: summaryRows.some((row) => row.status === 'cycle'),
  };
}

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

const CSV_HEADER = [
  'path',
  'module',
  'file',
  'depth',
  'status',
  'self_registers',
  'self_register_bits',
  'submodule_registers',
  'submodule_register_bits',
  'total_registers',
  'total_register_bits',
  'self_comb_depth',
  'submodule_comb_depth',
  'total_comb_depth',
  'instances',
  'missing_modules',
];

/** Stable CSV text, one row per hierarchy node in depth-first order. */
export function renderResourceCsv(report: ResourceReport, opts: ResourceCsvOptions = {}): string {
  const lines = [CSV_HEADER.join(',')];
  for (const row of report.rows) {
    const file = row.file ? (opts.displayFile?.(row.file) ?? row.file) : '';
    lines.push(
      [
        row.path,
        row.moduleName,
        file,
        String(row.depth),
        row.status,
        String(row.self.registers),
        String(row.self.bits),
        String(row.submodules.registers),
        String(row.submodules.bits),
        String(row.total.registers),
        String(row.total.bits),
        String(row.selfCombDepth),
        String(row.submoduleCombDepth),
        String(row.totalCombDepth),
        String(row.instances),
        row.missingModules.join('; '),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Stable register-detail CSV text, one row per module summary and storage declaration.
 *
 * Each module summary row is the non-detail CSV row for that instance. Its
 * declaration rows follow immediately, with the signal name appended to the path.
 * The two self columns come from the row: module self counts on summary rows, one
 * and the declaration's total bits on declaration rows. All other columns are
 * copied from the containing module's summary.
 */
export function renderRegisterDetailCsv(
  report: RegisterDetailReport,
  opts: ResourceCsvOptions = {},
): string {
  const lines = [CSV_HEADER.join(',')];
  for (const row of report.rows) {
    const path = row.rowKind === 'module' ? row.path : `${row.path}.${row.declaration}`;
    const file = row.file ? (opts.displayFile?.(row.file) ?? row.file) : '';
    lines.push(
      [
        path,
        row.moduleName,
        file,
        String(row.depth),
        row.status,
        String(row.registers),
        String(row.bits),
        String(row.submoduleRegisters),
        String(row.submoduleRegisterBits),
        String(row.totalRegisters),
        String(row.totalRegisterBits),
        String(row.selfCombDepth),
        String(row.submoduleCombDepth),
        String(row.totalCombDepth),
        String(row.instances),
        row.missingModules.join('; '),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** Convenience wrapper for callers that have not expanded the hierarchy yet. */
export function collectResourceReportFor(
  index: HdlIndex,
  moduleName: string,
  fromFile?: string,
  opts: { maxDepth?: number; maxInstances?: number } = {},
): ResourceReport | undefined {
  const built = buildHierarchy(index, moduleName, opts, fromFile);
  return built ? collectResourceReport(index, built.root) : undefined;
}

/** Convenience wrapper for callers that have not expanded the hierarchy yet. */
export function collectRegisterDetailReportFor(
  index: HdlIndex,
  moduleName: string,
  fromFile?: string,
  opts: { maxDepth?: number; maxInstances?: number } = {},
): RegisterDetailReport | undefined {
  const built = buildHierarchy(index, moduleName, opts, fromFile);
  return built ? collectRegisterDetailReport(index, built.root) : undefined;
}
