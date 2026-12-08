// Direct XBDM wire client: TCP 731 to the debug monitor on the kit.
// This is the same protocol xboxdbg.dll speaks; using it directly keeps the
// adapter working on any host that can route to the kit, while the native
// bridge (bridgeClient.ts) is there for hosts that want the real dll.

import * as net from 'net';
import { EventEmitter } from 'events';
import { WireCommands } from './wireCommands';
import { parseContext, parseModules, parseModuleSections, parseNotification, parseThreads, formatContextFields } from './parsers';
import { XboxModule, XboxThread, ModuleSection, ThreadContext, XbdmNotification } from './types';

export const XBDM_PORT = 731;

export class XbdmError extends Error {
  constructor(public readonly code: number, message: string) {
    super(`XBDM ${code}: ${message}`);
    this.name = 'XbdmError';
  }
}

interface XbdmResponse {
  code: number;
  text: string;
  /** Multiline body (status 202) joined with \n, terminator removed. */
  body?: string;
  /** Binary payload (status 203). */
  binary?: Buffer;
}

export interface IXbdmTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  stopAll(): Promise<void>;
  goAll(): Promise<void>;
  continueThread(threadId: number): Promise<void>;
  suspendThread(threadId: number): Promise<void>;
  resumeThread(threadId: number): Promise<void>;
  setBreakpoint(address: number): Promise<void>;
  clearBreakpoint(address: number): Promise<void>;
  clearAllBreakpoints(): Promise<void>;
  getThreads(): Promise<XboxThread[]>;
  getContext(threadId: number): Promise<ThreadContext>;
  setContextFields(threadId: number, fields: Map<string, number>): Promise<void>;
  readMemory(address: number, length: number): Promise<Buffer>;
  writeMemory(address: number, data: Buffer): Promise<void>;
  getModules(): Promise<XboxModule[]>;
  getModuleSections(moduleName: string): Promise<ModuleSection[]>;
  loadXbe(remotePath: string, stopOnEntry?: boolean): Promise<void>;
  onNotification(handler: (n: XbdmNotification) => void): void;
}

export class WireClient extends EventEmitter implements IXbdmTransport {
  private cmdSocket?: net.Socket;
  private notifySocket?: net.Socket;
  private cmdBuffer = Buffer.alloc(0);
  private cmdWaiters: Array<{ resolve: (line: string) => void; reject: (e: Error) => void }> = [];
  private byteWaiters: Array<{ count: number; resolve: (b: Buffer) => void; reject: (e: Error) => void }> = [];
  private notifyBuffer = '';
  private queue: Promise<unknown> = Promise.resolve();
  private handlers: Array<(n: XbdmNotification) => void> = [];

  constructor(
    private readonly host: string,
    private readonly port: number = XBDM_PORT,
    private readonly trace?: (line: string) => void,
    private readonly timeoutMs: number = 10000,
  ) {
    super();
  }

  onNotification(handler: (n: XbdmNotification) => void): void {
    this.handlers.push(handler);
  }

  async connect(): Promise<void> {
    this.cmdSocket = await this.openSocket(true);
    // Consume the 201 greeting. A '-' after the code does not by itself
    // start a multiline body (only 202 does), so just take the one line.
    const greeting = await this.readLineWithTimeout();
    this.log(`<- ${greeting}`);
    this.notifySocket = await this.openSocket(false);
    this.notifySocket.on('data', (chunk: Buffer) => this.onNotifyData(chunk));
    this.notifySocket.write(WireCommands.debuggerChannel() + '\r\n');
  }

  async disconnect(): Promise<void> {
    try {
      await this.sendCommand(WireCommands.bye()).catch(() => undefined);
    } finally {
      this.cmdSocket?.destroy();
      this.notifySocket?.destroy();
      this.cmdSocket = undefined;
      this.notifySocket = undefined;
    }
  }

  // ---- execution control -------------------------------------------------

  async stopAll(): Promise<void> {
    await this.sendCommand(WireCommands.stopAll());
  }

  async goAll(): Promise<void> {
    await this.sendCommand(WireCommands.goAll());
  }

  async continueThread(threadId: number): Promise<void> {
    await this.sendCommand(WireCommands.continueThread(threadId)).catch(async (e) => {
      if (e instanceof XbdmError) {
        await this.sendCommand(WireCommands.goAll());
      } else {
        throw e;
      }
    });
  }

  async suspendThread(threadId: number): Promise<void> {
    await this.sendCommand(WireCommands.suspendThread(threadId));
  }

  async resumeThread(threadId: number): Promise<void> {
    await this.sendCommand(WireCommands.resumeThread(threadId));
  }

  // ---- breakpoints ---------------------------------------------------------

  async setBreakpoint(address: number): Promise<void> {
    await this.sendCommand(WireCommands.setBreakpoint(address));
  }

  async clearBreakpoint(address: number): Promise<void> {
    await this.sendCommand(WireCommands.clearBreakpoint(address));
  }

  async clearAllBreakpoints(): Promise<void> {
    await this.sendCommand(WireCommands.clearAllBreakpoints());
  }

  // ---- state queries -------------------------------------------------------

  async getThreads(): Promise<XboxThread[]> {
    const res = await this.sendCommand(WireCommands.threads());
    return parseThreads(res.body ?? res.text);
  }

  async getContext(threadId: number): Promise<ThreadContext> {
    const res = await this.sendCommand(WireCommands.getContext(threadId, 'full'));
    return parseContext(threadId, res.body ?? res.text);
  }

  async setContextFields(threadId: number, fields: Map<string, number>): Promise<void> {
    const fieldText = formatContextFields(fields);
    await this.sendCommand(WireCommands.setContext(threadId, fieldText));
  }

  async readMemory(address: number, length: number): Promise<Buffer> {
    const res = await this.sendCommandExpectBinary(WireCommands.getMemory(address, length), length);
    if (res.binary) {
      return res.binary;
    }
    // Fallback: some monitors answer with hex text lines.
    const hexText = (res.body ?? res.text).replace(/[^0-9a-f]/gi, '');
    return Buffer.from(hexText, 'hex').subarray(0, length);
  }

  async writeMemory(address: number, data: Buffer): Promise<void> {
    const res = await this.sendCommand(WireCommands.setMemory(address, data.length));
    if (res.code === 204 && this.cmdSocket) {
      this.cmdSocket.write(data);
      const ack = await this.readResponse(0);
      if (ack.code >= 400) {
        throw new XbdmError(ack.code, ack.text);
      }
      return;
    }
    if (res.code >= 400) {
      throw new XbdmError(res.code, res.text);
    }
  }

  async getModules(): Promise<XboxModule[]> {
    const res = await this.sendCommand(WireCommands.modules());
    return parseModules(res.body ?? res.text);
  }

  async getModuleSections(moduleName: string): Promise<ModuleSection[]> {
    const res = await this.sendCommand(WireCommands.moduleSections(moduleName));
    return parseModuleSections(res.body ?? res.text);
  }

  async loadXbe(remotePath: string): Promise<void> {
    await this.sendCommand(WireCommands.loadXbe(remotePath));
  }

  // ---- plumbing ------------------------------------------------------------

  private log(line: string): void {
    this.trace?.(line);
  }

  private openSocket(isCommandChannel: boolean): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      const onError = (e: Error) => reject(e);
      socket.once('error', onError);
      socket.once('connect', () => {
        socket.removeListener('error', onError);
        socket.on('error', (e) => this.emit('error', e));
        if (isCommandChannel) {
          socket.on('data', (chunk: Buffer) => this.onCmdData(chunk));
        }
        resolve(socket);
      });
    });
  }

  private onNotifyData(chunk: Buffer): void {
    this.notifyBuffer += chunk.toString('latin1');
    let idx: number;
    while ((idx = this.notifyBuffer.indexOf('\n')) >= 0) {
      const line = this.notifyBuffer.slice(0, idx).replace(/\r$/, '');
      this.notifyBuffer = this.notifyBuffer.slice(idx + 1);
      this.log(`<- [notify] ${line}`);
      const parsed = parseNotification(line);
      if (parsed) {
        for (const h of this.handlers) {
          h(parsed);
        }
      }
    }
  }

  private onCmdData(chunk: Buffer): void {
    this.cmdBuffer = Buffer.concat([this.cmdBuffer, chunk]);
    this.pumpCmdBuffer();
  }

  private pumpCmdBuffer(): void {
    // Satisfy byte waiters first (binary payloads may contain \n bytes).
    while (this.byteWaiters.length > 0 && this.cmdBuffer.length >= this.byteWaiters[0].count) {
      const w = this.byteWaiters.shift()!;
      const data = this.cmdBuffer.subarray(0, w.count);
      this.cmdBuffer = this.cmdBuffer.subarray(w.count);
      w.resolve(Buffer.from(data));
    }
    if (this.byteWaiters.length > 0) {
      return;
    }
    let idx: number;
    while (this.cmdWaiters.length > 0 && (idx = this.cmdBuffer.indexOf(0x0a)) >= 0) {
      const lineBytes = this.cmdBuffer.subarray(0, idx);
      this.cmdBuffer = this.cmdBuffer.subarray(idx + 1);
      const line = lineBytes.toString('latin1').replace(/\r$/, '');
      const w = this.cmdWaiters.shift()!;
      w.resolve(line);
    }
  }

  private readLine(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.cmdWaiters.push({ resolve, reject });
      this.pumpCmdBuffer();
    });
  }

  private readLineWithTimeout(): Promise<string> {
    return Promise.race([
      this.readLine(),
      new Promise<string>((_resolve, reject) =>
        setTimeout(() => reject(new Error(`Timed out waiting for the debug kit at ${this.host}:${this.port}`)), this.timeoutMs),
      ),
    ]);
  }

  private readBytes(count: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.byteWaiters.push({ count, resolve, reject });
      this.pumpCmdBuffer();
    });
  }

  private async drainMultiline(firstLineAlreadyRead?: string): Promise<string[]> {
    const lines: string[] = [];
    if (firstLineAlreadyRead !== undefined) {
      lines.push(firstLineAlreadyRead);
    }
    for (;;) {
      const line = await this.readLineWithTimeout();
      if (line === '.') {
        break;
      }
      lines.push(line);
    }
    return lines;
  }

  private async readResponse(binaryLength: number): Promise<XbdmResponse> {
    const first = await this.readLineWithTimeout();
    this.log(`<- ${first}`);
    const match = /^(\d{3})([ -])(.*)$/.exec(first);
    if (!match) {
      throw new Error(`Unexpected XBDM response: ${first}`);
    }
    const code = parseInt(match[1], 10);
    const text = match[3];
    if (code >= 400) {
      throw new XbdmError(code, text);
    }
    if (code === 202) {
      const bodyLines = await this.drainMultiline();
      return { code, text, body: bodyLines.join('\n') };
    }
    if (code === 203) {
      const binary = await this.readBytes(binaryLength);
      return { code, text, binary };
    }
    return { code, text };
  }

  private sendCommand(command: string): Promise<XbdmResponse> {
    return this.enqueue(() => this.sendCommandNow(command, 0));
  }

  private sendCommandExpectBinary(command: string, binaryLength: number): Promise<XbdmResponse> {
    return this.enqueue(() => this.sendCommandNow(command, binaryLength));
  }

  private async sendCommandNow(command: string, binaryLength: number): Promise<XbdmResponse> {
    if (!this.cmdSocket) {
      throw new Error('Not connected to the debug kit. Start a launch session first.');
    }
    this.log(`-> ${command}`);
    this.cmdSocket.write(command + '\r\n');
    return this.readResponse(binaryLength);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
