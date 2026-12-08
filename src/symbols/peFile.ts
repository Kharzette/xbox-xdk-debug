// Minimal PE/XBE layout readers. Used to translate between the three
// address spaces in play for a 5849 title:
//   linked VA (linker .exe/.map, image base 0x00400000 typically)
//   XBE image (imagebld output; sections repacked, header base 0x10000)
//   runtime (whatever DmWalkLoadedModules/DmWalkModuleSections report)

import * as fs from 'fs';

export interface PeSection {
  name: string;
  /** RVA within the PE image. */
  rva: number;
  /** Linked VA = imageBase + rva. */
  va: number;
  size: number;
}

export interface PeInfo {
  imageBase: number;
  entryRva: number;
  sections: PeSection[];
}

export async function parsePeFile(filePath: string): Promise<PeInfo | undefined> {
  try {
    const data = await fs.promises.readFile(filePath);
    if (data.length < 0x40 || data.readUInt16LE(0) !== 0x5a4d) {
      return undefined;
    }
    const peOff = data.readUInt32LE(0x3c);
    if (data.readUInt32LE(peOff) !== 0x4550) {
      return undefined;
    }
    const sectionCount = data.readUInt16LE(peOff + 6);
    const optionalSize = data.readUInt16LE(peOff + 20);
    const optional = peOff + 24;
    const entryRva = data.readUInt32LE(optional + 16);
    const imageBase = data.readUInt32LE(optional + 28);
    const sections: PeSection[] = [];
    const sectionTable = optional + optionalSize;
    for (let i = 0; i < sectionCount; i++) {
      const s = sectionTable + i * 40;
      const name = data.subarray(s, s + 8).toString('latin1').replace(/\0.*$/, '');
      const size = data.readUInt32LE(s + 8);
      const rva = data.readUInt32LE(s + 12);
      sections.push({ name, rva, va: imageBase + rva, size });
    }
    return { imageBase, entryRva, sections };
  } catch {
    return undefined;
  }
}

export interface XbeSection {
  name: string;
  /** Absolute VA as stored in the XBE (image base included). */
  va: number;
  size: number;
}

export interface XbeInfo {
  baseAddress: number;
  sizeOfImage: number;
  sections: XbeSection[];
}

export async function parseXbeFile(filePath: string): Promise<XbeInfo | undefined> {
  try {
    const data = await fs.promises.readFile(filePath);
    if (data.length < 0x200 || data.subarray(0, 4).toString('latin1') !== 'XBEH') {
      return undefined;
    }
    const baseAddress = data.readUInt32LE(0x104);
    const sizeOfImage = data.readUInt32LE(0x10c);
    const sectionCount = data.readUInt32LE(0x11c);
    const sectionHeadersAddress = data.readUInt32LE(0x120);
    const sections: XbeSection[] = [];
    const tableOffset = sectionHeadersAddress - baseAddress;
    for (let i = 0; i < sectionCount; i++) {
      const s = tableOffset + i * 56;
      const va = data.readUInt32LE(s + 4);
      const size = data.readUInt32LE(s + 8);
      const nameAddress = data.readUInt32LE(s + 20);
      const nameOffset = nameAddress - baseAddress;
      let name = '';
      if (nameOffset >= 0 && nameOffset < data.length) {
        const end = data.indexOf(0, nameOffset);
        name = data.subarray(nameOffset, end >= 0 ? end : nameOffset + 16).toString('latin1');
      }
      sections.push({ name, va, size });
    }
    return { baseAddress, sizeOfImage, sections };
  } catch {
    return undefined;
  }
}

/**
 * Translates addresses between a linked space and the runtime space,
 * section by section. Sections are matched by containment in the source
 * space; names are carried only for logging.
 */
export interface SectionSpan {
  name: string;
  linkedBase: number;
  runtimeBase: number;
  size: number;
}

export class SectionTranslator {
  constructor(private readonly spans: SectionSpan[]) {}

  get hasSpans(): boolean {
    return this.spans.length > 0;
  }

  toRuntime(linked: number): number | undefined {
    const span = this.spans.find((s) => linked >= s.linkedBase && linked < s.linkedBase + Math.max(s.size, 1));
    return span ? span.runtimeBase + (linked - span.linkedBase) : undefined;
  }

  toLinked(runtime: number): number | undefined {
    const span = this.spans.find((s) => runtime >= s.runtimeBase && runtime < s.runtimeBase + Math.max(s.size, 1));
    return span ? span.linkedBase + (runtime - span.runtimeBase) : undefined;
  }
}
