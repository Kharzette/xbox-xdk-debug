// Small watch-expression evaluator for the Variables/Watch views.
// Supports the expressions developers actually type at an Xbox title:
//   g_frameCount            *(int*)0x00010000        $eax
//   pPlayer->health         arr[3]                   &g_table
//   (char*)0x80001000       x + 4 * 2                *pNext
// Dereferences read target memory; unknown identifiers evaluate to a
// clear error instead of a made-up value.

import { ReadMemoryFn, readU32 } from './stackWalk';

export interface LocalValue {
  value: number;
  /** Address where the local itself lives (frame-relative storage). */
  address?: number;
  /** Type index of the local, when known. */
  typeIndex?: number;
  /** Which symbol engine the type index belongs to ('pdb' | 'dbghelp'). */
  typeSource?: string;
}

export interface TypeService {
  typeInfo(typeIndex: number, source?: string): Promise<{ name: string; baseType: number; length: number; typeId: number } | undefined>;
  typeChildren(typeIndex: number, source?: string): Promise<Array<{ name: string; offset: number; typeIndex: number; length: number }>>;
}

export interface EvalContext {
  registers: Map<string, number>;
  /** Resolve a name (global/local) to an address, if known. */
  resolveSymbol: (name: string) => number | undefined;
  /** Value of a frame local by name, if the symbol layer provides it. */
  resolveLocal?: (name: string) => LocalValue | undefined;
  /** PDB type queries for member access (pShip->mSector.x). */
  typeService?: TypeService;
  readMemory: ReadMemoryFn;
}

export interface EvalResult {
  value: number;
  /** How to render: pointer values get a deref hint in the session. */
  isPointer: boolean;
  text: string;
  /** Declared type of the result when it came through type info. */
  typeLabel?: string;
}

const REGISTERS = new Set(['eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'ebp', 'esp', 'eip', 'eflags']);

type Token =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; name: string }
  | { kind: 'op'; op: string };

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '0' && (input[i + 1] === 'x' || input[i + 1] === 'X'))) {
      let j = i;
      if (input[j] === '0' && (input[j + 1] === 'x' || input[j + 1] === 'X')) {
        j += 2;
        while (j < input.length && /[0-9a-fA-F]/.test(input[j])) j++;
        tokens.push({ kind: 'num', value: parseInt(input.slice(i, j), 16) });
      } else {
        while (j < input.length && /[0-9]/.test(input[j])) j++;
        tokens.push({ kind: 'num', value: parseInt(input.slice(i, j), 10) });
      }
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < input.length && /[A-Za-z0-9_$]/.test(input[j])) j++;
      tokens.push({ kind: 'ident', name: input.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '-' && input[i + 1] === '>') {
      tokens.push({ kind: 'op', op: '->' });
      i += 2;
      continue;
    }
    if ('+-*/%()[]&*.'.includes(ch)) {
      tokens.push({ kind: 'op', op: ch });
      i++;
      continue;
    }
    throw new Error(`Unexpected character '${ch}' in expression`);
  }
  return tokens;
}

export async function evaluateExpression(expr: string, ctx: EvalContext): Promise<EvalResult> {
  const tokens = tokenize(expr);
  let pos = 0;

  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const expectOp = (op: string) => {
    const t = next();
    if (!t || t.kind !== 'op' || t.op !== op) {
      throw new Error(`Expected '${op}' in expression`);
    }
  };

  async function deref(address: number): Promise<number> {
    const v = await readU32(ctx.readMemory, address);
    if (v === undefined) {
      throw new Error(`Cannot read memory at 0x${address.toString(16)}`);
    }
    return v;
  }

  async function parsePrimary(): Promise<number> {
    const t = next();
    if (!t) {
      throw new Error('Unexpected end of expression');
    }
    if (t.kind === 'num') {
      return t.value;
    }
    if (t.kind === 'op' && t.op === '(') {
      // Cast: (type*)expr or (type)expr -- the type has no value, skip it.
      const after = tokens.slice(pos);
      const closeIdx = after.findIndex((x) => x.kind === 'op' && x.op === ')');
      const inside = after.slice(0, closeIdx);
      const looksLikeCast = inside.every((x) => x.kind === 'ident' || (x.kind === 'op' && (x.op === '*' || x.op === ' ')));
      if (looksLikeCast && inside.length > 0) {
        pos += closeIdx + 1;
        return parseUnary();
      }
      const v = await parseAddSub();
      expectOp(')');
      return v;
    }
    if (t.kind === 'ident') {
      const lower = t.name.toLowerCase();
      // Member access a.b / a->b: treat base as pointer, offset unknown
      // without type info; resolve base symbol and fail clearly.
      const following = peek();
      if (following && following.kind === 'op' && (following.op === '.' || following.op === '->')) {
        return parseMemberAccess(t.name);
      }
      if (following && following.kind === 'op' && following.op === '[') {
        next();
        const index = await parseAddSub();
        expectOp(']');
        const base = await valueOfIdent(t.name);
        return deref(base + index * 4);
      }
      return valueOfIdent(t.name);
    }
    throw new Error('Cannot parse expression');
  }

  async function valueOfIdent(name: string): Promise<number> {
    const lower = name.toLowerCase();
    const regName = lower.startsWith('$') ? lower.slice(1) : lower;
    if (REGISTERS.has(regName) && ctx.registers.has(regName)) {
      return ctx.registers.get(regName)!;
    }
    if (name.startsWith('$')) {
      const stripped = name.slice(1).toLowerCase();
      if (ctx.registers.has(stripped)) {
        return ctx.registers.get(stripped)!;
      }
    }
    const local = ctx.resolveLocal?.(name);
    if (local !== undefined) {
      return local.value;
    }
    const addr = ctx.resolveSymbol(name);
    if (addr !== undefined) {
      // A bare global name reads the 4 bytes at the symbol.
      return deref(addr);
    }
    throw new Error(`Unknown identifier '${name}'. Add its .map/.pdb to symbolPaths, or use an address/register.`);
  }

  let memberTypeText: string | undefined;
  let memberTypeLabel: string | undefined;

  /**
   * pShip->mSector.x / ddp.x style access, resolved through PDB type
   * children (offsets, field types). Needs resolveLocal type indices
   * and a typeService; otherwise the old clear error is thrown.
   */
  async function parseMemberAccess(baseName: string): Promise<number> {
    const info = ctx.resolveLocal?.(baseName);
    if (!info || info.typeIndex === undefined || !ctx.typeService) {
      throw new Error(
        `Member access '${baseName}...' needs PDB type info for '${baseName}'. ` +
          'Use the xbdm bridge with the title PDB loaded, or watch the raw address instead.',
      );
    }
    const source = info.typeSource;
    const firstOp = (next() as { op: string }).op;
    let baseAddress: number;
    let baseType: number | undefined;
    if (firstOp === '->') {
      const pointee = await ctx.typeService.typeInfo(info.typeIndex, source);
      baseType = pointee?.typeId;
      baseAddress = info.value;
    } else {
      if (info.address === undefined) {
        throw new Error(`No storage address for '${baseName}'.`);
      }
      baseAddress = info.address;
      baseType = info.typeIndex;
    }
    let address = baseAddress;
    let finalLength = 4;
    let finalBaseType = 0;
    let finalTypeName = '';
    for (;;) {
      const memberTok = next();
      if (!memberTok || memberTok.kind !== 'ident' || baseType === undefined) {
        throw new Error('Malformed member access.');
      }
      const children = await ctx.typeService.typeChildren(baseType, source);
      const child =
        children.find((c) => c.name === memberTok.name) ??
        children.find((c) => c.name.toLowerCase() === memberTok.name.toLowerCase());
      if (!child) {
        throw new Error(`Type has no member '${memberTok.name}' (has: ${children.map((c) => c.name).join(', ') || 'none'}).`);
      }
      address = (baseAddress + child.offset) >>> 0;
      baseType = child.typeIndex;
      finalLength = child.length || 4;
      const following = peek();
      if (following && following.kind === 'op' && (following.op === '.' || following.op === '->')) {
        const op = (next() as { op: string }).op;
        if (op === '->') {
          baseAddress = await deref(address);
          const pointee = await ctx.typeService.typeInfo(baseType, source);
          baseType = pointee?.typeId;
        } else {
          baseAddress = address;
        }
        continue;
      }
      break;
    }
    if (baseType !== undefined) {
      const info2 = await ctx.typeService.typeInfo(baseType, source);
      finalBaseType = info2?.baseType ?? 0;
      finalTypeName = info2?.name ?? '';
      if (info2 && info2.length) {
        finalLength = info2.length;
      }
    }
    const raw = await ctx.readMemory(address, Math.min(Math.max(finalLength, 1), 8));
    const buf = Buffer.alloc(8);
    raw.copy(buf);
    const value = buf.readUInt32LE(0);
    const typed = formatTypedValue(buf, finalBaseType, finalTypeName, finalLength);
    memberTypeText = typed.text;
    memberTypeLabel = typed.typeLabel;
    return value;
  }

  async function parseUnary(): Promise<number> {
    const t = peek();
    if (t && t.kind === 'op' && t.op === '*') {
      next();
      const addr = await parseUnary();
      return deref(addr);
    }
    if (t && t.kind === 'op' && t.op === '&') {
      next();
      const idTok = next();
      if (!idTok || idTok.kind !== 'ident') {
        throw new Error("'&' must be followed by a symbol name");
      }
      const addr = ctx.resolveSymbol(idTok.name);
      if (addr === undefined) {
        throw new Error(`Unknown symbol '${idTok.name}'`);
      }
      return addr;
    }
    if (t && t.kind === 'op' && t.op === '-') {
      next();
      return -(await parseUnary());
    }
    return parsePrimary();
  }

  async function parseMulDiv(): Promise<number> {
    let value = await parseUnary();
    for (;;) {
      const t = peek();
      if (t && t.kind === 'op' && (t.op === '*' || t.op === '/' || t.op === '%')) {
        next();
        const rhs = await parseUnary();
        value = t.op === '*' ? value * rhs : t.op === '/' ? Math.trunc(value / rhs) : value % rhs;
      } else {
        return value;
      }
    }
  }

  async function parseAddSub(): Promise<number> {
    let value = await parseMulDiv();
    for (;;) {
      const t = peek();
      if (t && t.kind === 'op' && (t.op === '+' || t.op === '-')) {
        next();
        const rhs = await parseMulDiv();
        value = t.op === '+' ? value + rhs : value - rhs;
      } else {
        return value;
      }
    }
  }

  const value = await parseAddSub();
  if (pos !== tokens.length) {
    throw new Error('Trailing characters in expression');
  }
  const isPointer = value >= 0x10000 && value < 0x80000000;
  return { value, isPointer, text: memberTypeText ?? formatValue(value), typeLabel: memberTypeLabel };
}

export function formatValue(value: number): string {
  const unsigned = value >>> 0;
  const hexText = '0x' + unsigned.toString(16).padStart(8, '0');
  if (unsigned >= 32 && unsigned < 127) {
    return `${hexText} (${value}, '${String.fromCharCode(unsigned)}')`;
  }
  return `${hexText} (${value})`;
}


/** CV base types (dbghelp SymGetTypeInfo TI_GET_BASETYPE). */
export const CV_BASE = { CHAR: 2, INT: 6, UINT: 7, FLOAT: 8, BOOL: 10 } as const;

/** Format raw bytes as the variable's declared type where known. */
export function formatTypedValue(
  bytes: Buffer,
  baseType: number,
  typeName: string,
  size: number,
): { text: string; typeLabel: string } {
  const padded = Buffer.alloc(Math.max(8, bytes.length));
  bytes.copy(padded);
  if (baseType === CV_BASE.FLOAT) {
    if (size === 8) {
      const v = padded.readDoubleLE(0);
      return { text: `${v}`, typeLabel: typeName || 'double' };
    }
    const v = padded.readFloatLE(0);
    return { text: `${v}`, typeLabel: typeName || 'float' };
  }
  if (baseType === CV_BASE.BOOL) {
    return { text: padded[0] !== 0 ? 'true' : 'false', typeLabel: typeName || 'bool' };
  }
  if (baseType === CV_BASE.CHAR && size === 1) {
    const c = padded[0];
    const printable = c >= 32 && c < 127 ? ` '${String.fromCharCode(c)}'` : '';
    return { text: `${c}${printable}`, typeLabel: typeName || 'char' };
  }
  if (baseType === CV_BASE.INT) {
    const v = size === 1 ? padded.readInt8(0) : size === 2 ? padded.readInt16LE(0) : padded.readInt32LE(0);
    return { text: `${v} (${formatValue(v)})`, typeLabel: typeName || 'int' };
  }
  if (baseType === CV_BASE.UINT) {
    const v = size === 1 ? padded[0] : size === 2 ? padded.readUInt16LE(0) : padded.readUInt32LE(0);
    return { text: `${v} (${formatValue(v)})`, typeLabel: typeName || 'unsigned int' };
  }
  if (size > 4 || (typeName && !typeName.includes('*'))) {
    return { text: `{${typeName || 'struct'} @ ${size} bytes}`, typeLabel: typeName || 'struct' };
  }
  const v = padded.readUInt32LE(0);
  return { text: formatValue(v), typeLabel: typeName || '' };
}
