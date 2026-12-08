// Breakpoint bookkeeping: DAP source/function breakpoints <-> XBDM
// address breakpoints. Source breakpoints whose module is not loaded yet
// stay pending and are applied when the module notification arrives.

import { ISymbolProvider } from '../symbols/symbolProvider';

export interface DesiredSourceBreakpoint {
  file: string;
  line: number;
  condition?: string;
}

export interface AppliedBreakpoint {
  /** Client (VS Code) breakpoint id slot: file+line or function name. */
  key: string;
  address: number;
  verified: boolean;
  message?: string;
}

export interface BreakpointTarget {
  setBreakpoint(address: number): Promise<void>;
  clearBreakpoint(address: number): Promise<void>;
}

/** Async reverse lookup (PDB via the bridge) used when the sync chain has no answer. */
export interface ReverseLookup {
  addressOfLineAsync(file: string, line: number): Promise<number | undefined>;
  addressOfFunctionAsync(name: string): Promise<number | undefined>;
}

function sourceKey(file: string, line: number): string {
  return `src:${file.toLowerCase()}:${line}`;
}

function functionKey(name: string): string {
  return `fn:${name.toLowerCase()}`;
}

export class BreakpointManager {
  private desiredSource = new Map<string, DesiredSourceBreakpoint>();
  private desiredFunctions = new Map<string, string>();
  private applied = new Map<string, AppliedBreakpoint>();

  constructor(
    private readonly symbols: ISymbolProvider,
    private readonly reverse?: ReverseLookup,
  ) {}

  /** Replace the desired set for one source file; returns per-line status. */
  async setSourceBreakpoints(
    target: BreakpointTarget,
    file: string,
    lines: Array<{ line: number; condition?: string }>,
  ): Promise<AppliedBreakpoint[]> {
    // Remove applied breakpoints for this file that are no longer wanted.
    const wantedKeys = new Set(lines.map((l) => sourceKey(file, l.line)));
    for (const [key, bp] of [...this.applied]) {
      if (key.startsWith(`src:${file.toLowerCase()}:`) && !wantedKeys.has(key)) {
        await target.clearBreakpoint(bp.address).catch(() => undefined);
        this.applied.delete(key);
        this.desiredSource.delete(key);
      }
    }
    const results: AppliedBreakpoint[] = [];
    for (const line of lines) {
      const key = sourceKey(file, line.line);
      this.desiredSource.set(key, { file, line: line.line, condition: line.condition });
      results.push(await this.applySource(target, key));
    }
    return results;
  }

  async setFunctionBreakpoints(target: BreakpointTarget, names: string[]): Promise<AppliedBreakpoint[]> {
    const wanted = new Set(names.map(functionKey));
    for (const [key, bp] of [...this.applied]) {
      if (key.startsWith('fn:') && !wanted.has(key)) {
        await target.clearBreakpoint(bp.address).catch(() => undefined);
        this.applied.delete(key);
        this.desiredFunctions.delete(key);
      }
    }
    const results: AppliedBreakpoint[] = [];
    for (const name of names) {
      const key = functionKey(name);
      this.desiredFunctions.set(key, name);
      let address = this.symbols.addressOfFunction(name);
      if (address === undefined && this.reverse) {
        address = await this.reverse.addressOfFunctionAsync(name);
      }
      if (address === undefined) {
        const pending: AppliedBreakpoint = { key, address: 0, verified: false, message: `Function '${name}' not found in symbols yet (pending module load).` };
        results.push(pending);
        continue;
      }
      await target.setBreakpoint(address);
      const appliedBp: AppliedBreakpoint = { key, address, verified: true };
      this.applied.set(key, appliedBp);
      results.push(appliedBp);
    }
    return results;
  }

  /** Re-try every pending breakpoint (call after a module loads). */
  async applyPending(target: BreakpointTarget): Promise<AppliedBreakpoint[]> {
    const changed: AppliedBreakpoint[] = [];
    for (const key of this.desiredSource.keys()) {
      if (!this.applied.has(key)) {
        const bp = await this.applySource(target, key);
        if (bp.verified) {
          changed.push(bp);
        }
      }
    }
    for (const [key, name] of this.desiredFunctions) {
      if (!this.applied.has(key)) {
        let address = this.symbols.addressOfFunction(name);
        if (address === undefined && this.reverse) {
          address = await this.reverse.addressOfFunctionAsync(name);
        }
        if (address !== undefined) {
          await target.setBreakpoint(address);
          const bp: AppliedBreakpoint = { key, address, verified: true };
          this.applied.set(key, bp);
          changed.push(bp);
        }
      }
    }
    return changed;
  }

  /** Raw address (instruction) breakpoints: no symbols needed. */
  async setAddressBreakpoints(target: BreakpointTarget, addresses: number[]): Promise<AppliedBreakpoint[]> {
    const wanted = new Set(addresses.map((a) => `addr:${a}`));
    for (const [key, bp] of [...this.applied]) {
      if (key.startsWith('addr:') && !wanted.has(key)) {
        await target.clearBreakpoint(bp.address).catch(() => undefined);
        this.applied.delete(key);
      }
    }
    const results: AppliedBreakpoint[] = [];
    for (const address of addresses) {
      const key = `addr:${address}`;
      const existing = this.applied.get(key);
      if (existing) {
        results.push(existing);
        continue;
      }
      await target.setBreakpoint(address);
      const bp: AppliedBreakpoint = { key, address, verified: true };
      this.applied.set(key, bp);
      results.push(bp);
    }
    return results;
  }

  isBreakpointAddress(address: number): boolean {
    for (const bp of this.applied.values()) {
      if (bp.address === address) {
        return true;
      }
    }
    return false;
  }

  async clearAll(target: BreakpointTarget): Promise<void> {
    for (const bp of this.applied.values()) {
      await target.clearBreakpoint(bp.address).catch(() => undefined);
    }
    this.applied.clear();
  }

  private async applySource(target: BreakpointTarget, key: string): Promise<AppliedBreakpoint> {
    const desired = this.desiredSource.get(key)!;
    const existing = this.applied.get(key);
    if (existing) {
      return existing;
    }
    let address = this.symbols.addressOfLine(desired.file, desired.line);
    if (address === undefined && this.reverse) {
      address = await this.reverse.addressOfLineAsync(desired.file, desired.line);
    }
    if (address === undefined) {
      return {
        key,
        address: 0,
        verified: false,
        message: 'No code at this line yet, or symbols not loaded. The breakpoint stays pending and is applied when its module loads.',
      };
    }
    await target.setBreakpoint(address);
    const bp: AppliedBreakpoint = { key, address, verified: true };
    this.applied.set(key, bp);
    return bp;
  }
}
