// Debug Adapter Protocol session for an original Xbox debug kit.
//
// Flow (XDK 5849 era): connect to xbdm on TCP 731 (directly, or through
// the xboxdbg.dll bridge), optionally reboot with xbreboot.exe, deploy the
// .xbe with xbcp.exe, load it, and debug it. Symbols come from the host
// (.pdb via the bridge, .map built in) -- exactly where the 2003 VS
// debugger got them; the kit itself only supplies context/memory/modules.

import * as fs from 'fs';
import * as path from 'path';
import {
  DebugSession,
  InitializedEvent,
  StoppedEvent,
  ThreadEvent,
  OutputEvent,
  TerminatedEvent,
  Scope,
  Variable,
  StackFrame,
  Source,
  Thread,
  Breakpoint,
} from '@vscode/debugadapter';
import { DebugProtocol } from '@vscode/debugprotocol';
import { WireClient, IXbdmTransport } from './xbdm/wireClient';
import { BridgeClient, toBridgePath, FrameLocal, TypeInfo } from './xbdm/bridgeClient';
import { LaunchOptions, ThreadContext, XbdmNotification, XboxModule } from './xbdm/types';
import { ChainedSymbolProvider, MapSymbolProvider, findMapFile, ISymbolProvider } from './symbols/symbolProvider';
import { BridgeSymbolProvider } from './symbols/bridgeSymbolProvider';
import { PdbFile } from './symbols/pdbFile';
import { parsePeFile, parseXbeFile, PeInfo, SectionSpan, XbeInfo } from './symbols/peFile';
import { BreakpointManager } from './debug/breakpointManager';
import { walkStack, readU32, RawFrame } from './debug/stackWalk';
import { planStepOver, planStepOut, shouldStopStepping, withTrapFlag } from './debug/stepEngine';
import { evaluateExpression, formatValue, formatTypedValue, LocalValue } from './debug/exprEval';
import { baseNameAny, resolveSourcePath } from './debug/sourceResolve';
import { deployWithXbcp, rebootWithXbreboot } from './deploy/sdkTools';
import { hex } from './xbdm/wireCommands';

interface FrameCache {
  threadId: number;
  frames: RawFrame[];
  context: ThreadContext;
}

interface VarRefData {
  kind: 'registers' | 'stackSlots' | 'dereference' | 'locals' | 'struct';
  frameId?: number;
  address?: number;
  name?: string;
  typeIndex?: number;
  source?: string;
}

const STEP_LOOP_LIMIT = 4096;

export class XboxDebugSession extends DebugSession {
  private transport?: IXbdmTransport;
  private symbols: ISymbolProvider = new ChainedSymbolProvider([]);
  private bpManager?: BreakpointManager;
  private bridgeSymbols?: BridgeSymbolProvider;
  private mapProvider?: MapSymbolProvider;
  private exeInfo?: PeInfo;
  private xbeInfo?: XbeInfo;
  private launchArgs?: LaunchOptions;
  private framesByThread = new Map<number, FrameCache>();
  private varRefs = new Map<number, VarRefData>();
  private nextVarRef = 1000;
  private stoppedThread = 0;
  private tempBreakpoints = new Set<number>();
  private stepWaiter?: { resolve: (n: Extract<XbdmNotification, { kind: 'stopped' }>) => void; reject: (e: Error) => void };
  private stepWaiterTimer?: NodeJS.Timeout;
  private configurationDone = false;
  private entryStopSent = false;
  private sawStopped = false;
  private symbolImageLogged = false;
  private pendingBridgeSpans: Array<{ name: string; rva: number; runtimeBase: number; size: number }> = [];
  private typeInfoCache = new Map<number, TypeInfo | undefined>();
  private typeChildrenCache = new Map<number, Array<{ name: string; offset: number; typeIndex: number; length: number }>>();
  private pdb?: PdbFile;

  public constructor() {
    super();
    this.setDebuggerLinesStartAt1(true);
    this.setDebuggerColumnsStartAt1(true);
  }

  // ---- lifecycle -----------------------------------------------------------

  protected initializeRequest(
    response: DebugProtocol.InitializeResponse,
    _args: DebugProtocol.InitializeRequestArguments,
  ): void {
    response.body = {
      supportsConfigurationDoneRequest: true,
      supportsFunctionBreakpoints: true,
      supportsConditionalBreakpoints: false,
      supportsEvaluateForHovers: true,
      supportsReadMemoryRequest: true,
      supportsInstructionBreakpoints: true,
      supportsWriteMemoryRequest: true,
      supportsStepBack: false,
      supportTerminateDebuggee: true,
      supportsRestartRequest: false,
    };
    this.sendResponse(response);
  }

  protected async launchRequest(
    response: DebugProtocol.LaunchResponse,
    args: DebugProtocol.LaunchRequestArguments,
  ): Promise<void> {
    const launch = args as unknown as LaunchOptions & DebugProtocol.LaunchRequestArguments;
    this.launchArgs = {
      xboxAddress: launch.xboxAddress,
      xbdmPort: launch.xbdmPort ?? 731,
      xboxName: launch.xboxName || launch.xboxAddress,
      xbePath: launch.xbePath ?? '',
      xbeRemotePath: launch.xbeRemotePath ?? 'xe:\\default.xbe',
      deploy: launch.deploy !== false,
      rebootBeforeLaunch: launch.rebootBeforeLaunch === true,
      stopOnEntry: launch.stopOnEntry !== false,
      sdkPath: launch.sdkPath ?? 'C:\\XDK',
      useXbdmBridge: launch.useXbdmBridge === true,
      bridgePath: launch.bridgePath ?? '',
      symbolPaths: launch.symbolPaths ?? [],
      mapFile: launch.mapFile ?? '',
      sourcePaths: launch.sourcePaths ?? [],
      trace: launch.trace === true,
    };
    try {
      await this.startTarget(this.launchArgs);
      this.sendResponse(response);
      this.sendEvent(new InitializedEvent());
    } catch (err) {
      this.sendErrorResponse(response, { id: 1001, format: `Launch failed: ${(err as Error).message}`, showUser: true });
    }
  }

  protected async attachRequest(
    response: DebugProtocol.AttachResponse,
    args: DebugProtocol.AttachRequestArguments,
  ): Promise<void> {
    // Attach = connect and halt whatever title is already running.
    await this.launchRequest(response as unknown as DebugProtocol.LaunchResponse, {
      ...(args as object),
      deploy: false,
      xbePath: '',
    } as DebugProtocol.LaunchRequestArguments);
  }

  protected async configurationDoneRequest(
    response: DebugProtocol.ConfigurationDoneResponse,
    _args: DebugProtocol.ConfigurationDoneArguments,
  ): Promise<void> {
    this.configurationDone = true;
    this.sendResponse(response);
    if (!this.launchArgs?.stopOnEntry) {
      await this.transport?.goAll().catch(() => undefined);
    } else {
      // The real entry stop is the DM_BREAK from DmSetInitialBreakpoint,
      // delivered as a notification. Only fabricate an entry stop if it
      // never arrives (e.g. wire path without an initial breakpoint), so
      // VS Code is not left waiting forever.
      const timer = setTimeout(() => {
        if (!this.sawStopped && !this.entryStopSent) {
          this.entryStopSent = true;
          // No DM_BREAK arrived (notification lost, or no initial
          // breakpoint on this path). Make the stop real so the VS Code
          // state matches the kit -- a fabricated stop with the title
          // still running leaves Pause disabled and state lying.
          this.log('No initial-breakpoint notification within 4 s of launch; stopping the target now (DmStop). If this repeats, check the bridge notification trace.');
          void this.transport?.stopAll().catch(() => undefined);
          this.sendEvent(new StoppedEvent('entry', this.stoppedThread));
        }
      }, 4000);
      timer.unref();
    }
  }

  protected async disconnectRequest(
    response: DebugProtocol.DisconnectResponse,
    _args: DebugProtocol.DisconnectArguments,
  ): Promise<void> {
    try {
      await this.bpManager?.clearAll(this.transport!).catch(() => undefined);
      await this.transport?.goAll().catch(() => undefined);
      await this.transport?.disconnect().catch(() => undefined);
    } finally {
      this.sendResponse(response);
      this.sendEvent(new TerminatedEvent());
    }
  }

  private async startTarget(launch: LaunchOptions): Promise<void> {
    const trace = launch.trace ? (line: string) => this.sendEvent(new OutputEvent(line + '\n', 'console')) : undefined;

    if (launch.rebootBeforeLaunch) {
      this.log(`Rebooting kit '${launch.xboxName}' with xbreboot.exe...`);
      await rebootWithXbreboot(launch.sdkPath, launch.xboxName);
      // The debug monitor needs a moment to come back after a reboot.
      await new Promise((r) => setTimeout(r, 4000));
    }

    this.transport = launch.useXbdmBridge
      ? new BridgeClient(launch.bridgePath, launch.xboxName || launch.xboxAddress, path.win32.join(launch.sdkPath, 'xbox', 'bin', 'xboxdbg.dll'), trace, path.win32.join(launch.sdkPath, 'xbox', 'bin', 'dbghelp.dll'))
      : new WireClient(launch.xboxAddress, launch.xbdmPort ?? 731, trace);
    this.transport.onNotification((n) => void this.onNotification(n));
    await this.transport.connect();
    this.log(`Connected to debug kit at ${launch.xboxAddress} (XBDM, TCP 731).`);

    await this.loadSymbols(launch);
    this.bpManager = new BreakpointManager(this.symbols, this.bridgeSymbols);

    if (launch.deploy && launch.xbePath) {
      this.log(`Deploying ${launch.xbePath} -> ${launch.xbeRemotePath} with xbcp.exe...`);
      await deployWithXbcp(launch.sdkPath, launch.xboxName, launch.xbePath, launch.xbeRemotePath);
    }

    if (launch.xbePath || launch.xbeRemotePath) {
      await this.transport.stopAll().catch(() => undefined);
      await this.transport.loadXbe(launch.xbeRemotePath, launch.stopOnEntry);
      this.log(`Loaded ${launch.xbeRemotePath}.`);
      await this.refreshModuleSymbols().catch(() => undefined);
    }
  }

  private async loadSymbols(launch: LaunchOptions): Promise<void> {
    const providers: ISymbolProvider[] = [];
    if (this.transport instanceof BridgeClient) {
      this.bridgeSymbols = new BridgeSymbolProvider(this.transport);
      const searchPaths = [...launch.symbolPaths];
      if (launch.xbePath) {
        searchPaths.push(path.dirname(launch.xbePath));
      }
      await this.bridgeSymbols.setSearchPaths(searchPaths);
      if (launch.xbePath) {
        this.bridgeSymbols.setImagePath(toBridgePath(launch.xbePath));
      }
      providers.push(this.bridgeSymbols);
      this.log('Symbols: PDB via xboxdbg.dll (DmLoadSymbolsForModule), .map as fallback.');
    }
    const mapPath = await findMapFile(launch.xbePath, launch.symbolPaths, launch.mapFile);
    if (mapPath) {
      const provider = await MapSymbolProvider.fromFile(mapPath);
      if (provider) {
        providers.push(provider);
        this.mapProvider = provider;
        this.log(`Symbols: ${mapPath} (${provider.functionCount} functions, ${provider.lineCount} line entries)`);
        if (provider.lineCount === 0) {
          this.log('That .map has no line numbers (link with /MAPINFO:LINES to add them). Source breakpoints will rely on the PDB via the bridge; function breakpoints work from the .map alone.');
        }
      }
    }
    if (launch.xbePath) {
      const pdbCandidates = [
        launch.xbePath.replace(/\.xbe$/i, '.pdb'),
        launch.xbePath.replace(/\.exe$/i, '.pdb'),
        ...launch.symbolPaths.map((s) => (s.toLowerCase().endsWith('.pdb') ? s : s + '\\default.pdb')),
      ];
      for (const candidate of pdbCandidates) {
        this.pdb = await PdbFile.open(candidate);
        if (this.pdb) {
          this.log(`PDB: ${candidate} (${this.pdb.functions().length} functions with locals/types).`);
          break;
        }
      }
    }
    if (launch.xbePath) {
      this.xbeInfo = await parseXbeFile(launch.xbePath);
      if (this.xbeInfo) {
        this.log(`XBE header: image base ${hex(this.xbeInfo.baseAddress)}, ${this.xbeInfo.sections.length} sections.`);
      }
      const exePath = launch.xbePath.replace(/\.xbe$/i, '.exe');
      this.exeInfo = await parsePeFile(exePath);
      if (this.exeInfo) {
        this.log(`Linker .exe: image base ${hex(this.exeInfo.imageBase)}, ${this.exeInfo.sections.length} sections.`);
      }
    }
    if (providers.length === 0) {
      this.log('Symbols: none found. Set "mapFile" or "symbolPaths" in launch.json, or use the xbdm bridge with a .pdb. Breakpoints by address and the Registers scope still work.');
    }
    this.symbols = new ChainedSymbolProvider(providers);
  }

  /** Line info from the native PDB C11 data, when loaded. */
  private pdbLineAt(address: number): { file: string; line: number } | undefined {
    if (!this.pdb || !this.mapProvider || !this.exeInfo) {
      return undefined;
    }
    const linked = this.mapProvider.linkedFromRuntime(address);
    const sec = this.exeInfo.sections.find((s) => linked >= s.va && linked < s.va + Math.max(s.size, 1));
    if (!sec) {
      return undefined;
    }
    const segment = this.exeInfo.sections.indexOf(sec) + 1;
    return this.pdb.lineAt(segment, linked - sec.va);
  }

  private lineAtFor(address: number): { file: string; line: number } | undefined {
    return this.pdbLineAt(address) ?? this.symbols.lineAt(address);
  }

  private pickTitleModule(modules: XboxModule[]): XboxModule | undefined {
    const stems = [this.launchArgs?.xbeRemotePath, this.launchArgs?.xbePath]
      .filter((s): s is string => !!s)
      .map((s) => s.replace(/\\/g, '/').split('/').pop()!.replace(/\.(xbe|exe)$/i, '').toLowerCase())
      .filter(Boolean);
    const byStem = modules.find((m) => stems.includes(m.name.replace(/\.(xbe|exe)$/i, '').toLowerCase()));
    if (byStem) {
      return byStem;
    }
    const systemModule = /^(xboxkrnl\.exe|xbdm\.dll|vx\.dxt)$/i;
    // Never fall back to a system module or an arbitrary first entry:
    // loading symbols against xboxkrnl's base poisons every later
    // address. Returning undefined just defers rebasing until the
    // title module shows up in the list.
    return modules.find((m) => !systemModule.test(m.name) && /\.(exe|xbe)$/i.test(m.name));
  }

  private async refreshModuleSymbols(): Promise<void> {
    if (!this.transport) {
      return;
    }
    const modules = await this.transport.getModules();
    this.log(`Modules on kit: ${modules.map((m) => `${m.name}@${hex(m.baseAddress)}`).join(', ') || '(none)'}`);
    const title = this.pickTitleModule(modules);
    if (!title) {
      this.log('Title module not in the kit module list yet; symbol rebase deferred.');
      return;
    }
    // Only the title module rebases the symbol providers; system modules
    // (xboxkrnl.exe, xbdm.dll, ...) would clobber the delta.
    this.symbols.setModuleBase(title.name, title.baseAddress);
    if (this.xbeInfo) {
      this.log(`Title bases: walked module ${hex(title.baseAddress)} vs XBE header ${hex(this.xbeInfo.baseAddress)} (delta ${hex((title.baseAddress - this.xbeInfo.baseAddress) >>> 0)}).`);
    }
    const runtimeSections = await this.transport.getModuleSections(title.name).catch(() => []);
    if (runtimeSections.length > 0) {
      this.log(`Sections on kit for ${title.name}: ${runtimeSections.map((s) => `${s.name}@${hex(s.baseAddress)}+0x${s.size.toString(16)}`).join(', ')}`);
    }
    if (this.exeInfo && runtimeSections.length > 0) {
      const byName = new Map(runtimeSections.map((s) => [s.name.toLowerCase(), s]));
      const mapSpans: SectionSpan[] = [];
      const bridgeSpans: Array<{ name: string; rva: number; runtimeBase: number; size: number }> = [];
      for (const sec of this.exeInfo.sections) {
        const runtime = byName.get(sec.name.toLowerCase());
        if (!runtime) {
          continue;
        }
        mapSpans.push({ name: sec.name, linkedBase: sec.va, runtimeBase: runtime.baseAddress, size: sec.size });
      }
      this.mapProvider?.setSectionLayout(mapSpans);
      this.pendingBridgeSpans = bridgeSpans;
      if (mapSpans.length > 0) {
        this.log(`Section translation active for: ${mapSpans.map((s) => s.name).join(', ')}.`);
      }
    }
    let dbghelpOwnsPdb = false;
    if (this.bridgeSymbols) {
      const actualBase = await this.bridgeSymbols.loadImage(title.baseAddress, title.size);
      dbghelpOwnsPdb = actualBase !== undefined;
      if (actualBase !== undefined && this.pendingBridgeSpans.length > 0) {
        // dbghelp answers in (actualBase + PE RVA) space, whatever base
        // it chose; translate out of that space section by section.
        this.bridgeSymbols.setSectionLayout(
          this.pendingBridgeSpans.map((s) => ({
            name: s.name,
            linkedBase: actualBase + s.rva,
            runtimeBase: s.runtimeBase,
            size: s.size,
          })),
        );
        this.log(`dbghelp registered the PDB image at ${hex(actualBase)} (kit module base ${hex(title.baseAddress)}); translating symbol answers from that base.`);
      }
      if (!this.symbolImageLogged) {
        this.symbolImageLogged = true;
        this.log(
          dbghelpOwnsPdb
            ? `PDB reverse lookup ready (dbghelp, ${title.name}@${hex(title.baseAddress)}): source and function breakpoints can resolve.`
            : 'PDB reverse lookup unavailable: the bridge could not load the local .xbe/.pdb with dbghelp. Source breakpoints need the .map (with /MAPINFO:LINES) until this works; watch the bridge trace for the SymLoadModuleEx error.',
        );
      }
    }
    if (!dbghelpOwnsPdb) {
      // Only engage xboxdbg's own PDB engine when dbghelp does not own
      // the file; two PDB engines on one .pdb in one process is asking
      // for delay-load crashes (0xc06d007e) under Wine.
      await this.bridgeSymbols?.loadModule(title.name, title.baseAddress, title.size, title.timestamp);
    }
  }

  // ---- notifications ---------------------------------------------------------

  private async onNotification(n: XbdmNotification): Promise<void> {
    if (n.kind === 'thread') {
      this.sendEvent(new ThreadEvent(n.event === 'created' ? 'started' : 'exited', n.threadId));
      return;
    }
    if (n.kind === 'module') {
      await this.refreshModuleSymbols().catch(() => undefined);
      if (this.bpManager && this.transport && this.configurationDone) {
        const applied = await this.bpManager.applyPending(this.transport).catch(() => []);
        for (const bp of applied) {
          this.sendEvent(new OutputEvent(`Breakpoint applied at ${hex(bp.address)} (${bp.key})\n`, 'console'));
        }
      }
      return;
    }
    // stopped
    this.sawStopped = true;
    this.stoppedThread = n.threadId;
    this.framesByThread.delete(n.threadId);
    if (this.stepWaiter) {
      const waiter = this.stepWaiter;
      this.stepWaiter = undefined;
      if (this.stepWaiterTimer) {
        clearTimeout(this.stepWaiterTimer);
      }
      waiter.resolve(n);
      return;
    }
    await this.clearTempBreakpoints();
    const reason = n.reason === 'step' ? 'step' : n.reason === 'exception' ? 'exception' : n.reason === 'entry' ? 'entry' : 'breakpoint';
    this.log(`Kit stopped (${reason}, thread ${hex(n.threadId)}${n.address !== undefined ? ` at ${hex(n.address)}` : ''}); sending stopped event to VS Code.`);
    const event = new StoppedEvent(reason, n.threadId, n.reason === 'exception' ? n.text : undefined);
    this.sendEvent(event);
  }

  private waitForStop(timeoutMs = 15000): Promise<Extract<XbdmNotification, { kind: 'stopped' }>> {
    return new Promise((resolve, reject) => {
      this.stepWaiter = { resolve, reject };
      this.stepWaiterTimer = setTimeout(() => {
        this.stepWaiter = undefined;
        reject(new Error('Timed out waiting for the kit to stop. Check the title is running and the kit is reachable.'));
      }, timeoutMs);
    });
  }

  // ---- threads / stack -------------------------------------------------------

  protected async threadsRequest(response: DebugProtocol.ThreadsResponse): Promise<void> {
    const threads = this.transport ? await this.transport.getThreads().catch(() => []) : [];
    if (this.launchArgs?.trace) {
      this.log(`threadsRequest -> ${threads.length} thread(s): ${threads.map((x) => hex(x.id)).join(', ')}`);
    }
    response.body = {
      threads: threads.map((t) => new Thread(t.id, t.name ?? `Xbox thread ${hex(t.id)}`)),
    };
    this.sendResponse(response);
  }

  protected async stackTraceRequest(
    response: DebugProtocol.StackTraceResponse,
    args: DebugProtocol.StackTraceArguments,
  ): Promise<void> {
    let cache: FrameCache;
    try {
      cache = await this.getFrameCache(args.threadId);
    } catch (err) {
      this.log(`stackTrace for thread ${hex(args.threadId)} failed: ${(err as Error).message}`);
      response.body = { stackFrames: [], totalFrames: 0 };
      this.sendResponse(response);
      return;
    }
    const start = args.startFrame ?? 0;
    const levels = args.levels && args.levels > 0 ? args.levels : cache.frames.length;
    const frames = cache.frames.slice(start, start + levels).map((frame, i) => {
      const fnName = this.frameFunctionName(frame);
      const line = this.lineAtFor(frame.address);
      const sf = new StackFrame(start + i, fnName ?? `sub_${hex(frame.address).slice(2)}`, undefined, 0, 0);
      sf.instructionPointerReference = hex(frame.address);
      if (line) {
        sf.source = this.makeSource(line.file);
        sf.line = line.line;
      }
      return sf;
    });
    response.body = { stackFrames: frames, totalFrames: cache.frames.length };
    this.sendResponse(response);
  }

  private async getFrameCache(threadId: number): Promise<FrameCache> {
    const cached = this.framesByThread.get(threadId);
    if (cached) {
      return cached;
    }
    const transport = this.requireTransport();
    const context = await transport.getContext(threadId);
    const eip = context.get('eip') ?? 0;
    const ebp = context.get('ebp') ?? 0;
    const esp = context.get('esp') ?? 0;
    const frames = await walkStack((a, l) => transport.readMemory(a, l), eip, ebp, esp);
    if (this.launchArgs?.trace) {
      this.log(
        `Stack walk for thread ${hex(threadId)}: eip=${hex(eip)} ebp=${hex(ebp)} esp=${hex(esp)} -> ${frames.length} frame(s)` +
          (frames.length > 0 ? ` [${frames.map((f) => hex(f.address)).join(', ')}]` : '') +
          (frames.length <= 1 ? ' (chain ended immediately: [EBP] or [EBP+4] unreadable/implausible, or caller is frameless)' : ''),
      );
    }
    if (!this.pdb) {
      await this.bridgeSymbols?.prime(frames.map((f) => f.address));
    }
    const cache: FrameCache = { threadId, frames, context };
    this.framesByThread.set(threadId, cache);
    return cache;
  }

  /**
   * Display name for a frame. The PDB procedure table comes first: it
   * contains static functions, which never appear in the linker map's
   * Publics table (the map would name the nearest preceding global,
   * e.g. the caller Physics_Update, for a static callee).
   */
  private frameFunctionName(frame: RawFrame): string | undefined {
    if (this.pdb && this.mapProvider && this.exeInfo) {
      const linked = this.mapProvider.linkedFromRuntime(frame.address);
      const fn = this.pdb.functionContainingLinked(
        linked,
        this.exeInfo.sections.map((s) => s.va),
      );
      if (fn) {
        return fn.name;
      }
    }
    const fromSymbols = this.symbols.functionAt(frame.address);
    return fromSymbols?.name ? fromSymbols.name : undefined;
  }

  /**
   * Frame locals from the best available source: the directly-parsed
   * PDB first (real CodeView types), then bridge dbghelp enumeration.
   */
  private async frameLocals(
    frame: RawFrame,
  ): Promise<{ entries: FrameLocal[]; source: string }> {
    if (this.pdb) {
      const fnName = this.frameFunctionName(frame);
      if (fnName) {
        const sourceFile = this.symbols.lineAt(frame.address)?.file;
        const stem = sourceFile ? baseNameAny(sourceFile).replace(/\.[^.]*$/, '') : undefined;
        const pdbLocals = this.pdb.localsForFunction(fnName, stem);
        if (pdbLocals) {
          return {
            source: 'pdb',
            entries: pdbLocals.map((l) => ({
              name: l.name,
              offset: l.frameOffset,
              register: 22,
              flags: 0x10,
              size: this.pdb!.types.typeInfo(l.typeIndex)?.length ?? 4,
              typeIndex: l.typeIndex,
            })),
          };
        }
      }
    }
    const bridge = this.transport instanceof BridgeClient ? this.transport : undefined;
    if (bridge) {
      const { locals, source } = await bridge
        .getFrameLocals(frame.address, frame.framePointer)
        .catch(() => ({ locals: [] as FrameLocal[], source: 'error' }));
      return { entries: locals, source };
    }
    return { entries: [], source: 'none' };
  }

  /** Type display info for a frame local, from its own symbol engine. */
  private async localTypeInfo(
    entry: FrameLocal,
    source: string,
  ): Promise<{ name: string; baseType: number; length: number; typeId: number } | undefined> {
    if (source === 'pdb' && this.pdb) {
      const info = this.pdb.types.typeInfo(entry.typeIndex);
      return info ? { name: info.name, baseType: info.baseType, length: info.length, typeId: info.pointee ?? 0 } : undefined;
    }
    const info = await this.typeInfoFor(entry.typeIndex);
    return info ? { name: info.name, baseType: info.baseType, length: info.length, typeId: info.typeId } : undefined;
  }

  // ---- variables / watch -----------------------------------------------------

  protected async scopesRequest(
    response: DebugProtocol.ScopesResponse,
    args: DebugProtocol.ScopesArguments,
  ): Promise<void> {
    const registersRef = this.newVarRef({ kind: 'registers', frameId: args.frameId });
    const localsRef = this.newVarRef({ kind: 'locals', frameId: args.frameId });
    const stackRef = this.newVarRef({ kind: 'stackSlots', frameId: args.frameId });
    response.body = {
      scopes: [
        new Scope('Registers', registersRef, false),
        new Scope('Locals', localsRef, false),
        new Scope('Stack Slots', stackRef, false),
      ],
    };
    this.log(`Scopes for frame ${args.frameId}: Registers / Locals / Stack Slots.`);
    this.sendResponse(response);
  }

  protected async variablesRequest(
    response: DebugProtocol.VariablesResponse,
    args: DebugProtocol.VariablesArguments,
  ): Promise<void> {
    const data = this.varRefs.get(args.variablesReference);
    if (!data) {
      response.body = { variables: [] };
      this.sendResponse(response);
      return;
    }
    const transport = this.requireTransport();
    const threadId = this.stoppedThread;
    let cache: FrameCache;
    try {
      cache = await this.getFrameCache(threadId);
    } catch (err) {
      response.body = { variables: [new Variable('(error)', (err as Error).message, 0)] };
      this.sendResponse(response);
      return;
    }
    const frameIndex = data.frameId ?? 0;
    const frame = cache.frames[frameIndex];
    const variables: Variable[] = [];

    if (data.kind === 'registers') {
      const names = ['eip', 'esp', 'ebp', 'eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'eflags'];
      for (const name of names) {
        const value = cache.context.get(name);
        if (value !== undefined) {
          variables.push(new Variable(name, formatValue(value)));
        }
      }
      for (const [name, value] of cache.context.registers) {
        if (!names.includes(name)) {
          variables.push(new Variable(name, formatValue(value)));
        }
      }
    } else if (data.kind === 'locals') {
      const bridge = this.transport instanceof BridgeClient ? this.transport : undefined;
      if (!bridge && !this.pdb) {
        variables.push(new Variable('(named locals unavailable)', 'Named locals need a .pdb next to the .xbe (or the bridge); globals still work in Watch.', 0));
      } else if (!frame) {
        variables.push(new Variable('(no frame)', 'Select a stack frame first.', 0));
      } else {
        this.log(`Locals scope fetch for frame at ${hex(frame.address)} (ebp=${hex(frame.framePointer)}).`);
        const { entries: locals, source } = await this.frameLocals(frame);
        if (this.launchArgs?.trace) {
          this.log(`Locals scope: PDB reports ${locals.length} symbol(s) via ${source} at ${hex(frame.address)} (${locals.map((l) => l.name).join(', ') || 'none'}).`);
        }
        const CV_REGISTERS: Record<number, string> = {
          17: 'eax', 18: 'ecx', 19: 'edx', 20: 'ebx', 21: 'esp', 22: 'ebp', 23: 'esi', 24: 'edi',
        };
        let shown = 0;
        for (const local of locals) {
          const isFunctionLike = (local.flags & 0x800) !== 0 || (local.flags & 0x2000) !== 0;
          if (isFunctionLike) {
            continue;
          }
          const regName = CV_REGISTERS[local.register];
          if ((local.flags & 0x8) !== 0 && regName) {
            const value = cache.context.get(regName);
            if (value !== undefined) {
              variables.push(this.makeMemoryVariable(local.name, 0, value));
              shown++;
            }
            continue;
          }
          if (frame.framePointer) {
            const address = (frame.framePointer + local.offset) >>> 0;
            const typeInfo = await this.localTypeInfo(local, source);
            const raw = await transport.readMemory(address, Math.min(Math.max(local.size, 1), 8)).catch(() => undefined);
            if (raw) {
              const typed = formatTypedValue(raw, typeInfo?.baseType ?? 0, typeInfo?.name ?? '', local.size);
              const variable = new Variable(local.name, typed.text);
              (variable as DebugProtocol.Variable).type = typed.typeLabel || undefined;
              const structRef = await this.structRefFor(address, raw, local, source);
              if (structRef) {
                variable.variablesReference = structRef;
              } else if (local.size <= 4 && raw.length >= 4 && raw.readUInt32LE(0) >= 0x10000 && raw.readUInt32LE(0) < 0x80000000) {
                variable.variablesReference = this.newVarRef({ kind: 'dereference', address: raw.readUInt32LE(0), name: local.name });
              }
              variables.push(variable);
              shown++;
            }
          }
        }
        this.log(`Locals: ${source} gave ${locals.length} symbol(s), ${shown} shown at ${hex(frame.address)}.`);
        if (shown === 0) {
          variables.push(new Variable('(no locals in scope)', 'The PDB reports no locals/params at this address; try another frame or Watch a global.', 0));
        }
      }
    } else if (data.kind === 'stackSlots' && frame) {
      const ebp = frame.framePointer;
      if (ebp) {
        for (let i = 1; i <= 4; i++) {
          const addr = ebp + 4 + i * 4;
          const value = await readU32((a, l) => transport.readMemory(a, l), addr);
          if (value !== undefined) {
            variables.push(this.makeMemoryVariable(`arg${i - 1}`, addr, value));
          }
        }
        for (let i = 1; i <= 8; i++) {
          const addr = ebp - i * 4;
          const value = await readU32((a, l) => transport.readMemory(a, l), addr);
          if (value !== undefined) {
            variables.push(this.makeMemoryVariable(`local_${i}`, addr, value));
          }
        }
      } else {
        variables.push(new Variable('(no frame pointer)', 'This frame was built without EBP; use Registers or watch an address.', 0));
      }
    } else if (data.kind === 'struct' && data.address !== undefined && data.typeIndex !== undefined) {
      const members = await this.typeMembers(data.typeIndex, data.source ?? 'pdb');
      for (const member of members) {
        const memberAddress = (data.address + member.offset) >>> 0;
        const memberType = await this.memberTypeInfo(member.typeIndex, data.source ?? 'pdb');
        const raw = await transport.readMemory(memberAddress, Math.min(Math.max(member.length || 4, 1), 8)).catch(() => undefined);
        if (!raw) {
          continue;
        }
        const typed = formatTypedValue(raw, memberType?.baseType ?? 0, memberType?.name ?? '', member.length || 4);
        const variable = new Variable(member.name, typed.text);
        (variable as DebugProtocol.Variable).type = typed.typeLabel || undefined;
        const nested = await this.structRefFor(memberAddress, raw, { typeIndex: member.typeIndex } as FrameLocal, data.source ?? 'pdb');
        if (nested) {
          variable.variablesReference = nested;
        } else if (raw.length >= 4 && raw.readUInt32LE(0) >= 0x10000 && raw.readUInt32LE(0) < 0x80000000) {
          variable.variablesReference = this.newVarRef({ kind: 'dereference', address: raw.readUInt32LE(0), name: member.name });
        }
        variables.push(variable);
      }
      if (variables.length === 0) {
        variables.push(new Variable('(no members)', 'No field list for this type in the PDB.', 0));
      }
    } else if (data.kind === 'dereference' && data.address !== undefined) {
      const buf = await transport.readMemory(data.address, 64).catch(() => Buffer.alloc(0));
      for (let off = 0; off + 4 <= buf.length; off += 4) {
        variables.push(this.makeMemoryVariable(`+0x${off.toString(16)}`, data.address + off, buf.readUInt32LE(off)));
      }
    }
    response.body = { variables };
    this.sendResponse(response);
  }

  protected async evaluateRequest(
    response: DebugProtocol.EvaluateResponse,
    args: DebugProtocol.EvaluateArguments,
  ): Promise<void> {
    const transport = this.requireTransport();
    try {
      const cache = await this.getFrameCache(this.stoppedThread);
      // Prefetch PDB frame locals so Watch can resolve names like
      // "bAdjusted" in the stopped frame's scope.
      const localValues = new Map<string, LocalValue>();
      const bridge = this.transport instanceof BridgeClient ? this.transport : undefined;
      const frame = cache.frames[args.frameId ?? 0];
      if (bridge) {
        // Resolve names across the whole stack, not just the frame VS
        // Code happened to select: hover passes the source frame, Watch
        // may pass any frame, and a local like pDeltaPos lives in
        // whichever function declares it. Names are matched first;
        // memory is read only for names the expression mentions.
        const mentioned = new Set((args.expression.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []).map((s) => s.toLowerCase()));
        let lastSource = 'none';
        let totalLocals = 0;
        for (const fr of cache.frames.slice(0, 8)) {
          if ([...mentioned].every((m) => [...localValues.keys()].some((k) => k.toLowerCase() === m))) {
            break;
          }
          const { entries: locals, source } = await this.frameLocals(fr);
          lastSource = source;
          totalLocals += locals.length;
          for (const local of locals) {
            if (!mentioned.has(local.name.toLowerCase()) || localValues.has(local.name)) {
              continue;
            }
            if (fr.framePointer && (local.flags & 0x8) === 0) {
              const address = (fr.framePointer + local.offset) >>> 0;
              const value = await readU32((a, l) => transport.readMemory(a, l), address);
              if (value !== undefined) {
                localValues.set(local.name, { value, address, typeIndex: local.typeIndex, typeSource: source });
              }
            }
          }
        }
        if (this.launchArgs?.trace) {
          this.log(
            `Watch scope: ${totalLocals} PDB local(s) via ${lastSource} across ${Math.min(cache.frames.length, 8)} frame(s); ` +
              `resolved: ${[...localValues.keys()].join(', ') || 'none'} for "${args.expression}".`,
          );
        }
      }
      const typeService = {
        typeInfo: async (typeIndex: number, source?: string) => {
          if (source === 'pdb' && this.pdb) {
            const info = this.pdb.types.typeInfo(typeIndex);
            return info ? { name: info.name, baseType: info.baseType, length: info.length, typeId: info.pointee ?? 0 } : undefined;
          }
          const info = await this.typeInfoFor(typeIndex);
          return info ? { name: info.name, baseType: info.baseType, length: info.length, typeId: info.typeId } : undefined;
        },
        typeChildren: async (typeIndex: number, source?: string) => {
          if (source === 'pdb' && this.pdb) {
            return this.pdb.types.members(typeIndex).map((m) => ({
              ...m,
              length: this.pdb!.types.typeInfo(m.typeIndex)?.length ?? 4,
            }));
          }
          if (!bridge) {
            return [];
          }
          if (!this.typeChildrenCache.has(typeIndex)) {
            this.typeChildrenCache.set(typeIndex, await bridge.getTypeChildren(typeIndex).catch(() => []));
          }
          return this.typeChildrenCache.get(typeIndex)!;
        },
      };
      const result = await evaluateExpression(args.expression, {
        registers: cache.context.registers,
        resolveSymbol: (name) => this.symbols.addressOfSymbol(name),
        resolveLocal: (name) => localValues.get(name),
        typeService,
        readMemory: (a, l) => transport.readMemory(a, l),
      });
      // Casts in Watch reinterpret bits: (float)dt, (double)x. The era
      // dbghelp cannot answer SymGetTypeInfo for these PDBs, so this is
      // the reliable way to see a float as a float.
      const castMatch = /^\(\s*(float|double)\s*\)\s*(.+)$/.exec(args.expression.trim());
      if (castMatch) {
        const inner = await evaluateExpression(castMatch[2], {
          registers: cache.context.registers,
          resolveSymbol: (name) => this.symbols.addressOfSymbol(name),
          resolveLocal: (name) => localValues.get(name),
          typeService,
          readMemory: (a, l) => transport.readMemory(a, l),
        }).catch(() => undefined);
        if (inner) {
          const bytes = Buffer.alloc(8);
          bytes.writeUInt32LE(inner.value >>> 0, 0);
          const typed = formatTypedValue(bytes, 8, castMatch[1], castMatch[1] === 'double' ? 8 : 4);
          response.body = { result: typed.text, type: typed.typeLabel, variablesReference: 0 };
          this.sendResponse(response);
          return;
        }
      }
      // A bare local name in Watch shows its declared type (dt as float,
      // not just a hex dword) when the PDB knows it.
      const bareName = args.expression.trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(bareName) && frame) {
        const { entries: locals, source: localSource } = await this.frameLocals(frame);
        const local = locals.find((l) => l.name === bareName);
        if (local && frame.framePointer) {
          const typeInfo = await this.localTypeInfo(local, localSource);
          const raw = await transport
            .readMemory((frame.framePointer + local.offset) >>> 0, Math.min(Math.max(local.size, 1), 8))
            .catch(() => undefined);
          if (raw && typeInfo) {
            const typed = formatTypedValue(raw, typeInfo.baseType, typeInfo.name, local.size);
            response.body = {
              result: typed.text,
              type: typed.typeLabel || undefined,
              variablesReference: 0,
            };
            this.sendResponse(response);
            return;
          }
        }
      }
      response.body = {
        result: result.text,
        type: result.typeLabel || undefined,
        variablesReference: result.isPointer ? this.newVarRef({ kind: 'dereference', address: result.value, name: args.expression }) : 0,
      };
      this.sendResponse(response);
    } catch (err) {
      this.sendErrorResponse(response, { id: 2001, format: (err as Error).message, showUser: false });
    }
  }

  /** variablesReference for expanding a struct value or pointer-to-struct, if it is one. */
  private async structRefFor(
    address: number,
    raw: Buffer,
    local: FrameLocal,
    source: string,
  ): Promise<number> {
    if (source === 'pdb' && this.pdb) {
      const info = this.pdb.types.typeInfo(local.typeIndex);
      if (info?.isStructLike) {
        return this.newVarRef({ kind: 'struct', address, typeIndex: local.typeIndex, source, name: local.name });
      }
      if (info?.pointee !== undefined && this.pdb.types.typeInfo(info.pointee)?.isStructLike && raw.length >= 4) {
        return this.newVarRef({ kind: 'struct', address: raw.readUInt32LE(0), typeIndex: info.pointee, source, name: local.name });
      }
      return 0;
    }
    const children = await (this.transport instanceof BridgeClient ? this.transport : undefined)
      ?.getTypeChildren(local.typeIndex)
      .catch(() => []);
    if (children && children.length > 0) {
      return this.newVarRef({ kind: 'struct', address, typeIndex: local.typeIndex, source, name: local.name });
    }
    return 0;
  }

  private async typeMembers(
    typeIndex: number,
    source: string,
  ): Promise<Array<{ name: string; offset: number; typeIndex: number; length: number }>> {
    if (source === 'pdb' && this.pdb) {
      return this.pdb.types.members(typeIndex).map((m) => ({
        ...m,
        length: this.pdb!.types.typeInfo(m.typeIndex)?.length ?? 4,
      }));
    }
    const bridge = this.transport instanceof BridgeClient ? this.transport : undefined;
    return bridge ? bridge.getTypeChildren(typeIndex).catch(() => []) : [];
  }

  private async memberTypeInfo(
    typeIndex: number,
    source: string,
  ): Promise<{ name: string; baseType: number; length: number; typeId: number } | undefined> {
    return this.localTypeInfo({ typeIndex } as FrameLocal, source);
  }

  private async typeInfoFor(typeIndex: number): Promise<TypeInfo | undefined> {
    if (!typeIndex) {
      return undefined;
    }
    if (this.typeInfoCache.has(typeIndex)) {
      return this.typeInfoCache.get(typeIndex);
    }
    const bridge = this.transport instanceof BridgeClient ? this.transport : undefined;
    const info = bridge ? await bridge.getTypeInfo(typeIndex).catch(() => undefined) : undefined;
    this.typeInfoCache.set(typeIndex, info);
    return info;
  }

  private makeMemoryVariable(name: string, address: number, value: number): Variable {
    const variable = new Variable(name, address ? `${formatValue(value)}  @ ${hex(address)}` : formatValue(value));
    if (value >= 0x10000 && value < 0x80000000) {
      variable.variablesReference = this.newVarRef({ kind: 'dereference', address: value, name });
    }
    return variable;
  }

  private newVarRef(data: VarRefData): number {
    const ref = this.nextVarRef++;
    this.varRefs.set(ref, data);
    return ref;
  }

  // ---- breakpoints -----------------------------------------------------------

  protected async setBreakPointsRequest(
    response: DebugProtocol.SetBreakpointsResponse,
    args: DebugProtocol.SetBreakpointsArguments,
  ): Promise<void> {
    const file = args.source.path ?? args.source.name ?? '';
    const lines = (args.breakpoints ?? []).map((b) => ({ line: b.line, condition: b.condition }));
    if (!this.bpManager || !this.transport) {
      response.body = {
        breakpoints: lines.map((l) => {
          const bp = new Breakpoint(false, l.line);
          (bp as DebugProtocol.Breakpoint).message = 'Not connected to the kit.';
          return bp;
        }),
      };
      this.sendResponse(response);
      return;
    }
    await this.refreshModuleSymbols().catch(() => undefined);
    const applied = await this.bpManager.setSourceBreakpoints(this.transport, file, lines);
    for (let i = 0; i < applied.length; i++) {
      if (!applied[i].verified) {
        this.log(
          `Breakpoint pending at ${file}:${lines[i].line} -- ${applied[i].message} ` +
            'Neither the .map nor the bridge PDB lookup produced an address for this line. ' +
            'Check the "Modules on kit"/"PDB reverse lookup" lines above: if the PDB image did not load, fix that first; ' +
            'otherwise rebuild with linker /MAPINFO:LINES so the .map carries lines. ' +
            'Function and instruction breakpoints work without line data.',
        );
      }
    }
    await this.verifyBreakpoints(applied);
    response.body = {
      breakpoints: applied.map((bp, i) => {
        const out = new Breakpoint(bp.verified, lines[i].line);
        (out as DebugProtocol.Breakpoint).message = bp.message;
        return out;
      }),
    };
    this.sendResponse(response);
  }

  protected async setFunctionBreakPointsRequest(
    response: DebugProtocol.SetFunctionBreakpointsResponse,
    args: DebugProtocol.SetFunctionBreakpointsArguments,
  ): Promise<void> {
    const names = (args.breakpoints ?? []).map((b) => b.name);
    if (!this.bpManager || !this.transport) {
      response.body = {
        breakpoints: names.map(() => {
          const bp = new Breakpoint(false);
          (bp as DebugProtocol.Breakpoint).message = 'Not connected to the kit.';
          return bp;
        }),
      };
      this.sendResponse(response);
      return;
    }
    await this.refreshModuleSymbols().catch(() => undefined);
    const applied = await this.bpManager.setFunctionBreakpoints(this.transport, names);
    await this.verifyBreakpoints(applied);
    response.body = {
      breakpoints: applied.map((bp) => {
        const out = new Breakpoint(bp.verified);
        (out as DebugProtocol.Breakpoint).message = bp.message;
        return out;
      }),
    };
    this.sendResponse(response);
  }

  protected async setInstructionBreakpointsRequest(
    response: DebugProtocol.SetInstructionBreakpointsResponse,
    args: DebugProtocol.SetInstructionBreakpointsArguments,
  ): Promise<void> {
    const addresses = (args.breakpoints ?? []).map((b) => parseInt(b.instructionReference.replace(/^0x/i, ''), 16) + (b.offset ?? 0));
    if (!this.bpManager || !this.transport) {
      response.body = {
        breakpoints: addresses.map(() => {
          const bp = new Breakpoint(false);
          (bp as DebugProtocol.Breakpoint).message = 'Not connected to the kit.';
          return bp;
        }),
      };
      this.sendResponse(response);
      return;
    }
    const applied = await this.bpManager.setAddressBreakpoints(this.transport, addresses);
    await this.verifyBreakpoints(applied);
    response.body = {
      breakpoints: applied.map((bp) => {
        const out = new Breakpoint(bp.verified);
        (out as DebugProtocol.Breakpoint).message = bp.message;
        return out;
      }),
    };
    this.sendResponse(response);
  }

  /** Read back each freshly set breakpoint with DmIsBreakpoint (bridge only). */
  private async verifyBreakpoints(applied: Array<{ address: number; verified: boolean }>): Promise<void> {
    if (!(this.transport instanceof BridgeClient)) {
      return;
    }
    for (const bp of applied) {
      if (!bp.verified || !bp.address) {
        continue;
      }
      const check = await this.transport.isBreakpoint(bp.address);
      if (check) {
        this.log(
          check.present
            ? `Breakpoint confirmed on kit at ${hex(bp.address)} (DmIsBreakpoint type ${check.type}).`
            : `WARNING: DmSetBreakpoint accepted ${hex(bp.address)} but DmIsBreakpoint says no breakpoint there. The address is likely wrong for the running title.`,
        );
      }
    }
  }

  // ---- execution control -----------------------------------------------------

  protected async continueRequest(
    response: DebugProtocol.ContinueResponse,
    args: DebugProtocol.ContinueArguments,
  ): Promise<void> {
    // Never throw across the dispatcher: a rejected continue used to
    // kill the adapter (VS Code shows only "disconnected"). Continuing
    // a thread that is not stopped is benign; log and carry on.
    try {
      await this.clearTempBreakpoints();
      this.framesByThread.clear();
      if (args.threadId) {
        // DmNotify remarks: a stopped thread restarts with DmContinueThread,
        // and all other threads (suspended as if DmStop was called) need
        // DmGo. Sending only one leaves the title half-frozen.
        await this.requireTransport().continueThread(args.threadId).catch((e: Error) => this.log(`DmContinueThread: ${e.message} (continuing anyway)`));
        await this.requireTransport().goAll().catch((e: Error) => this.log(`DmGo: ${e.message}`));
      } else {
        await this.requireTransport().goAll().catch((e: Error) => this.log(`DmGo: ${e.message}`));
      }
    } catch (err) {
      this.log(`Continue failed: ${(err as Error).message}`);
    }
    response.body = { allThreadsContinued: !args.threadId };
    this.sendResponse(response);
  }

  protected async pauseRequest(
    response: DebugProtocol.PauseResponse,
    _args: DebugProtocol.PauseArguments,
  ): Promise<void> {
    this.log('Pause requested: sending DmStop.');
    try {
      await this.requireTransport().stopAll();
    } catch (err) {
      this.sendErrorResponse(response, {
        id: 3001,
        format: `Pause (DmStop) failed: ${(err as Error).message}. The debug connection may have dropped (e.g. across a reboot); relaunch to reconnect.`,
        showUser: true,
      });
      return;
    }
    this.sendResponse(response);
    // The kit also posts a stopped notification; this event covers kits
    // whose monitor acknowledges stop without one. VS Code needs a real
    // thread id, so fetch one if we have never been stopped.
    if (!this.stoppedThread) {
      const threads = await this.requireTransport().getThreads().catch(() => []);
      this.stoppedThread = threads[0]?.id ?? 0;
    }
    // Show where threads actually stopped: settles whether breakpoint
    // addresses share a range with running code.
    const threadList = await this.requireTransport().getThreads().catch(() => []);
    for (const thread of threadList.slice(0, 8)) {
      const ctx = await this.requireTransport().getContext(thread.id).catch(() => undefined);
      const eip = ctx?.get('eip');
      if (eip !== undefined) {
        this.log(`  thread ${hex(thread.id)} stopped at eip=${hex(eip)}`);
      }
    }
    this.sendEvent(new StoppedEvent('pause', this.stoppedThread));
  }

  protected async nextRequest(
    response: DebugProtocol.NextResponse,
    args: DebugProtocol.NextArguments,
  ): Promise<void> {
    await this.runStep(args.threadId, 'over');
    this.sendResponse(response);
    this.sendEvent(new StoppedEvent('step', args.threadId));
  }

  protected async stepInRequest(
    response: DebugProtocol.StepInResponse,
    args: DebugProtocol.StepInArguments,
  ): Promise<void> {
    await this.runStep(args.threadId, 'in');
    this.sendResponse(response);
    this.sendEvent(new StoppedEvent('step', args.threadId));
  }

  protected async stepOutRequest(
    response: DebugProtocol.StepOutResponse,
    args: DebugProtocol.StepOutArguments,
  ): Promise<void> {
    await this.runStep(args.threadId, 'out');
    this.sendResponse(response);
    this.sendEvent(new StoppedEvent('step', args.threadId));
  }

  /** Step wrapper: a step failure must never escape into the DAP
   *  dispatcher (an unhandled rejection terminates the adapter and the
   *  VS Code session shows only "disconnected"). Log and stay stopped. */
  private async runStep(threadId: number, mode: 'in' | 'over' | 'out'): Promise<void> {
    try {
      await this.step(threadId, mode);
    } catch (err) {
      this.log(`Step ${mode} ended early: ${(err as Error).message}. The target is left stopped; inspect registers/memory or Continue.`);
    }
  }

  private async step(threadId: number, mode: 'in' | 'over' | 'out'): Promise<void> {
    const transport = this.requireTransport();
    this.framesByThread.delete(threadId);
    const cache = await this.getFrameCache(threadId);
    const eip = cache.context.get('eip') ?? 0;
    const startLine = this.lineAtFor(eip)?.line;
    const startDepth = cache.frames.length;
    // Stepping away from a breakpoint: the CPU is sitting on the INT3,
    // so the first continue re-triggers it instantly and the step never
    // moves. Lift it for this step and put it back afterwards.
    const lifted = this.bpManager?.isBreakpointAddress(eip) ? eip : undefined;
    if (lifted !== undefined) {
      await transport.clearBreakpoint(lifted).catch(() => undefined);
    }
    try {
      await this.stepBody(threadId, mode, cache, eip, startLine, startDepth);
    } finally {
      if (lifted !== undefined) {
        await transport.setBreakpoint(lifted).catch(() => undefined);
      }
    }
  }

  private async stepBody(
    threadId: number,
    mode: 'in' | 'over' | 'out',
    cache: FrameCache,
    eip: number,
    startLine: number | undefined,
    startDepth: number,
  ): Promise<void> {
    const transport = this.requireTransport();

    if (mode === 'over') {
      // Prefer proven execution breakpoints over the trap flag: temp
      // breakpoints at the next source line(s) and at the return
      // address; whichever the thread reaches first ends the step.
      const loc = this.lineAtFor(eip);
      if (loc) {
        // Native PDB path: the next recorded line entry in this same
        // function is the step-over target -- no dbghelp involved.
        if (this.pdb && this.mapProvider && this.exeInfo) {
          const linked0 = this.mapProvider.linkedFromRuntime(eip);
          const fn0 = this.pdb.functionContainingLinked(linked0, this.exeInfo.sections.map((s) => s.va));
          if (fn0) {
            const sectionVa = this.exeInfo.sections[fn0.segment - 1].va;
            const segOff = linked0 - sectionVa;
            const nextEntry = this.pdb
              .linesForFunction(fn0)
              .find((e) => e.offset > segOff);
            if (nextEntry) {
              await this.runToTempBreakpoints(threadId, [
                this.mapProvider.runtimeFromLinked(sectionVa + nextEntry.offset),
              ]);
              return;
            }
          }
        }
        // Forward candidates only: a "next line" address at or behind
        // EIP (multi-line statements share line starts) must not win,
        // and the return address is only the fallback -- otherwise
        // stepping over the last call in a function looks like step-out.
        // Candidates must stay inside the current function: at a
        // closing brace, "next line" resolves into the FOLLOWING
        // function, which this path never falls through to -- the
        // return-address fallback below is the correct step there.
        let fnEnd = Number.POSITIVE_INFINITY;
        if (this.pdb && this.mapProvider && this.exeInfo) {
          const linked = this.mapProvider.linkedFromRuntime(eip);
          const fn = this.pdb.functionContainingLinked(linked, this.exeInfo.sections.map((s) => s.va));
          if (fn) {
            const startLinked = this.exeInfo.sections[fn.segment - 1].va + fn.offset;
            fnEnd = this.mapProvider.runtimeFromLinked(startLinked + fn.length);
          }
        }
        let lineCandidate: number | undefined;
        for (let d = 1; d <= 12 && !this.pdb; d++) {
          let addr = this.symbols.addressOfLine(loc.file, loc.line + d);
          if (addr === undefined && this.bridgeSymbols) {
            addr = await this.bridgeSymbols.addressOfLineAsync(loc.file, loc.line + d);
          }
          if (addr !== undefined && addr > eip && addr < fnEnd) {
            lineCandidate = addr;
            break;
          }
        }
        if (lineCandidate !== undefined) {
          await this.runToTempBreakpoints(threadId, [lineCandidate]);
          return;
        }
        const ebp0 = cache.context.get('ebp') ?? 0;
        const ret = ebp0 ? await readU32((a, l) => transport.readMemory(a, l), ebp0 + 4) : undefined;
        if (ret !== undefined) {
          await this.runToTempBreakpoints(threadId, [ret]);
          return;
        }
      }
      const bytes = await transport.readMemory(eip, 8).catch(() => Buffer.alloc(0));
      const plan = planStepOver(eip, bytes);
      if (plan.kind === 'tempBreakpoint') {
        await this.runToTempBreakpoint(threadId, plan.address);
        return;
      }
    }
    if (mode === 'out') {
      const ebp = cache.context.get('ebp') ?? 0;
      const returnAddr = ebp ? await readU32((a, l) => transport.readMemory(a, l), ebp + 4) : undefined;
      const plan = planStepOut(returnAddr);
      if (plan.kind === 'tempBreakpoint' && plan.address !== undefined) {
        await this.runToTempBreakpoint(threadId, plan.address);
        return;
      }
    }
    if (mode === 'in') {
      // One instruction, then keep going only until the source line moves
      // so F11 feels like a source step, not an instruction step.
      await this.singleStep(threadId);
      const after = await this.getFrameCache(threadId);
      const line = this.lineAtFor(after.context.get('eip') ?? 0)?.line;
      if (line !== undefined && line !== startLine) {
        return;
      }
      // Fall through into the loop for the remaining line distance.
    }

    // Without any line information, source stepping has nothing to aim
    // at: bound the walk so we stop promptly instead of single-stepping
    // thousands of instructions into a timeout.
    const limit = startLine === undefined ? 256 : STEP_LOOP_LIMIT;
    for (let i = 0; i < limit; i++) {
      await this.singleStep(threadId);
      const current = await this.getFrameCache(threadId);
      const currentEip = current.context.get('eip') ?? 0;
      const done = shouldStopStepping({
        startLine,
        currentLine: this.lineAtFor(currentEip)?.line,
        startDepth,
        currentDepth: current.frames.length,
        mode,
      });
      if (done) {
        return;
      }
    }
    if (startLine === undefined) {
      this.log(`Step ${mode}: no source-line info at the current address; stopped after a bounded instruction walk. Breakpoints/stepping by address still work.`);
      return;
    }
    throw new Error(`Step ${mode} exceeded ${STEP_LOOP_LIMIT} instructions without reaching the next line. The title may be in frameless or symbol-less code.`);
  }

  private async singleStep(threadId: number): Promise<void> {
    const transport = this.requireTransport();
    const context = await transport.getContext(threadId);
    const eflags = context.get('eflags') ?? 0;
    await transport.setContextFields(threadId, new Map([['eflags', withTrapFlag(eflags)]]));
    const stopped = this.waitForStop();
    await transport.continueThread(threadId);
    await transport.goAll();
    await stopped;
    this.framesByThread.delete(threadId);
  }

  private async runToTempBreakpoint(threadId: number, address: number): Promise<void> {
    await this.runToTempBreakpoints(threadId, [address]);
  }

  private async runToTempBreakpoints(threadId: number, addresses: number[]): Promise<void> {
    const transport = this.requireTransport();
    this.log(`Step: running to temporary breakpoint(s) at ${addresses.map((a) => hex(a)).join(', ')}.`);
    for (const address of addresses) {
      await transport.setBreakpoint(address);
      this.tempBreakpoints.add(address);
    }
    try {
      const stopped = this.waitForStop(60000);
      await transport.continueThread(threadId);
      await transport.goAll();
      await stopped;
    } finally {
      await this.clearTempBreakpoints();
      this.framesByThread.delete(threadId);
    }
  }

  private async clearTempBreakpoints(): Promise<void> {
    if (!this.transport) {
      this.tempBreakpoints.clear();
      return;
    }
    for (const address of this.tempBreakpoints) {
      await this.transport.clearBreakpoint(address).catch(() => undefined);
    }
    this.tempBreakpoints.clear();
  }

  // ---- memory (Memory window + VS Code memory inspector) ---------------------

  protected async readMemoryRequest(
    response: DebugProtocol.ReadMemoryResponse,
    args: DebugProtocol.ReadMemoryArguments,
  ): Promise<void> {
    const transport = this.requireTransport();
    const base = parseInt(args.memoryReference.replace(/^0x/i, ''), 16);
    const address = base + (args.offset ?? 0);
    try {
      const data = await transport.readMemory(address, args.count);
      response.body = {
        address: hex(address),
        data: data.toString('base64'),
        unreadableBytes: Math.max(0, args.count - data.length),
      };
    } catch (err) {
      response.body = { address: hex(address), unreadableBytes: args.count };
      this.log(`readMemory ${hex(address)} failed: ${(err as Error).message}`);
    }
    this.sendResponse(response);
  }

  protected async writeMemoryRequest(
    response: DebugProtocol.WriteMemoryResponse,
    args: DebugProtocol.WriteMemoryArguments,
  ): Promise<void> {
    const transport = this.requireTransport();
    const base = parseInt(args.memoryReference.replace(/^0x/i, ''), 16);
    const address = base + (args.offset ?? 0);
    const data = Buffer.from(args.data, 'base64');
    await transport.writeMemory(address, data);
    response.body = { bytesWritten: data.length };
    this.sendResponse(response);
    this.framesByThread.clear();
  }

  // ---- helpers ---------------------------------------------------------------

  private makeSource(file: string): Source {
    const resolved = this.resolveSourcePath(file);
    return new Source(baseNameAny(file), resolved);
  }

  private resolveSourcePath(file: string): string {
    const roots = [...(this.launchArgs?.sourcePaths ?? []), process.cwd()];
    // Title sources usually sit next to / one level above the .xbe and
    // its .map, whatever path style the symbols recorded.
    if (this.launchArgs?.xbePath) {
      const xbeDir = path.dirname(this.launchArgs.xbePath);
      roots.push(xbeDir, path.dirname(xbeDir));
    }
    if (this.launchArgs?.mapFile) {
      roots.push(path.dirname(this.launchArgs.mapFile));
    }
    return resolveSourcePath(file, roots);
  }

  private requireTransport(): IXbdmTransport {
    if (!this.transport) {
      throw new Error('Not connected to the debug kit.');
    }
    return this.transport;
  }

  private log(text: string): void {
    this.sendEvent(new OutputEvent(text + '\n', 'console'));
  }
}
