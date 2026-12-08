// Parser for Microsoft linker .map files -- the symbol source that always
// works for a 5849 title, with no PDB reader required. (The original VS
// debugger got names/lines from the .pdb via xboxdbg.dll (DmGetSymbol-
// FromAddress); the bridge in
// native/xbdm-bridge does that when present. This parser is the fallback
// and is also what the unit tests exercise.)

export interface MapSymbol {
  name: string;
  /** Address as linked (Rva+Base column), before rebasing to the kit. */
  address: number;
  objectFile?: string;
}

export interface MapLineInfo {
  address: number;
  file: string;
  line: number;
}

export interface ParsedMap {
  preferredBase: number;
  symbols: MapSymbol[];
  lines: MapLineInfo[];
}

const PUBLIC_RE = /^\s*([0-9a-fA-F]+):([0-9a-fA-F]+)\s+(\S+)\s+([0-9a-fA-F]{8,})\b\s*(.*)$/;
const LINE_HEADER_RE = /^Line numbers for .*?\(([^)]+)\)/i;
const LINE_ENTRY_RE = /(\d+)\s+([0-9a-fA-F]+):([0-9a-fA-F]+)/g;
const PREFERRED_RE = /Preferred load address is\s+([0-9a-fA-F]+)/i;

export function parseMapFile(text: string): ParsedMap {
  const symbols: MapSymbol[] = [];
  const rawLines: Array<{ segment: number; offset: number; file: string; line: number }> = [];
  // Per-segment delta between segment:offset and Rva+Base, learned from
  // the publics table (line rows print only segment:offset, and .text
  // does not start at image offset 0 -- typically RVA 0x1000).
  const segmentDelta = new Map<number, number>();
  let preferredBase = 0x00400000;
  let currentFile: string | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const pref = PREFERRED_RE.exec(rawLine);
    if (pref) {
      preferredBase = parseInt(pref[1], 16);
      continue;
    }
    const header = LINE_HEADER_RE.exec(rawLine);
    if (header) {
      // The parenthesised part is an object file; the source file is named
      // earlier on the same line in most 2003-era maps. Keep both pieces:
      // source resolution later matches on file basename either way.
      const beforeParen = rawLine.slice(0, rawLine.indexOf('(')).replace(/^Line numbers for\s+/i, '').trim();
      currentFile = beforeParen || header[1];
      continue;
    }
    const pub = PUBLIC_RE.exec(rawLine);
    if (pub && !rawLine.toLowerCase().includes('line numbers')) {
      const segment = parseInt(pub[1], 16);
      const offset = parseInt(pub[2], 16);
      const rvaBase = parseInt(pub[4], 16);
      symbols.push({
        name: pub[3],
        address: rvaBase,
        objectFile: pub[5]?.trim() || undefined,
      });
      const delta = rvaBase - offset;
      const existing = segmentDelta.get(segment);
      if (existing === undefined || delta < existing) {
        segmentDelta.set(segment, delta);
      }
      continue;
    }
    if (currentFile) {
      LINE_ENTRY_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = LINE_ENTRY_RE.exec(rawLine)) !== null) {
        rawLines.push({
          segment: parseInt(m[2], 16),
          offset: parseInt(m[3], 16),
          file: currentFile,
          line: parseInt(m[1], 10),
        });
      }
    }
  }

  const lines: MapLineInfo[] = rawLines.map((l) => ({
    address: (segmentDelta.get(l.segment) ?? preferredBase) + l.offset,
    file: l.file,
    line: l.line,
  }));

  symbols.sort((a, b) => a.address - b.address);
  lines.sort((a, b) => a.address - b.address);
  return { preferredBase, symbols, lines };
}

/** Strip the leading underscore / decoration the 2003 linker emits. */
export function undecorateSimple(name: string): string {
  return name.replace(/^_/, '');
}
