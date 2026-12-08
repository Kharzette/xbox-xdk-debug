// PDB symbol provider backed by xboxdbg.dll through the bridge:
// DmLoadSymbolsForModule(Ex) loads the .pdb, DmGetSymbolFromAddress and
// DmGetSourceLineFromAddress answer lookups. Those calls are async and
// address-exact, so the provider caches answers and the session primes
// the cache for frame addresses before answering stackTrace. Reverse
// lookups (name/line -> address) are not in the Dm* API; the .map
// provider behind this one in the chain handles those.

import { BridgeClient } from '../xbdm/bridgeClient';
import { FunctionInfo, ISymbolProvider, SourceLineInfo } from './symbolProvider';
import { SectionSpan, SectionTranslator } from './peFile';

interface CachedSymbol {
  name: string;
  functionAddress?: number;
  file?: string;
  line?: number;
}

export class BridgeSymbolProvider implements ISymbolProvider {
  readonly name = 'pdb (xboxdbg.dll)';
  private cache = new Map<number, CachedSymbol | null>();
  private loadedModules = new Set<string>();
  private imagePath?: string;
  private imageLoadedForBase = 0;
  private translator?: SectionTranslator;

  /** Section bases: dbghelp answers in (kit base + PE RVA) space. */
  setSectionLayout(spans: SectionSpan[]): void {
    if (spans.length > 0) {
      this.translator = new SectionTranslator(spans);
    }
  }

  constructor(private readonly bridge: BridgeClient) {}

  /** Local .xbe/.pdb the bridge should read with dbghelp for reverse lookups. */
  setImagePath(localXbePath: string): void {
    if (localXbePath) {
      this.imagePath = localXbePath;
    }
  }

  private requestedBase = 0;
  private actualBase = 0;

  /**
   * Load the local image into the bridge's dbghelp at the kit load base.
   * Returns the base dbghelp actually registered (may differ from the
   * requested one), or undefined when the image could not be loaded.
   */
  async loadImage(baseAddress: number, size: number): Promise<number | undefined> {
    if (!this.imagePath) {
      return undefined;
    }
    if (this.requestedBase === baseAddress && this.actualBase) {
      return this.actualBase;
    }
    this.requestedBase = baseAddress;
    try {
      this.actualBase = await this.bridge.loadSymbolImage(this.imagePath, baseAddress, size);
      this.imageLoadedForBase = this.actualBase;
      return this.actualBase;
    } catch {
      return undefined;
    }
  }

  /** Async reverse lookup for breakpoints (dbghelp in the bridge). */
  async addressOfLineAsync(file: string, line: number): Promise<number | undefined> {
    const raw = await this.bridge.addressOfLine(file, line);
    return raw !== undefined ? (this.translator?.toRuntime(raw) ?? raw) : undefined;
  }

  /** Async reverse lookup for function breakpoints (dbghelp in the bridge). */
  async addressOfFunctionAsync(name: string): Promise<number | undefined> {
    const raw = await this.bridge.addressOfFunction(name);
    return raw !== undefined ? (this.translator?.toRuntime(raw) ?? raw) : undefined;
  }

  setModuleBase(_moduleName: string, _baseAddress: number): void {
    // The dll tracks module bases itself once symbols are loaded.
  }

  get hasImage(): boolean {
    return this.actualBase !== 0;
  }

  /** DmLoadSymbolsForModule for one loaded module; safe to call repeatedly. */
  async loadModule(moduleName: string, baseAddress: number, size: number, timestamp?: number): Promise<void> {
    const key = `${moduleName.toLowerCase()}@${baseAddress}`;
    if (this.loadedModules.has(key)) {
      return;
    }
    this.loadedModules.add(key);
    await this.bridge.loadSymbolsForModule(moduleName, baseAddress, size, timestamp).catch(() => {
      this.loadedModules.delete(key);
    });
  }

  async setSearchPaths(paths: string[]): Promise<void> {
    await this.bridge.setSymbolSearchPath(paths).catch(() => undefined);
  }

  /** Fill the cache for addresses the session is about to look up. */
  async prime(addresses: number[]): Promise<void> {
    for (const address of addresses) {
      if (this.cache.has(address)) {
        continue;
      }
      // Forward lookup: dbghelp first when it owns the PDB, Dm as a
      // fallback. Either may legitimately miss (the era SDK dbghelp's
      // SymFromAddr is unreliable); the .map provider behind this one
      // still supplies function names, so a miss is not fatal.
      const dbgAddress = this.translator?.toLinked(address) ?? address;
      let answer = this.imageLoadedForBase ? await this.bridge.symbolFromAddressDbg(dbgAddress) : undefined;
      if (!answer) {
        answer = await this.bridge.symbolFromAddress(address);
      }
      if (!answer) {
        this.cache.set(address, null);
        continue;
      }
      this.cache.set(address, {
        name: answer.name,
        functionAddress: address - (answer.displacement ?? 0),
        file: answer.file,
        line: answer.line,
      });
    }
  }

  functionAt(address: number): FunctionInfo | undefined {
    const hit = this.cache.get(address);
    if (!hit || !hit.name) {
      // dbghelp often answers file/line with an empty name (era
      // SymFromAddr is unreliable); let the .map provider name it.
      return undefined;
    }
    return {
      name: hit.name,
      address: hit.functionAddress ?? address,
      sourceFile: hit.file,
      sourceLine: hit.line,
    };
  }

  lineAt(address: number): SourceLineInfo | undefined {
    const hit = this.cache.get(address);
    if (!hit || !hit.file || hit.line === undefined) {
      return undefined;
    }
    return { file: hit.file, line: hit.line };
  }

  addressOfFunction(_name: string): number | undefined {
    return undefined; // Dm* has no name->address lookup; .map provider serves this.
  }

  addressOfLine(_file: string, _line: number): number | undefined {
    return undefined; // Same: the .map provider serves reverse lookups.
  }

  addressOfSymbol(_name: string): number | undefined {
    return undefined;
  }
}
