// Every XBDM wire verb lives in this one file.
//
// These are the text commands the 5849 debug monitor accepts on TCP 731 --
// the same commands xboxdbg.dll sends for its Dm* calls. If a command is ever
// rejected by a real kit, this is the single place to adjust it; turn on
// "trace" in launch.json and the Debug Console shows the exact exchange.

export function hex(n: number): string {
  return '0x' + (n >>> 0).toString(16).padStart(8, '0');
}

export const WireCommands = {
  stopAll: () => 'stop',
  goAll: () => 'go',
  continueThread: (threadId: number) => `continue thread=${hex(threadId)}`,
  suspendThread: (threadId: number) => `suspend thread=${hex(threadId)}`,
  resumeThread: (threadId: number) => `resume thread=${hex(threadId)}`,
  setBreakpoint: (address: number) => `break addr=${hex(address)}`,
  clearBreakpoint: (address: number) => `break clear=${hex(address)}`,
  clearAllBreakpoints: () => 'clearallbreaks',
  threads: () => 'threads',
  getContext: (threadId: number, kind: 'control' | 'integer' | 'floating' | 'full' = 'full') =>
    `getcontext thread=${hex(threadId)} context=${kind}`,
  setContext: (threadId: number, fields: string) => `setcontext thread=${hex(threadId)} ${fields}`,
  getMemory: (address: number, length: number) => `getmem addr=${hex(address)} length=${hex(length)}`,
  setMemory: (address: number, length: number) => `setmem addr=${hex(address)} length=${hex(length)}`,
  modules: () => 'mods',
  moduleSections: (moduleName: string) => `modsections name="${moduleName}"`,
  xbeInfo: () => 'xbeinfo running=1',
  loadXbe: (remotePath: string) => `load name="${remotePath}"`,
  reboot: () => 'reboot',
  debuggerChannel: () => 'debugger',
  bye: () => 'bye',
};
