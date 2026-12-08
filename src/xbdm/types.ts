// Shared types for talking to an original Xbox debug kit.
//
// Era notes (XDK 5849.4): the kit runs the debug monitor (xbdm) and listens
// on TCP 731. On the host, xboxdbg.dll wraps the same wire protocol and exports
// the Dm* API (XboxDbg.h: DmGetThreadContext, DmSetBreakpoint,
// DmGetMemory, ...). (xbdm.dll is the kit-side monitor module.) This
// add-on speaks the wire protocol directly, or through the native
// bridge in native/xbdm-bridge which loads the real xboxdbg.dll.

export interface XboxThread {
  /** Target thread id as reported by the kit (kept as a number for DAP). */
  id: number;
  /** Raw id text from the kit, e.g. "0x12c". */
  rawId: string;
  name?: string;
  suspended?: boolean;
}

export interface XboxModule {
  name: string;
  baseAddress: number;
  size: number;
  timestamp?: number;
  checksum?: number;
  isTitle?: boolean;
}

export interface ModuleSection {
  name: string;
  baseAddress: number;
  size: number;
}

/** CPU context as returned by `getcontext ... context=full`. */
export interface ThreadContext {
  threadId: number;
  registers: Map<string, number>;
  get(name: string): number | undefined;
}

export function makeContext(threadId: number, registers: Map<string, number>): ThreadContext {
  return {
    threadId,
    registers,
    get(name: string) {
      return registers.get(name.toLowerCase());
    },
  };
}

export type StopReasonKind = 'breakpoint' | 'step' | 'exception' | 'pause' | 'entry' | 'unknown';

export interface StopNotification {
  kind: 'stopped';
  threadId: number;
  reason: StopReasonKind;
  address?: number;
  exceptionCode?: number;
  text: string;
}

export interface ThreadNotification {
  kind: 'thread';
  threadId: number;
  event: 'created' | 'exited';
  text: string;
}

export interface ModuleNotification {
  kind: 'module';
  event: 'loaded' | 'unloaded';
  name?: string;
  baseAddress?: number;
  text: string;
}

export type XbdmNotification = StopNotification | ThreadNotification | ModuleNotification;

export interface LaunchOptions {
  xboxAddress: string;
  /** XBDM port; 731 unless the kit sits behind a forwarded/NAT port. */
  xbdmPort?: number;
  xboxName: string;
  xbePath: string;
  xbeRemotePath: string;
  deploy: boolean;
  rebootBeforeLaunch: boolean;
  stopOnEntry: boolean;
  sdkPath: string;
  useXbdmBridge: boolean;
  bridgePath: string;
  symbolPaths: string[];
  mapFile: string;
  sourcePaths: string[];
  trace: boolean;
}
