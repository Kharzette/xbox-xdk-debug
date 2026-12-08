// Symbol lookup chain: providers are tried in order, so a future bridge
// PDB provider (xboxdbg.dll Dm* symbol calls) can be prepended ahead of the built-in
// .map provider without touching the session. Addresses seen here are
// runtime addresses on the kit; providers rebase linked addresses by
// (moduleBase - preferred).

import * as fs from 'fs';
import * as path from 'path';
import { ParsedMap, parseMapFile, undecorateSimple } from './mapFile';
import { SectionSpan, SectionTranslator } from './peFile';

export interface FunctionInfo {
  name: string;
  address: number;
  sourceFile?: string;
  sourceLine?: number;
}

export interface SourceLineInfo {
  file: string;
  line: number;
}

export interface ISymbolProvider {
  readonly name: string;
  setModuleBase(moduleName: string, baseAddress: number): void;
  functionAt(address: number): FunctionInfo | undefined;
  lineAt(address: number): SourceLineInfo | undefined;
  addressOfFunction(name: string): number | undefined;
  addressOfLine(file: string, line: number): number | undefined;
  addressOfSymbol(name: string): number | undefined;
}

function basename(p: string): string {
  return p.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? p.toLowerCase();
}

export class MapSymbolProvider implements ISymbolProvider {
  readonly name = 'map';
  private rebaseDelta = 0;
  private translator?: SectionTranslator;

  /** Runtime section bases (DmWalkModuleSections) matched to PE sections. */
  setSectionLayout(spans: SectionSpan[]): void {
    if (spans.length > 0) {
      this.translator = new SectionTranslator(spans);
    }
  }

  constructor(private readonly map: ParsedMap) {}

  static async fromFile(mapPath: string): Promise<MapSymbolProvider | undefined> {
    try {
      const text = await fs.promises.readFile(mapPath, 'utf8');
      return new MapSymbolProvider(parseMapFile(text));
    } catch {
      return undefined;
    }
  }

  get functionCount(): number {
    return this.map.symbols.length;
  }

  get lineCount(): number {
    return this.map.lines.length;
  }

  setModuleBase(_moduleName: string, baseAddress: number): void {
    this.rebaseDelta = baseAddress - this.map.preferredBase;
  }

  /** Convert a runtime address back into linked (map) space. */
  linkedFromRuntime(runtime: number): number {
    return this.toLinked(runtime);
  }

  /** Convert a linked (map) address into runtime space. */
  runtimeFromLinked(linked: number): number {
    return this.toRuntime(linked);
  }

  private toRuntime(linked: number): number {
    return this.translator?.toRuntime(linked) ?? linked + this.rebaseDelta;
  }

  private toLinked(runtime: number): number {
    return this.translator?.toLinked(runtime) ?? runtime - this.rebaseDelta;
  }

  functionAt(address: number): FunctionInfo | undefined {
    const linked = this.toLinked(address);
    let best: ParsedMap['symbols'][number] | undefined;
    for (const sym of this.map.symbols) {
      if (sym.address <= linked) {
        best = sym;
      } else {
        break;
      }
    }
    if (!best) {
      return undefined;
    }
    const line = this.lineAt(address);
    return {
      name: undecorateSimple(best.name),
      address: this.toRuntime(best.address),
      sourceFile: line?.file,
      sourceLine: line?.line,
    };
  }

  lineAt(address: number): SourceLineInfo | undefined {
    const linked = this.toLinked(address);
    let best: ParsedMap['lines'][number] | undefined;
    for (const entry of this.map.lines) {
      if (entry.address <= linked) {
        best = entry;
      } else {
        break;
      }
    }
    return best ? { file: best.file, line: best.line } : undefined;
  }

  addressOfFunction(name: string): number | undefined {
    const wanted = name.toLowerCase();
    const hit = this.map.symbols.find(
      (s) => s.name.toLowerCase() === wanted || undecorateSimple(s.name).toLowerCase() === wanted,
    );
    return hit ? this.toRuntime(hit.address) : undefined;
  }

  addressOfLine(file: string, line: number): number | undefined {
    const wantedFile = basename(file);
    const candidates = this.map.lines.filter((l) => basename(l.file) === wantedFile);
    if (candidates.length === 0) {
      return undefined;
    }
    // Exact line, else the next line at or after the requested one (the
    // linker only records lines that generated code).
    const exact = candidates.find((l) => l.line === line);
    if (exact) {
      return this.toRuntime(exact.address);
    }
    const following = candidates.filter((l) => l.line > line).sort((a, b) => a.line - b.line)[0];
    return following ? this.toRuntime(following.address) : undefined;
  }

  addressOfSymbol(name: string): number | undefined {
    return this.addressOfFunction(name);
  }
}

/** Tries each provider in order; first hit wins. */
export class ChainedSymbolProvider implements ISymbolProvider {
  readonly name = 'chain';
  constructor(private readonly providers: ISymbolProvider[]) {}

  setModuleBase(moduleName: string, baseAddress: number): void {
    for (const p of this.providers) {
      p.setModuleBase(moduleName, baseAddress);
    }
  }

  functionAt(address: number): FunctionInfo | undefined {
    for (const p of this.providers) {
      const hit = p.functionAt(address);
      if (hit) {
        return hit;
      }
    }
    return undefined;
  }

  lineAt(address: number): SourceLineInfo | undefined {
    for (const p of this.providers) {
      const hit = p.lineAt(address);
      if (hit) {
        return hit;
      }
    }
    return undefined;
  }

  addressOfFunction(name: string): number | undefined {
    for (const p of this.providers) {
      const hit = p.addressOfFunction(name);
      if (hit !== undefined) {
        return hit;
      }
    }
    return undefined;
  }

  addressOfLine(file: string, line: number): number | undefined {
    for (const p of this.providers) {
      const hit = p.addressOfLine(file, line);
      if (hit !== undefined) {
        return hit;
      }
    }
    return undefined;
  }

  addressOfSymbol(name: string): number | undefined {
    for (const p of this.providers) {
      const hit = p.addressOfSymbol(name);
      if (hit !== undefined) {
        return hit;
      }
    }
    return undefined;
  }
}

/** Find a .map file for a title next to the .xbe or in symbolPaths. */
export async function findMapFile(xbePath: string, symbolPaths: string[], explicitMap: string): Promise<string | undefined> {
  const candidates: string[] = [];
  if (explicitMap) {
    candidates.push(explicitMap);
  }
  if (xbePath) {
    const dir = path.dirname(xbePath);
    const stem = path.basename(xbePath).replace(/\.xbe$/i, '');
    candidates.push(path.join(dir, stem + '.map'));
    candidates.push(path.join(dir, 'default.map'));
  }
  for (const p of symbolPaths) {
    candidates.push(path.join(p, 'default.map'));
  }
  for (const c of candidates) {
    try {
      await fs.promises.access(c);
      return c;
    } catch {
      // try next
    }
  }
  return undefined;
}
