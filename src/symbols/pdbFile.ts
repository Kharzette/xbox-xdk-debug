// Direct reader for MSF 7.0 PDBs (the VS2003-era format in every XDK
// title build). The era host tools get types from DIA; dbghelp on this
// toolchain cannot answer SymGetTypeInfo, so the adapter reads the
// pieces it needs itself:
//   - DBI module list -> per-module symbol streams
//   - procedure scopes -> S_BPREL32 locals/params (frame offset + typind)
//   - TPI stream -> primitive/pointer/struct types and field offsets
// That powers named locals, typed formatting (dt as float), and member
// access (pShip->mSector.x) without any external symbol engine.

import * as fs from 'fs';

// ---------------------------------------------------------------------------
// MSF 7.0 container
// ---------------------------------------------------------------------------

export class MsfFile {
  private constructor(private readonly streams: Buffer[]) {}

  static async open(pdbPath: string): Promise<MsfFile | undefined> {
    let buf: Buffer;
    try {
      buf = await fs.promises.readFile(pdbPath);
    } catch {
      return undefined;
    }
    if (buf.length < 64 || buf.subarray(0, 24).toString('latin1') !== 'Microsoft C/C++ MSF 7.00') {
      return undefined;
    }
    const blockSize = buf.readUInt32LE(32);
    const dirBytes = buf.readUInt32LE(44);
    const blockMapAddr = buf.readUInt32LE(52);
    const readBlock = (i: number) => buf.subarray(i * blockSize, (i + 1) * blockSize);
    const dirBlockCount = Math.ceil(dirBytes / blockSize);
    const mapBlock = readBlock(blockMapAddr);
    const dirParts: Buffer[] = [];
    for (let i = 0; i < dirBlockCount; i++) {
      dirParts.push(Buffer.from(readBlock(mapBlock.readUInt32LE(i * 4))));
    }
    const dir = Buffer.concat(dirParts).subarray(0, dirBytes);
    const numStreams = dir.readUInt32LE(0);
    const sizes: number[] = [];
    let off = 4;
    for (let i = 0; i < numStreams; i++) {
      sizes.push(dir.readInt32LE(off));
      off += 4;
    }
    const streams: Buffer[] = [];
    for (let i = 0; i < numStreams; i++) {
      const size = sizes[i];
      if (size <= 0) {
        streams.push(Buffer.alloc(0));
        continue;
      }
      const blocks = Math.ceil(size / blockSize);
      const parts: Buffer[] = [];
      for (let j = 0; j < blocks; j++) {
        parts.push(Buffer.from(readBlock(dir.readUInt32LE(off))));
        off += 4;
      }
      streams.push(Buffer.concat(parts).subarray(0, size));
    }
    return new MsfFile(streams);
  }

  stream(index: number): Buffer {
    return this.streams[index] ?? Buffer.alloc(0);
  }

  get streamCount(): number {
    return this.streams.length;
  }
}

// ---------------------------------------------------------------------------
// CodeView helpers
// ---------------------------------------------------------------------------

export interface NumericLeaf {
  value: number;
  size: number;
}

/** Parse a CodeView numeric leaf at `off`; returns value and byte size. */
export function parseNumericLeaf(buf: Buffer, off: number): NumericLeaf {
  const leaf = buf.readUInt16LE(off);
  if (leaf < 0x8000) {
    return { value: leaf, size: 2 };
  }
  switch (leaf) {
    case 0x8000: // LF_CHAR
      return { value: buf.readInt8(off + 2), size: 3 };
    case 0x8001: // LF_SHORT
      return { value: buf.readInt16LE(off + 2), size: 4 };
    case 0x8002: // LF_USHORT
      return { value: buf.readUInt16LE(off + 2), size: 4 };
    case 0x8003: // LF_LONG
      return { value: buf.readInt32LE(off + 2), size: 6 };
    case 0x8004: // LF_ULONG
      return { value: buf.readUInt32LE(off + 2), size: 6 };
    case 0x8005: // LF_QUADWORD
      return { value: Number(buf.readBigInt64LE(off + 2)), size: 10 };
    case 0x8006: // LF_UQUADWORD
      return { value: Number(buf.readBigUInt64LE(off + 2)), size: 10 };
    default:
      return { value: 0, size: 2 };
  }
}

function readZString(buf: Buffer, off: number): string {
  const end = buf.indexOf(0, off);
  return buf.subarray(off, end >= 0 ? end : off).toString('latin1');
}

// ---------------------------------------------------------------------------
// TPI types
// ---------------------------------------------------------------------------

export interface PdbTypeInfo {
  /** Display name (struct/pointer target/primitive name). */
  name: string;
  /** CV base kind mapped to the formatTypedValue codes (float=8, int=6, uint=7, bool=10, char=2, other=0). */
  baseType: number;
  length: number;
  /** For pointers: the pointee type index. */
  pointee?: number;
  /** True when this type is a struct/class/union with a field list. */
  isStructLike: boolean;
  fieldListIndex?: number;
}

export interface PdbMember {
  name: string;
  offset: number;
  typeIndex: number;
}

const LF_POINTER = 0x1002;
const LF_MODIFIER = 0x1001;
const LF_ARRAY = 0x1503;
const LF_CLASS = 0x1504;
const LF_STRUCTURE = 0x1505;
const LF_UNION = 0x1506;
const LF_FIELDLIST = 0x1203;
const LF_MEMBER = 0x150d;
const LF_PROCEDURE = 0x1008;
const LF_ARGLIST = 0x1201;

// Primitive typinds below the TPI index base (0x1000).
const PRIMITIVES = new Map<number, { name: string; baseType: number; length: number }>([
  [0x0003, { name: 'void', baseType: 0, length: 0 }],
  [0x0010, { name: 'char', baseType: 2, length: 1 }],
  [0x0070, { name: 'char', baseType: 2, length: 1 }],
  [0x0071, { name: 'wchar_t', baseType: 2, length: 2 }],
  [0x0011, { name: 'short', baseType: 6, length: 2 }],
  [0x0021, { name: 'unsigned short', baseType: 7, length: 2 }],
  [0x0012, { name: 'long', baseType: 6, length: 4 }],
  [0x0022, { name: 'unsigned long', baseType: 7, length: 4 }],
  [0x0074, { name: 'int', baseType: 6, length: 4 }],
  [0x0075, { name: 'unsigned int', baseType: 7, length: 4 }],
  [0x0013, { name: '__int64', baseType: 6, length: 8 }],
  [0x0023, { name: 'unsigned __int64', baseType: 7, length: 8 }],
  [0x0030, { name: 'bool', baseType: 10, length: 1 }],
  [0x0040, { name: 'float', baseType: 8, length: 4 }],
  [0x0041, { name: 'double', baseType: 8, length: 8 }],
]);

export class TpiTypes {
  private recordOffsets = new Map<number, number>();
  private infoCache = new Map<number, PdbTypeInfo | undefined>();
  private memberCache = new Map<number, PdbMember[]>();

  constructor(private readonly tpi: Buffer) {
    const headerSize = tpi.readUInt32LE(4);
    const indexBegin = tpi.readUInt32LE(8);
    const indexEnd = tpi.readUInt32LE(12);
    let off = headerSize;
    for (let index = indexBegin; index < indexEnd && off + 4 <= tpi.length; index++) {
      this.recordOffsets.set(index, off);
      const len = tpi.readUInt16LE(off);
      off += 2 + len;
    }
  }

  typeInfo(typeIndex: number): PdbTypeInfo | undefined {
    if (this.infoCache.has(typeIndex)) {
      return this.infoCache.get(typeIndex);
    }
    const info = this.parseType(typeIndex);
    this.infoCache.set(typeIndex, info);
    return info;
  }

  private parseType(typeIndex: number): PdbTypeInfo | undefined {
    const primitive = PRIMITIVES.get(typeIndex);
    if (primitive) {
      return { ...primitive, isStructLike: false };
    }
    const recOff = this.recordOffsets.get(typeIndex);
    if (recOff === undefined) {
      return undefined;
    }
    const leaf = this.tpi.readUInt16LE(recOff + 2);
    const body = recOff + 4;
    switch (leaf) {
      case LF_POINTER: {
        const pointee = this.tpi.readUInt32LE(body);
        const target = this.typeInfo(pointee);
        return {
          name: target ? `${target.name}*` : 'void*',
          baseType: 0,
          length: 4,
          pointee,
          isStructLike: false,
        };
      }
      case LF_MODIFIER: {
        const underlying = this.typeInfo(this.tpi.readUInt32LE(body));
        return underlying;
      }
      case LF_ARRAY: {
        const element = this.typeInfo(this.tpi.readUInt32LE(body));
        const sizeLeaf = parseNumericLeaf(this.tpi, body + 8);
        return {
          name: element ? `${element.name}[]` : 'array',
          baseType: 0,
          length: sizeLeaf.value,
          pointee: this.tpi.readUInt32LE(body),
          isStructLike: false,
        };
      }
      case LF_CLASS:
      case LF_STRUCTURE:
      case LF_UNION: {
        // count(2) property(2) field(4) derived(4) vshape(4) size name
        let fieldListIndex = this.tpi.readUInt32LE(body + 4);
        const sizeLeaf = parseNumericLeaf(this.tpi, body + 16);
        const nameOff = body + 16 + sizeLeaf.size;
        const name = readZString(this.tpi, nameOff);
        let length = sizeLeaf.value;
        if (!fieldListIndex) {
          // Forward declaration: the complete definition is another
          // record with the same name and a real field list.
          const complete = this.completeStructByName(name);
          if (complete !== undefined && complete !== typeIndex) {
            const completeInfo = this.typeInfo(complete);
            if (completeInfo) {
              fieldListIndex = completeInfo.fieldListIndex ?? 0;
              length = completeInfo.length;
            }
          }
        }
        return {
          name,
          baseType: 0,
          length,
          isStructLike: true,
          fieldListIndex: fieldListIndex || undefined,
        };
      }
      case LF_PROCEDURE: {
        return { name: 'function', baseType: 0, length: 0, isStructLike: false };
      }
      default:
        return undefined;
    }
  }

  private structByName?: Map<string, number>;

  /** Find the complete (field-list-bearing) struct record by name. */
  private completeStructByName(name: string): number | undefined {
    if (!this.structByName) {
      this.structByName = new Map();
      for (const [index, recOff] of this.recordOffsets) {
        const leaf = this.tpi.readUInt16LE(recOff + 2);
        if (leaf !== LF_CLASS && leaf !== LF_STRUCTURE && leaf !== LF_UNION) {
          continue;
        }
        const body = recOff + 4;
        const fieldListIndex = this.tpi.readUInt32LE(body + 4);
        if (!fieldListIndex) {
          continue;
        }
        const sizeLeaf = parseNumericLeaf(this.tpi, body + 16);
        const recordName = readZString(this.tpi, body + 16 + sizeLeaf.size);
        if (recordName && !this.structByName.has(recordName)) {
          this.structByName.set(recordName, index);
        }
      }
    }
    return this.structByName.get(name);
  }

  /** Members of a struct/class/union type (unwraps pointers/modifiers). */
  members(typeIndex: number): PdbMember[] {
    const cached = this.memberCache.get(typeIndex);
    if (cached) {
      return cached;
    }
    const result = this.parseMembers(typeIndex);
    this.memberCache.set(typeIndex, result);
    return result;
  }

  private parseMembers(typeIndex: number): PdbMember[] {
    const info = this.typeInfo(typeIndex);
    if (!info) {
      return [];
    }
    if (info.pointee !== undefined && !info.isStructLike) {
      return this.parseMembers(info.pointee);
    }
    if (!info.isStructLike || info.fieldListIndex === undefined) {
      return [];
    }
    const recOff = this.recordOffsets.get(info.fieldListIndex);
    if (recOff === undefined) {
      return [];
    }
    if (this.tpi.readUInt16LE(recOff + 2) !== LF_FIELDLIST) {
      return [];
    }
    const members: PdbMember[] = [];
    let off = recOff + 4;
    const end = recOff + 2 + this.tpi.readUInt16LE(recOff);
    while (off + 2 <= end) {
      const leaf = this.tpi.readUInt16LE(off);
      if (leaf === LF_MEMBER) {
        // leaf(2) attr(2) typeIndex(4) offset(numeric) name
        const memberType = this.tpi.readUInt32LE(off + 4);
        const offsetLeaf = parseNumericLeaf(this.tpi, off + 8);
        const name = readZString(this.tpi, off + 8 + offsetLeaf.size);
        members.push({ name, offset: offsetLeaf.value, typeIndex: memberType });
        const recordLen = 2 + 2 + 4 + offsetLeaf.size + Buffer.byteLength(name, 'latin1') + 1;
        off += recordLen;
        // Subrecords are padded to a 4-byte boundary from their start.
        const pad = (4 - (recordLen % 4)) % 4;
        off += pad;
      } else {
        // Unknown subrecord: cannot size it reliably; stop rather than guess.
        break;
      }
    }
    return members;
  }
}

// ---------------------------------------------------------------------------
// DBI modules and procedure locals
// ---------------------------------------------------------------------------

export interface PdbLocal {
  name: string;
  /** Signed EBP-relative frame offset (params positive, locals negative). */
  frameOffset: number;
  /** Real CodeView type index (primitives < 0x1000, rest into TPI). */
  typeIndex: number;
}

export interface PdbFunction {
  name: string;
  segment: number;
  offset: number;
  length: number;
  moduleName: string;
  locals: PdbLocal[];
}

const S_END = 0x0006;
const S_BLOCK32 = 0x1103;
const S_BPREL32 = 0x110b;
const S_LPROC32 = 0x110f;
const S_GPROC32 = 0x1110;

interface ModuleInfo {
  name: string;
  symbolStream: number;
  symbolBytes: number;
}

export class PdbFile {
  readonly types: TpiTypes;
  private functionCache?: PdbFunction[];

  private constructor(
    private readonly msf: MsfFile,
    private readonly modules: ModuleInfo[],
  ) {
    this.types = new TpiTypes(msf.stream(2));
  }

  static async open(pdbPath: string): Promise<PdbFile | undefined> {
    const msf = await MsfFile.open(pdbPath);
    if (!msf || msf.streamCount < 4) {
      return undefined;
    }
    const dbi = msf.stream(3);
    if (dbi.length < 64 || dbi.readInt32LE(0) !== -1) {
      return undefined;
    }
    // ModInfo substream follows the 64-byte DBI header; its size sits at
    // offset 28 in the header for this format generation.
    const modInfoSize = dbi.readUInt32LE(28);
    const modules: ModuleInfo[] = [];
    let off = 64;
    const end = Math.min(dbi.length, 64 + modInfoSize);
    while (off + 64 <= end) {
      const symbolStream = dbi.readUInt16LE(off + 34);
      const symbolBytes = dbi.readUInt32LE(off + 36);
      const name = readZString(dbi, off + 64);
      const objNameOff = off + 64 + Buffer.byteLength(name, 'latin1') + 1;
      const objName = readZString(dbi, objNameOff);
      const total = 64 + Buffer.byteLength(name, 'latin1') + 1 + Buffer.byteLength(objName, 'latin1') + 1;
      modules.push({ name: objName || name, symbolStream, symbolBytes });
      off += (total + 3) & ~3;
    }
    return new PdbFile(msf, modules);
  }

  /** All procedures with their frame locals, parsed once and cached. */
  functions(): PdbFunction[] {
    if (this.functionCache) {
      return this.functionCache;
    }
    const out: PdbFunction[] = [];
    for (const mod of this.modules) {
      const stream = this.msf.stream(mod.symbolStream);
      if (stream.length < 4) {
        continue;
      }
      const end = Math.min(stream.length, mod.symbolBytes > 4 ? mod.symbolBytes : stream.length);
      let p = 4;
      const scopeStack: Array<{ fn: PdbFunction; isProc: boolean }> = [];
      while (p + 4 <= end) {
        const len = stream.readUInt16LE(p);
        const kind = stream.readUInt16LE(p + 2);
        if (len < 2) {
          break;
        }
        const body = p + 4;
        if (kind === S_GPROC32 || kind === S_LPROC32) {
          const fn: PdbFunction = {
            name: readZString(stream, body + 35),
            segment: stream.readUInt16LE(body + 32),
            offset: stream.readUInt32LE(body + 28),
            length: stream.readUInt32LE(body + 12),
            moduleName: mod.name,
            locals: [],
          };
          out.push(fn);
          scopeStack.push({ fn, isProc: true });
        } else if (kind === S_BLOCK32) {
          const top = scopeStack[scopeStack.length - 1];
          if (top) {
            scopeStack.push({ fn: top.fn, isProc: false });
          }
        } else if (kind === S_BPREL32) {
          // Attach to the nearest enclosing procedure (locals declared
          // in inner blocks still display in the function's scope).
          const owner = [...scopeStack].reverse().find((s) => s.isProc);
          if (owner) {
            owner.fn.locals.push({
              name: readZString(stream, body + 8),
              frameOffset: stream.readInt32LE(body),
              typeIndex: stream.readUInt32LE(body + 4),
            });
          }
        } else if (kind === S_END) {
          scopeStack.pop();
        }
        p += len + 2;
      }
    }
    this.functionCache = out;
    return out;
  }

  // ---- C11 line data (the format this PDB generation uses) -------------
  // After each module's symbols: per segment a header, per source file
  // an index (function data offsets + start/end ranges + file name),
  // then per function a block: u16 segment, u16 count, count x u32 code
  // offsets (ascending), count x u16 line numbers.

  private lineBlocks?: Array<{ file: string; segment: number; entries: Array<{ offset: number; line: number }> }>;

  private parseLineBlocks(): Array<{ file: string; segment: number; entries: Array<{ offset: number; line: number }> }> {
    if (this.lineBlocks) {
      return this.lineBlocks;
    }
    const blocks: Array<{ file: string; segment: number; entries: Array<{ offset: number; line: number }> }> = [];
    // The segment/file index layout before the blocks varies (title
    // modules vs library member modules), but the blocks themselves are
    // self-describing: u16 segment, u16 count, count ascending u32 code
    // offsets, count u16 lines. Anchor on reality: a block must start
    // exactly on a known procedure offset from this module.
    const procsByModule = new Map<string, Set<string>>();
    for (const fn of this.functions()) {
      let set = procsByModule.get(fn.moduleName);
      if (!set) {
        set = new Set();
        procsByModule.set(fn.moduleName, set);
        }
      set.add(`${fn.segment}:${fn.offset}`);
    }
    for (const mod of this.modules) {
      const stream = this.msf.stream(mod.symbolStream);
      const procStarts = procsByModule.get(mod.name);
      if (!procStarts || stream.length < 8) {
        continue;
      }
      const fileNames = this.sourceFileNames(stream, mod.symbolBytes);
      let o = mod.symbolBytes > 4 ? mod.symbolBytes : stream.length;
      while (o + 4 <= stream.length) {
        const segment = stream.readUInt16LE(o);
        const count = stream.readUInt16LE(o + 2);
        if (segment < 1 || segment > 16 || count < 1 || count > 2000 || o + 4 + count * 6 > stream.length) {
          o += 2;
          continue;
        }
        const firstOffset = stream.readUInt32LE(o + 4);
        if (!procStarts.has(`${segment}:${firstOffset}`)) {
          o += 2;
          continue;
        }
        const entries: Array<{ offset: number; line: number }> = [];
        let valid = true;
        let prev = -1;
        for (let i = 0; i < count; i++) {
          const codeOffset = stream.readUInt32LE(o + 4 + i * 4);
          if (codeOffset < prev || codeOffset > 0x100000) {
            valid = false;
            break;
          }
          prev = codeOffset;
          entries.push({ offset: codeOffset, line: 0 });
        }
        if (!valid) {
          o += 2;
          continue;
        }
        let linesOk = true;
        for (let i = 0; i < count; i++) {
          const line = stream.readUInt16LE(o + 4 + count * 4 + i * 2);
          if (line < 1 || line > 100000) {
            linesOk = false;
            break;
          }
          entries[i].line = line;
        }
        if (!linesOk) {
          o += 2;
          continue;
        }
        blocks.push({ file: this.fileNameBefore(stream, mod.symbolBytes, o, fileNames), segment, entries });
        const blockLen = 4 + count * 6;
        o += blockLen + ((4 - (blockLen % 4)) % 4);
      }
    }
    this.lineBlocks = blocks;
    return blocks;
  }

  /** All source-file strings in a module's line region, with positions. */
  private sourceFileNames(stream: Buffer, from: number): Array<{ pos: number; name: string }> {
    const region = stream.subarray(from).toString('latin1');
    const out: Array<{ pos: number; name: string }> = [];
    const re = /[A-Za-z]:\\[^\x00\r\n]{3,240}?\.(?:c|cpp|cc|cxx)\x00/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(region)) !== null) {
      out.push({ pos: from + m.index, name: m[0].replace(/\x00$/, '') });
    }
    return out;
  }

  /** The source file whose name string most recently precedes `off`. */
  private fileNameBefore(
    stream: Buffer,
    from: number,
    off: number,
    fileNames: Array<{ pos: number; name: string }>,
  ): string {
    void stream;
    void from;
    let best = '';
    for (const candidate of fileNames) {
      if (candidate.pos < off) {
        best = candidate.name;
      } else {
        break;
      }
    }
    return best;
  }

  /** Line (and file) for a segment:offset, from the C11 line blocks. */
  lineAt(segment: number, offset: number): { file: string; line: number } | undefined {
    let bestLine: { file: string; line: number } | undefined;
    let bestBlock: { entries: Array<{ offset: number; line: number }> } | undefined;
    for (const block of this.parseLineBlocks()) {
      if (block.segment !== segment) {
        continue;
      }
      const first = block.entries[0];
      const last = block.entries[block.entries.length - 1];
      if (offset < first.offset || offset > last.offset) {
        continue;
      }
      // Tightest containing block wins (modules share the segment).
      if (bestBlock && first.offset <= bestBlock.entries[0].offset) {
        continue;
      }
      let best: { offset: number; line: number } | undefined;
      for (const entry of block.entries) {
        if (entry.offset <= offset) {
          best = entry;
        } else {
          break;
        }
      }
      if (best) {
        bestLine = { file: block.file, line: best.line };
        bestBlock = block;
      }
    }
    return bestLine;
  }

  /** Ordered (offset, line) entries belonging to one function. */
  linesForFunction(fn: PdbFunction): Array<{ offset: number; line: number }> {
    for (const block of this.parseLineBlocks()) {
      if (block.segment !== fn.segment) {
        continue;
      }
      const first = block.entries[0];
      if (first.offset >= fn.offset && first.offset < fn.offset + Math.max(fn.length, 1)) {
        return block.entries;
      }
    }
    return [];
  }

  /** Locals/params of a function by (undecorated) name; module stem breaks ties. */
  localsForFunction(name: string, moduleStemHint?: string): PdbLocal[] | undefined {
    const wanted = name.toLowerCase();
    const candidates = this.functions().filter((f) => f.name.toLowerCase() === wanted);
    if (candidates.length === 0) {
      return undefined;
    }
    if (moduleStemHint) {
      const hint = moduleStemHint.toLowerCase();
      const byModule = candidates.find((f) => f.moduleName.toLowerCase().includes(hint));
      if (byModule) {
        return byModule.locals;
      }
    }
    return candidates[0].locals;
  }

  /**
   * Function containing a linked VA. `sectionVas[i]` is the linked VA of
   * PE section i+1 (PDB segments are 1-based section indices, and the
   * procedure offset is relative to its section start).
   */
  functionContainingLinked(linkedVA: number, sectionVas: number[]): PdbFunction | undefined {
    for (const fn of this.functions()) {
      const sectionVa = sectionVas[fn.segment - 1];
      if (sectionVa === undefined) {
        continue;
      }
      const start = sectionVa + fn.offset;
      if (linkedVA >= start && linkedVA < start + Math.max(fn.length, 1)) {
        return fn;
      }
    }
    return undefined;
  }

  /** The function whose segment:offset range contains the target. */
  functionAt(segment: number, offset: number): PdbFunction | undefined {
    return this.functions().find(
      (f) => f.segment === segment && offset >= f.offset && offset < f.offset + Math.max(f.length, 1),
    );
  }
}

