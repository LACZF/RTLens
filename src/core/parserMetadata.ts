/**
 * Metadata construction for the structural parser.
 *
 * `parser.ts` already knows the token layout of a declaration; this module owns
 * the small, deterministic decisions that turn that layout into the navigation
 * metadata the IR exposes: which qualifiers a method carries, which name range
 * identifies it, and what a call site's receiver means. Keeping it here leaves
 * the parser to scan tokens and the metadata rules in one testable place.
 *
 * Every value is derived from the source tokens alone, so parsing the same file
 * twice produces the same ids and ranges.
 */

import { makeSymbolId } from './ast';
import type { CallSite, ClassMeta, MethodMeta, MethodModifiers, Range } from './ast';
import type { Token } from './lexer';

/** Qualifier words that may precede a `function` / `task` keyword. */
const METHOD_QUALIFIERS = new Set<string>([
  'virtual',
  'pure',
  'extern',
  'static',
  'local',
  'protected',
  'automatic',
  'override',
]);

/** Method qualifiers written directly before the `function` / `task` keyword. */
export function methodModifiersBefore(toks: readonly Token[], keywordIndex: number): MethodModifiers {
  const modifiers: MethodModifiers = {};
  for (let i = keywordIndex - 1; i >= 0; i--) {
    const token = toks[i];
    if (!token || token.kind !== 'keyword' || !METHOD_QUALIFIERS.has(token.text)) {
      break;
    }
    switch (token.text) {
      case 'virtual':
        modifiers.virtual = true;
        break;
      case 'pure':
        modifiers.pureVirtual = true;
        break;
      case 'extern':
        modifiers.extern = true;
        break;
      case 'static':
        modifiers.static = true;
        break;
      case 'local':
        modifiers.local = true;
        break;
      case 'protected':
        modifiers.protected = true;
        break;
      case 'automatic':
        modifiers.automatic = true;
        break;
      case 'override':
        modifiers.override = true;
        break;
      default:
        break;
    }
  }
  return modifiers;
}

/** Combine the qualifiers of a prototype with those of a separate body. */
export function mergeMethodModifiers(
  base: MethodModifiers | undefined,
  extra: MethodModifiers,
): MethodModifiers {
  return { ...(base ?? {}), ...extra };
}

export interface MethodMetaInput {
  readonly file: string;
  readonly kind: 'function' | 'task';
  readonly name: string;
  readonly ownerClass?: string;
  readonly modifiers: MethodModifiers;
  /** Name range of the declaration/prototype, when this parse saw it. */
  readonly declNameRange?: Range;
  /** Name range of the body, when the declaration and body are written apart. */
  readonly defNameRange?: Range;
  readonly hasBody: boolean;
}

/**
 * Build the navigation metadata of one subroutine declaration.
 *
 * The id is owner-qualified (`C::run`) so two same-named methods of different
 * classes do not collide, and is anchored on the declaration name range when
 * there is one so a separate body keeps the prototype's identity.
 */
export function buildMethodMeta(input: MethodMetaInput): MethodMeta {
  const methodKind = input.name === 'new' ? 'constructor' : input.kind;
  const identity = input.declNameRange ?? input.defNameRange;
  const identityName = input.ownerClass ? `${input.ownerClass}::${input.name}` : input.name;
  const meta: MethodMeta = {
    methodKind,
    hasBody: input.hasBody,
  };
  if (Object.keys(input.modifiers).length > 0) {
    meta.modifiers = input.modifiers;
  }
  if (input.ownerClass) {
    meta.ownerClass = input.ownerClass;
  }
  if (input.declNameRange) {
    meta.declRange = input.declNameRange;
  }
  if (input.defNameRange) {
    meta.defRange = input.defNameRange;
  }
  if (identity) {
    meta.symbolId = makeSymbolId(input.file, methodKind, identityName, identity);
  }
  return meta;
}

/**
 * Read a class header into its class metadata.
 *
 * `extends` names the superclass; `implements` lists the interface classes in
 * order. `isVirtual` and `isInterfaceClass` come from the opener's qualifiers,
 * which the parser reads before the class keyword.
 */
export function classMetaFromHeader(
  toks: readonly Token[],
  headerStart: number,
  headerEnd: number,
  isVirtual: boolean,
  isInterfaceClass: boolean,
): ClassMeta {
  const meta: ClassMeta = {};
  if (isVirtual) {
    meta.isVirtual = true;
  }
  if (isInterfaceClass) {
    meta.isInterfaceClass = true;
  }
  const extendsName = qualifiedNameAfter(toks, headerStart, headerEnd, 'extends');
  if (extendsName) {
    meta.extendsName = extendsName;
  }
  const implementsNames = qualifiedNamesAfter(toks, headerStart, headerEnd, 'implements');
  if (implementsNames.length > 0) {
    meta.implementsNames = implementsNames;
  }
  return meta;
}

function keywordAt(toks: readonly Token[], from: number, to: number, text: string): number {
  for (let i = from; i < to; i++) {
    if (toks[i].kind === 'keyword' && toks[i].text === text) {
      return i;
    }
  }
  return -1;
}

/** Read `name` or `pkg::name` starting at `from`; returns the end index too. */
function readQualifiedName(
  toks: readonly Token[],
  from: number,
  to: number,
): { name: string; next: number } | undefined {
  let i = from;
  while (i < to && (toks[i].text === '#' || toks[i].text === '(')) {
    i++;
  }
  if (i >= to || toks[i].kind !== 'ident') {
    return undefined;
  }
  let name = toks[i].text;
  let next = i + 1;
  while (next + 1 < to && toks[next].text === '::' && toks[next + 1].kind === 'ident') {
    name += `::${toks[next + 1].text}`;
    next += 2;
  }
  return { name, next };
}

function qualifiedNameAfter(
  toks: readonly Token[],
  from: number,
  to: number,
  keyword: string,
): string | undefined {
  const at = keywordAt(toks, from, to, keyword);
  return at < 0 ? undefined : readQualifiedName(toks, at + 1, to)?.name;
}

function qualifiedNamesAfter(
  toks: readonly Token[],
  from: number,
  to: number,
  keyword: string,
): string[] {
  const at = keywordAt(toks, from, to, keyword);
  if (at < 0) {
    return [];
  }
  const names: string[] = [];
  let i = at + 1;
  while (i < to) {
    const read = readQualifiedName(toks, i, to);
    if (read) {
      names.push(read.name);
      i = read.next;
    }
    let depth = 0;
    let advanced = false;
    while (i < to) {
      const token = toks[i];
      if (token.text === '(' || token.text === '[' || token.text === '{') {
        depth++;
      } else if (token.text === ')' || token.text === ']' || token.text === '}') {
        depth = Math.max(0, depth - 1);
      } else if (token.text === ',' && depth === 0) {
        i++;
        advanced = true;
        break;
      }
      i++;
    }
    if (!advanced) {
      break;
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Call sites
// ---------------------------------------------------------------------------

export interface CallShape {
  readonly name: string;
  readonly fullPath: string;
  readonly receiverPath?: string[];
  readonly callKind: NonNullable<CallSite['callKind']>;
  /** `::`-qualifier segments before the callee name. */
  readonly qualifier: string[];
}

/**
 * Classify a call from its tokens.
 *
 * A `::`-qualified callee is a package/scope call; otherwise the dotted chain
 * written before the leaf becomes the receiver path (`obj.inner.f` keeps both
 * segments, not only the last one). The call kind follows from that receiver:
 * `this` and `super` are their own kinds, any other receiver is a method call.
 */
export function classifyCall(
  toks: readonly Token[],
  nameIndex: number,
  lower: number,
  name: string,
  fullPath: string,
): CallShape {
  const qualifier = fullPath.includes('::') ? fullPath.split('::').slice(0, -1) : [];
  const receiverPath = qualifier.length > 0 ? [] : receiverBefore(toks, nameIndex, lower);
  let callKind: NonNullable<CallSite['callKind']>;
  if (qualifier.length > 0) {
    callKind = 'pkg';
  } else if (receiverPath.length === 1 && receiverPath[0] === 'super') {
    callKind = 'super';
  } else if (receiverPath.length === 1 && receiverPath[0] === 'this') {
    callKind = 'this';
  } else if (receiverPath.length > 0) {
    callKind = 'method';
  } else if (name === 'new') {
    callKind = 'ctor';
  } else {
    callKind = 'plain';
  }
  return {
    name,
    fullPath: receiverPath.length > 0 ? `${receiverPath.join('.')}.${name}` : fullPath,
    callKind,
    qualifier,
    ...(receiverPath.length > 0 ? { receiverPath } : {}),
  };
}

/** The dotted receiver segments written immediately before a leaf name. */
function receiverBefore(toks: readonly Token[], nameIndex: number, lower: number): string[] {
  const segments: string[] = [];
  let i = nameIndex;
  while (i - 2 >= lower && toks[i - 1].text === '.') {
    const previous = toks[i - 2];
    if (previous.kind === 'ident') {
      segments.push(previous.text);
    } else if (previous.kind === 'keyword' && (previous.text === 'this' || previous.text === 'super')) {
      segments.push(previous.text);
    } else {
      break;
    }
    i -= 2;
  }
  return segments.reverse();
}

/**
 * A bare task enable with no local declaration is a call to a task declared
 * elsewhere; the hint tells the index to look beyond the current scope.
 */
export function callResolveHint(shape: CallShape, bare: boolean): CallSite['resolveHint'] {
  return bare && shape.callKind === 'plain' ? 'external-bare-task' : undefined;
}
