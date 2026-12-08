// Fake 5849 debug monitor for tests: TCP server speaking the XBDM wire
// framing the client expects (201 greeting, 200/202/203/204 responses,
// notification lines on the second connection). Memory is a flat buffer
// based at 0x00010000; contexts are canned per-thread register sets.

import * as net from 'net';

export interface MockKit {
  port: number;
  memory: Buffer;
  memoryBase: number;
  breakpoints: Set<number>;
  commands: string[];
  pushNotification(line: string): void;
  close(): Promise<void>;
}

const MEMORY_BASE = 0x00010000;
const MEMORY_SIZE = 0x10000;

export async function startMockKit(): Promise<MockKit> {
  const memory = Buffer.alloc(MEMORY_SIZE);
  // Frame chain (buffer index = address - MEMORY_BASE):
  // frame0 ebp = base+0x1000: [ebp]=base+0x1100, [ebp+4]=0x00012004
  // frame1 ebp = base+0x1100: [ebp]=0 (end),     [ebp+4]=0x00013008
  const ebp0 = MEMORY_BASE + 0x1000;
  const ebp1 = MEMORY_BASE + 0x1100;
  memory.writeUInt32LE(ebp1, ebp0 - MEMORY_BASE);
  memory.writeUInt32LE(0x00012004, ebp0 - MEMORY_BASE + 4);
  memory.writeUInt32LE(0, ebp1 - MEMORY_BASE);
  memory.writeUInt32LE(0x00013008, ebp1 - MEMORY_BASE + 4);
  // Known dword for watch-expression tests: g_frameCount at base+0x2000.
  memory.writeUInt32LE(1234, 0x2000);

  const breakpoints = new Set<number>();
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  let notifySocket: net.Socket | undefined;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('201- connected\r\n');
    let buffer = Buffer.alloc(0);
    let pendingBinary = 0;
    let pendingWriteAddr = 0;
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (pendingBinary > 0) {
          if (buffer.length < pendingBinary) {
            return;
          }
          buffer.subarray(0, pendingBinary).copy(memory, pendingWriteAddr - MEMORY_BASE);
          buffer = buffer.subarray(pendingBinary);
          pendingBinary = 0;
          socket.write('200- OK\r\n');
          continue;
        }
        const idx = buffer.indexOf(0x0a);
        if (idx < 0) {
          return;
        }
        const line = buffer.subarray(0, idx).toString('latin1').replace(/\r$/, '');
        buffer = buffer.subarray(idx + 1);
        commands.push(line);
        const reply = handleCommand(line);
        if (line.startsWith('setmem')) {
          pendingWriteAddr = parseInt(/addr=(0x[0-9a-f]+)/i.exec(line)![1], 16);
        }
        if (reply.binary) {
          socket.write(`203- binary response follows\r\n`);
          socket.write(reply.binary);
        } else if (reply.multiline) {
          socket.write('202- multiline response follows\r\n');
          for (const l of reply.multiline) {
            socket.write(l + '\r\n');
          }
          socket.write('.\r\n');
        } else if (reply.sendBinaryThenOk !== undefined) {
          pendingBinary = reply.sendBinaryThenOk;
          socket.write('204- send binary data\r\n');
        } else {
          socket.write(`200- ${reply.text ?? 'OK'}\r\n`);
        }
        if (line === 'debugger') {
          notifySocket = socket;
        }
      }
    });
  });

  function handleCommand(line: string): { text?: string; multiline?: string[]; binary?: Buffer; sendBinaryThenOk?: number } {
    if (line === 'threads') {
      return { multiline: ['thread=0x2a', 'thread=0x2b name="audio"'] };
    }
    if (line.startsWith('getcontext')) {
      return {
        multiline: [
          'eip=0x00011000 esp=0x0001f000 ebp=0x00011000 eax=0x0000002a ebx=0x00000001 ecx=0x00000002 edx=0x00000003 esi=0x00000004 edi=0x00000005 eflags=0x00000202',
        ],
      };
    }
    if (line.startsWith('getmem')) {
      const addr = parseInt(/addr=(0x[0-9a-f]+)/i.exec(line)![1], 16);
      const len = parseInt(/length=(0x[0-9a-f]+)/i.exec(line)![1], 16);
      const start = addr - MEMORY_BASE;
      return { binary: Buffer.from(memory.subarray(start, start + len)) };
    }
    if (line.startsWith('setmem')) {
      const len = parseInt(/length=(0x[0-9a-f]+)/i.exec(line)![1], 16);
      return { sendBinaryThenOk: len };
    }
    if (line.startsWith('break addr=')) {
      breakpoints.add(parseInt(line.slice('break addr='.length), 16));
      return {};
    }
    if (line.startsWith('break clear=')) {
      breakpoints.delete(parseInt(line.slice('break clear='.length), 16));
      return {};
    }
    if (line === 'mods') {
      return { multiline: ['name="default.xbe" base=0x00010000 size=0x00040000 timestamp=0x3f000000'] };
    }
    return {};
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;

  return {
    port,
    memory,
    memoryBase: MEMORY_BASE,
    breakpoints,
    commands,
    pushNotification(line: string) {
      notifySocket?.write(line + '\r\n');
    },
    async close() {
      for (const s of sockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
