// Client for the native xbdm-bridge helper (native/xbdm-bridge). The
// bridge is a 32-bit process that loads the real host debug library
// (xboxdbg.dll from XDK\xbox\bin, API in XDK\include\XboxDbg.h) and
// exposes its Dm* functions as JSON lines on stdio. Use it when
// "useXbdmBridge" is true; otherwise the built-in wire client talks to
// TCP 731 (0x2db, DEBUGGER_PORT) directly. Both expose IXbdmTransport.

import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { IXbdmTransport, XbdmError } from './wireClient';
import { parseNotification } from './parsers';
import { XboxModule, XboxThread, ModuleSection, ThreadContext, XbdmNotification, makeContext } from './types';

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/**
 * Path the bridge process (a Windows PE, possibly under Wine) can open:
 * Windows paths pass through; POSIX absolute paths map to Wine's Z: drive.
 */
export function toBridgePath(p: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(p)) {
    return p.replace(/\//g, '\\');
  }
  if (p.startsWith('/')) {
    return 'Z:' + p.replace(/\//g, '\\');
  }
  return p;
}

/** Split "xe:\games\foo\default.xbe" into DmSetTitle's dir + relative title. */
export function splitRemoteXbePath(remotePath: string): { dir: string; title: string } {
  const slash = remotePath.lastIndexOf('\\');
  if (slash < 0) {
    return { dir: 'xe:\\', title: remotePath };
  }
  return { dir: remotePath.slice(0, slash + 1), title: remotePath.slice(slash + 1) };
}

export interface FrameLocal {
  name: string;
  /** Frame-pointer-relative offset (signed) for register-relative locals. */
  offset: number;
  register: number;
  flags: number;
  size: number;
  typeIndex: number;
}

export interface TypeInfo {
  name: string;
  /** CV base type (btFloat=8, btInt=6, btUInt=7, btBool=10, ...). */
  baseType: number;
  length: number;
  /** For pointer/reference types: the pointee type index. */
  typeId: number;
}

export interface TypeChild {
  name: string;
  offset: number;
  typeIndex: number;
  length: number;
}

export interface SymbolAnswer {
  name: string;
  displacement: number;
  file?: string;
  line?: number;
}

export class BridgeClient implements IXbdmTransport {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buffer = '';
  private handlers: Array<(n: XbdmNotification) => void> = [];
  private callQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly bridgePath: string,
    /** Debug name or IP passed to DmSetXboxName (IP needs no name service). */
    private readonly xboxNameOrAddress: string,
    private readonly dllPath: string,
    private readonly trace?: (line: string) => void,
    /** SDK dbghelp.dll the bridge should prefer for PDB lookups. */
    private readonly dbghelpPath: string = '',
  ) {}

  onNotification(handler: (n: XbdmNotification) => void): void {
    this.handlers.push(handler);
  }

  async connect(): Promise<void> {
    if (!this.bridgePath) {
      throw new Error('useXbdmBridge is true but "bridgePath" is empty. Build native/xbdm-bridge (32-bit) and point bridgePath at xbdm-bridge.exe.');
    }
    const bridgeArgs = ['--xbox', this.xboxNameOrAddress, '--dll', this.dllPath];
    if (this.dbghelpPath) {
      bridgeArgs.push('--dbghelp', this.dbghelpPath);
    }
    this.child = spawn(this.bridgePath, bridgeArgs, {
      windowsHide: true,
      // Under Wine the builtin dbghelp cannot answer line lookups; force
      // the native SDK dbghelp when we pass one (appended to any overrides
      // the user already runs with). Ignored on real Windows.
      env: this.dbghelpPath
        ? {
            ...process.env,
            WINEDLLOVERRIDES: process.env.WINEDLLOVERRIDES
              ? `${process.env.WINEDLLOVERRIDES};dbghelp=n`
              : 'dbghelp=n',
          }
        : process.env,
    });
    this.child.stdout.on('data', (d: Buffer) => this.onData(d.toString()));
    this.child.stderr.on('data', (d: Buffer) => this.trace?.(`[bridge] ${d.toString().trim()}`));
    this.child.on('exit', (code) => {
      for (const p of this.pending.values()) {
        p.reject(new Error(`xbdm-bridge exited (code ${code})`));
      }
      this.pending.clear();
    });
    await this.call('connect', { xbox: this.xboxNameOrAddress, dllPath: this.dllPath });
  }

  async disconnect(): Promise<void> {
    await this.call('disconnect', {}).catch(() => undefined);
    this.child?.kill();
    this.child = undefined;
  }

  // Native Dm* execution control (DmStop/DmGo/DmContinueThread/...).
  async stopAll(): Promise<void> {
    await this.call('stopAll', {});
  }

  async goAll(): Promise<void> {
    await this.call('goAll', {});
  }

  async continueThread(threadId: number): Promise<void> {
    await this.call('continueThread', { threadId });
  }

  async suspendThread(threadId: number): Promise<void> {
    await this.call('suspendThread', { threadId });
  }

  async resumeThread(threadId: number): Promise<void> {
    await this.call('resumeThread', { threadId });
  }

  async setBreakpoint(address: number): Promise<void> {
    await this.call('setBreakpoint', { address });
  }

  async clearBreakpoint(address: number): Promise<void> {
    await this.call('clearBreakpoint', { address });
  }

  async clearAllBreakpoints(): Promise<void> {
    await this.call('clearAllBreakpoints', {});
  }

  async getThreads(): Promise<XboxThread[]> {
    return (await this.call('getThreads', {})) as XboxThread[];
  }

  async getContext(threadId: number): Promise<ThreadContext> {
    const raw = (await this.call('getContext', { threadId })) as { registers: Record<string, number> };
    const registers = new Map<string, number>(Object.entries(raw.registers).map(([k, v]) => [k.toLowerCase(), v]));
    return makeContext(threadId, registers);
  }

  async setContextFields(threadId: number, fields: Map<string, number>): Promise<void> {
    await this.call('setContext', { threadId, registers: Object.fromEntries(fields) });
  }

  async readMemory(address: number, length: number): Promise<Buffer> {
    const raw = (await this.call('readMemory', { address, length })) as { base64: string };
    return Buffer.from(raw.base64, 'base64');
  }

  async writeMemory(address: number, data: Buffer): Promise<void> {
    await this.call('writeMemory', { address, base64: data.toString('base64') });
  }

  async getModules(): Promise<XboxModule[]> {
    return (await this.call('getModules', {})) as XboxModule[];
  }

  async getModuleSections(moduleName: string): Promise<ModuleSection[]> {
    return (await this.call('getModuleSections', { moduleName })) as ModuleSection[];
  }

  /**
   * Era launch handled in the bridge: DmReboot(DMBOOT_WARM|DMBOOT_WAIT),
   * reconnect, then inside the 15 s window DmSetTitle (+
   * DmSetInitialBreakpoint when stopOnEntry), then DmGo.
   */
  async loadXbe(remotePath: string, stopOnEntry = false): Promise<void> {
    const { dir, title } = splitRemoteXbePath(remotePath);
    await this.call('launchTitle', { dir, title, stopOnEntry });
  }

  /** DmIsBreakpoint read-back: does the kit think a breakpoint lives here? */
  async isBreakpoint(address: number): Promise<{ present: boolean; type: number } | undefined> {
    try {
      return (await this.call('isBreakpoint', { address })) as { present: boolean; type: number };
    } catch {
      return undefined;
    }
  }

  /** Forward one monitor text verb through DmSendCommand. */
  async monitorCommand(command: string): Promise<string> {
    const raw = (await this.call('monitorCommand', { command })) as { text?: string };
    return raw.text ?? '';
  }

  // ---- PDB symbols via xboxdbg.dll (DmLoadSymbolsForModule etc.) -----------

  async setSymbolSearchPath(paths: string[]): Promise<void> {
    if (paths.length > 0) {
      await this.call('setSymbolSearchPath', { path: paths.join(';') });
    }
  }

  async loadSymbolsForModule(moduleName: string, baseAddress: number, size: number, timestamp?: number): Promise<void> {
    await this.call('loadSymbols', { moduleName, baseAddress, size, timestamp: timestamp ?? 0 });
  }

  // ---- dbghelp reverse lookups (name/line -> address from the .pdb) --------

  /** Returns the base dbghelp actually registered the image at. */
  async loadSymbolImage(imagePath: string, baseAddress: number, size: number): Promise<number> {
    const raw = (await this.call('loadSymbolImage', { imagePath, baseAddress, size })) as { loadedBase: number };
    return raw.loadedBase;
  }

  async addressOfLine(file: string, line: number): Promise<number | undefined> {
    try {
      const raw = (await this.call('addressOfLine', { file, line })) as { address: number };
      this.trace?.(`<- [bridge] addressOfLine ${file}:${line} raw=0x${(raw.address >>> 0).toString(16)}`);
      return raw.address;
    } catch {
      return undefined;
    }
  }

  async addressOfFunction(name: string): Promise<number | undefined> {
    try {
      const raw = (await this.call('addressOfFunction', { name })) as { address: number };
      return raw.address;
    } catch {
      return undefined;
    }
  }

  /** PDB frame locals/params in scope at an instruction address. */
  async getFrameLocals(address: number, framePointer = 0): Promise<{ locals: FrameLocal[]; source: string }> {
    const raw = (await this.call('getFrameLocals', { address, framePointer })) as
      | { locals: FrameLocal[]; __source?: string }
      | FrameLocal[];
    if (Array.isArray(raw)) {
      return { locals: raw, source: 'array' };
    }
    return { locals: raw.locals ?? [], source: raw.__source ?? 'unknown' };
  }

  /** Type name/base-type for a PDB type index (SymGetTypeInfo). */
  async getTypeInfo(typeIndex: number): Promise<TypeInfo | undefined> {
    try {
      return (await this.call('getTypeInfo', { typeIndex })) as TypeInfo;
    } catch {
      return undefined;
    }
  }

  /** Struct/class members of a PDB type (SymGetTypeInfo children). */
  async getTypeChildren(typeIndex: number): Promise<TypeChild[]> {
    return (await this.call('getTypeChildren', { typeIndex })) as TypeChild[];
  }

  /** Forward lookup via dbghelp (single PDB engine when the image is loaded). */
  async symbolFromAddressDbg(address: number): Promise<SymbolAnswer | undefined> {
    try {
      return (await this.call('symbolFromAddressDbg', { address })) as SymbolAnswer;
    } catch {
      return undefined;
    }
  }

  async symbolFromAddress(address: number): Promise<SymbolAnswer | undefined> {
    try {
      return (await this.call('symbolFromAddress', { address })) as SymbolAnswer;
    } catch {
      return undefined;
    }
  }

  private onData(text: string): void {
    this.buffer += text;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) {
        continue;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.trace?.(`<- [bridge] !! unparsable line: ${line.slice(0, 200)}`);
        continue;
      }
      if (typeof msg.notification === 'string') {
        this.trace?.(`<- [bridge] notification: ${msg.notification}`);
        const parsed = parseNotification(msg.notification);
        if (parsed) {
          for (const h of this.handlers) {
            h(parsed);
          }
        }
        continue;
      }
      if (typeof msg.output === 'string') {
        // Title debug output (DM_DEBUGSTR) goes to the trace/console.
        this.trace?.(`[xbox] ${msg.output}`);
        continue;
      }
      const id = msg.id as number;
      const pending = this.pending.get(id);
      if (!pending) {
        continue;
      }
      this.pending.delete(id);
      if (typeof msg.error === 'string') {
        pending.reject(new XbdmError(-1, msg.error));
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  /**
   * The bridge is a strictly sequential stdin/stdout worker (and its
   * dbghelp session is stateful: SymCleanup cycles, SymSetContext).
   * Concurrent calls from the session (step loop vs UI refreshes) used
   * to interleave into corrupted request lines ("Unknown bridge method
   * '<garbage>'"), so every call is serialized through this queue.
   * Notifications still arrive asynchronously between calls.
   */
  private call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const run = this.callQueue.then(async () => {
      try {
        return await this.callNow(method, params);
      } catch (err) {
        // The bridge occasionally mangles a request line under heavy
        // Dm traffic (its reply then says "Unknown bridge method" for a
        // method we plainly sent). The request was valid; one retry
        // lands it. All bridge verbs used here are idempotent or
        // read-only, so a single retry is safe.
        if (err instanceof Error && err.message.includes('Unknown bridge method')) {
          this.trace?.(`[bridge] retrying ${method} after a mangled request line`);
          return this.callNow(method, params);
        }
        throw err;
      }
    });
    this.callQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private callNow(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child) {
      throw new Error('xbdm-bridge is not running.');
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params }) + '\n';
    this.trace?.(`-> [bridge] ${method}`);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child!.stdin.write(payload);
    });
  }
}
