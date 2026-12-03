/**
 * Source-level resource statistics.
 *
 * The report counts what the RTL declares and writes, not what a synthesiser
 * would infer after optimisation: a `reg`/`logic`/integer variable is storage,
 * and so is a net that a procedural block writes (the fixture register file
 * declares its array as `wire`). Generated loops are already unrolled by the
 * parser, so counting the declaration's unpacked dimensions keeps each element
 * once instead of once per generated assignment.
 *
 * The report is deliberately pure: it takes the already-built hierarchy and
 * returns rows plus CSV text, with no `vscode` import.
 */

import type { DataType, HierarchyNode, ModuleDef, PortDecl, ValueRange, VarDecl } from './ast';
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
 * Width of a range as seen in this parameter scope.
 *
 * `rangeWidth` prefers a value folded at parse time, which is the declaration's
 * default and therefore wrong at an instance with `#(...)` overrides. Evaluate
 * the source expression again against the effective scope first, and fall back
 * to the parse-time value when it names something this scope cannot resolve.
 */
function rangeBits(r: ValueRange, scope: FoldScope): number | undefined {
  const msb = evalExpression(r.msb.raw, scope).value ?? r.msb.value;
  const lsb = evalExpression(r.lsb.raw, scope).value ?? r.lsb.value;
  if (msb === undefined || lsb === undefined) {
    return undefined;
  }
  return Math.abs(msb - lsb) + 1;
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

function isStorageDecl(v: VarDecl, writtenInAlways: ReadonlySet<string>): boolean {
  if (v.local || v.implicit) {
    return false;
  }
  if (v.kind === 'typedef' || v.kind === 'genvar' || v.kind === 'event' || v.kind === 'specparam') {
    return false;
  }
  if (v.kind === 'reg' || v.kind === 'integer') {
    return !isNonStorageType(v.dataType);
  }
  // A net is normally wiring, but a procedural block that writes it is storage
  // in the source as written. Do not infer this from the net type alone.
  return writtenInAlways.has(v.name) && !isNonStorageType(v.dataType);
}

function isRegisterPort(p: PortDecl, writtenInAlways: ReadonlySet<string>): boolean {
  if (p.direction !== 'output' || p.isInterface) {
    return false;
  }
  if (p.dataType.t === 'logic') {
    return true;
  }
  if (p.dataType.t === 'scalar' && p.dataType.kind === 'integer') {
    return true;
  }
  // `output my_enum_t q` is a variable when the body writes it procedurally.
  return writtenInAlways.has(p.declName) || writtenInAlways.has(p.name);
}

/** Storage declared by one module definition, in the parameter scope given. */
export function moduleResourceCounts(index: HdlIndex, def: ModuleDef, scope?: FoldScope): ResourceCounts {
  const foldScope = scope ?? index.scopeFor(def);
  const writtenInAlways = new Set<string>();
  for (const a of def.assigns) {
    if (!a.inAlways || a.local) {
      continue;
    }
    for (const lhs of a.lhs) {
      if (!lhs.pathSuffix) {
        writtenInAlways.add(lhs.name);
      }
    }
  }

  let total = { ...ZERO };
  const counted = new Set<string>();
  for (const v of def.decls) {
    if (!isStorageDecl(v, writtenInAlways)) {
      continue;
    }
    const c = shape(v.dataType, v.packedDims, v.dims, foldScope);
    total = add(total, c);
    counted.add(v.name);
  }
  for (const p of def.ports) {
    if (!isRegisterPort(p, writtenInAlways)) {
      continue;
    }
    if (counted.has(p.name) || counted.has(p.declName)) {
      continue;
    }
    const c = shape(p.dataType, p.packed, p.unpacked, foldScope);
    total = add(total, c);
    counted.add(p.name);
    counted.add(p.declName);
  }
  return total;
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
  const children = (node.children ?? []).map((child) => buildRow(index, child, rootFile));

  let submodules = { ...ZERO };
  let instances = 0;
  const missingModules: string[] = [];
  for (const child of children) {
    submodules = add(submodules, child.total);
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
