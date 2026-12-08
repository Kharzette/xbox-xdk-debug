// Tests run against a fake 5849 debug monitor (mockXbdmServer) plus the
// pure parsers/planners. No real kit or SDK is needed:
//   npm test

import { test } from 'node:test';
import * as assert from 'node:assert';
import { WireClient } from '../src/xbdm/wireClient';
import { parseThreads, parseModules, parseContext, parseNotification } from '../src/xbdm/parsers';
import { parseMapFile } from '../src/symbols/mapFile';
import { MapSymbolProvider } from '../src/symbols/symbolProvider';
import { walkStack } from '../src/debug/stackWalk';
import { planStepOver, planStepOut, shouldStopStepping, withTrapFlag } from '../src/debug/stepEngine';
import { evaluateExpression } from '../src/debug/exprEval';
import { formatHexDump, parseHexBytes, parseAddressInput } from '../src/views/memoryFormat';
import { BreakpointManager } from '../src/debug/breakpointManager';
import { startMockKit } from './mockXbdmServer';
import { splitRemoteXbePath } from '../src/xbdm/bridgeClient';
import { SectionTranslator } from '../src/symbols/peFile';
import { baseNameAny, resolveSourcePath } from '../src/debug/sourceResolve';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

test('parsers: threads, modules, context, notifications', () => {
  const threads = parseThreads('thread=0x2a\nthread=0x2b name="audio"');
  assert.equal(threads.length, 2);
  assert.equal(threads[0].id, 0x2a);
  assert.equal(threads[1].name, 'audio');

  const mods = parseModules('name="default.xbe" base=0x00010000 size=0x00040000');
  assert.equal(mods[0].baseAddress, 0x10000);
  assert.equal(mods[0].size, 0x40000);

  const ctx = parseContext(0x2a, 'eip=0x00011000 esp=0x0001f000 ebp=0x00011000 eax=0x2a eflags=0x202');
  assert.equal(ctx.get('eip'), 0x11000);
  assert.equal(ctx.get('eax'), 0x2a);

  const stop = parseNotification('execution stopped thread=0x2a addr=0x00011000 breakpoint');
  assert.equal(stop?.kind, 'stopped');
  if (stop?.kind === 'stopped') {
    assert.equal(stop.threadId, 0x2a);
    assert.equal(stop.reason, 'breakpoint');
  }
});

const SAMPLE_MAP = `
 Preferred load address is 00010000

 Address         Publics by Value              Rva+Base               Lib:Object

 0001:00000000       _main                      00010000 f   main.obj
 0001:00000200       _UpdateGame                00010200 f   game.obj
 0001:00002000       _g_frameCount              00012000 f   game.obj

Line numbers for main.cpp(main.obj) segment .text

    10 0001:00000000    11 0001:00000010    12 0001:00000020
`;

test('map symbols: functions, lines, rebasing', () => {
  const provider = new MapSymbolProvider(parseMapFile(SAMPLE_MAP));
  provider.setModuleBase('default.xbe', 0x00010000);
  assert.equal(provider.addressOfFunction('main'), 0x10000);
  assert.equal(provider.functionAt(0x10210)?.name, 'UpdateGame');
  assert.equal(provider.addressOfLine('main.cpp', 11), 0x10010);
  assert.equal(provider.addressOfSymbol('g_frameCount'), 0x12000);
  // Rebased to a different load address, lookups follow.
  provider.setModuleBase('default.xbe', 0x00020000);
  assert.equal(provider.addressOfFunction('UpdateGame'), 0x20200);
});

test('map lines: segment delta puts line addresses in .text, not at image base', () => {
  // Realistic XBE layout: .text publics sit at segment offsets from
  // 0x1000, their Rva+Base is preferredBase + that offset's RVA.
  const mapText = `
 Preferred load address is 00010000

 Address         Publics by Value              Rva+Base               Lib:Object

 0001:00001000       _main                      00011000 f   main.obj
 0001:00001200       _UpdateGame                00011200 f   game.obj

Line numbers for main.cpp(main.obj) segment .text

    10 0001:00001000    11 0001:00001010
`;
  const provider = new MapSymbolProvider(parseMapFile(mapText));
  provider.setModuleBase('default.xbe', 0x00010000);
  assert.equal(provider.addressOfLine('main.cpp', 10), 0x11000);
  assert.equal(provider.addressOfLine('main.cpp', 11), 0x11010);
  assert.equal(provider.lineAt(0x11010)?.line, 11);
});

test('real GrogTest.map excerpt: preferred 0x400000 rebased to kit base 0x10c40, no lines', () => {
  // Excerpted from the project's actual Debug/GrogTest.map (VS2003 era):
  // .text is segment 0002, publics carry Rva+Base against 0x00400000,
  // and the file has no "Line numbers for" sections at all.
  const mapText = `
 GrogTest

 Preferred load address is 00400000

 Address         Publics by Value              Rva+Base               Lib:Object

 0002:0000bdd0       _Ship_Init                 00498970 f   Ship.obj
 0002:0000c0a0       _Ship_Update               00498c40 f   Ship.obj
 0002:0000c340       _Ship_UpdateUI             00498ee0 f   Ship.obj
`;
  const provider = new MapSymbolProvider(parseMapFile(mapText));
  assert.equal(provider.lineCount, 0);
  provider.setModuleBase('GrogTest.exe', 0x00010c40);
  // 0x00498c40 linked, kit base 0x10c40 vs preferred 0x400000.
  assert.equal(provider.addressOfFunction('Ship_Update'), 0xa9880);
  assert.equal(provider.functionAt(0xa9880)?.name, 'Ship_Update');
  assert.equal(provider.addressOfLine('Ship.c', 203), undefined);
});

test('breakpoint manager falls back to async PDB reverse lookup', async () => {
  const setCalls: number[] = [];
  const target = {
    setBreakpoint: async (a: number) => { setCalls.push(a); },
    clearBreakpoint: async (_a: number) => undefined,
  };
  const noSymbols = {
    name: 'none',
    setModuleBase: () => undefined,
    functionAt: () => undefined,
    lineAt: () => undefined,
    addressOfFunction: () => undefined,
    addressOfLine: () => undefined,
    addressOfSymbol: () => undefined,
  };
  const reverse = {
    addressOfLineAsync: async (file: string, line: number) =>
      file.endsWith('Ship.c') && line === 203 ? 0x99880 : undefined,
    addressOfFunctionAsync: async (name: string) => (name === 'Ship_Update' ? 0x99880 : undefined),
  };
  const manager = new BreakpointManager(noSymbols, reverse);
  const src = await manager.setSourceBreakpoints(target, '/mnt/code/Ship.c', [{ line: 203 }]);
  assert.equal(src[0].verified, true);
  assert.equal(src[0].address, 0x99880);
  const fn = await manager.setFunctionBreakpoints(target, ['Ship_Update']);
  assert.equal(fn[0].verified, true);
  assert.deepEqual(setCalls, [0x99880, 0x99880]);
});

test('section translator maps linked VA to runtime section space', () => {
  // GrogTest layout arithmetic: exe .text VA 0x0048cba0 (Ship_Update at
  // 0x00498c40, offset 0xc0a0 in section); XBE/runtime .text base 0x9d7e0.
  const translator = new SectionTranslator([
    { name: '.text', linkedBase: 0x0048cba0, runtimeBase: 0x0009d7e0, size: 0x47467 },
    { name: '.data', linkedBase: 0x005d58e0, runtimeBase: 0x001e6520, size: 0x46c34 },
  ]);
  assert.equal(translator.toRuntime(0x00498c40), 0x000a9880);
  assert.equal(translator.toLinked(0x000a9880), 0x00498c40);
  assert.equal(translator.toRuntime(0x00400000), undefined);
});

test('source resolution maps Win32 PDB paths onto host files', () => {
  assert.equal(baseNameAny('Z:\\grogtestxbox\\ship.c'), 'ship.c');
  assert.equal(baseNameAny('/mnt/code/Ship.c'), 'Ship.c');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xbox-src-'));
  const project = path.join(root, 'GrogTestXBOX');
  fs.mkdirSync(project);
  const ship = path.join(project, 'Ship.c');
  fs.writeFileSync(ship, 'int Ship;\n');
  // Recorded path is Win32, lower-cased, different root: basename search
  // in the project root must find the real file with its real casing.
  assert.equal(resolveSourcePath('Z:\\grogtestxbox\\ship.c', [project]), ship);
  assert.equal(resolveSourcePath('ship.c', [project]), ship);
  // Unknown files pass through unchanged.
  assert.equal(resolveSourcePath('Z:\\elsewhere\\nope.c', [project]), 'Z:\\elsewhere\\nope.c');
  // Nested library sources are found by bounded recursive search, and
  // the recorded relative tail wins when names collide.
  const libDir = path.join(project, 'Libs', 'UtilityLib');
  fs.mkdirSync(libDir, { recursive: true });
  const physics = path.join(libDir, 'Physics.c');
  fs.writeFileSync(physics, 'void Physics(void){}\n');
  assert.equal(resolveSourcePath('Z:\\grogtestxbox\\libs\\utilitylib\\physics.c', [project]), physics);
  // Empty or unknown names must never "resolve" to a root directory.
  assert.equal(resolveSourcePath('', [project]), '');
  assert.equal(resolveSourcePath('Z:\\elsewhere\\nope.c', [project]), 'Z:\\elsewhere\\nope.c');
});

test('stack walk follows the EBP chain and stops at a null frame', async () => {
  const kit = await startMockKit();
  const client = new WireClient('127.0.0.1', kit.port);
  await client.connect();
  try {
    const frames = await walkStack((a, l) => client.readMemory(a, l), 0x11000, 0x11000, 0x1f000);
    assert.ok(frames.length >= 2, `expected >=2 frames, got ${frames.length}`);
    assert.equal(frames[0].address, 0x11000);
    assert.equal(frames[1].address, 0x12004);
  } finally {
    await client.disconnect();
    await kit.close();
  }
});

test('wire client: threads, breakpoints, memory round-trip, notifications', async () => {
  const kit = await startMockKit();
  const client = new WireClient('127.0.0.1', kit.port);
  const notifications: string[] = [];
  client.onNotification((n) => notifications.push(n.kind));
  await client.connect();
  try {
    const threads = await client.getThreads();
    assert.deepEqual(threads.map((t) => t.id), [0x2a, 0x2b]);

    await client.setBreakpoint(0x10200);
    assert.ok(kit.breakpoints.has(0x10200));
    await client.clearBreakpoint(0x10200);
    assert.ok(!kit.breakpoints.has(0x10200));

    const before = await client.readMemory(0x12000, 4);
    assert.equal(before.readUInt32LE(0), 1234);
    await client.writeMemory(0x12000, Buffer.from([0xef, 0xbe, 0x00, 0x00]));
    const after = await client.readMemory(0x12000, 4);
    assert.equal(after.readUInt32LE(0), 0xbeef);

    const mods = await client.getModules();
    assert.equal(mods[0].name, 'default.xbe');

    kit.pushNotification('execution stopped thread=0x2a addr=0x00011000 breakpoint');
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(notifications, ['stopped']);
  } finally {
    await client.disconnect();
    await kit.close();
  }
});

test('step engine: call fast path, trap flag, stop conditions', () => {
  const callBytes = Buffer.from([0xe8, 0x10, 0x00, 0x00, 0x00, 0x90]);
  assert.deepEqual(planStepOver(0x11000, callBytes), { kind: 'tempBreakpoint', address: 0x11005 });
  assert.deepEqual(planStepOver(0x11000, Buffer.from([0x90, 0x90])), { kind: 'singleStepLoop' });
  assert.deepEqual(planStepOut(0x12004), { kind: 'tempBreakpoint', address: 0x12004 });
  assert.equal(planStepOut(undefined).kind, 'singleStepLoop');
  assert.equal(withTrapFlag(0x202), 0x302);
  assert.equal(shouldStopStepping({ startLine: 10, currentLine: 11, startDepth: 2, currentDepth: 2, mode: 'over' }), true);
  assert.equal(shouldStopStepping({ startLine: 10, currentLine: 10, startDepth: 2, currentDepth: 3, mode: 'over' }), false);
  assert.equal(shouldStopStepping({ startLine: 10, currentLine: 10, startDepth: 2, currentDepth: 1, mode: 'out' }), true);
});

test('watch expressions: registers, globals, deref, arithmetic', async () => {
  const kit = await startMockKit();
  const client = new WireClient('127.0.0.1', kit.port);
  await client.connect();
  try {
    const provider = new MapSymbolProvider(parseMapFile(SAMPLE_MAP));
    provider.setModuleBase('default.xbe', 0x10000);
    const ctx = {
      registers: new Map([['eax', 42]]),
      resolveSymbol: (name: string) => provider.addressOfSymbol(name),
      readMemory: (a: number, l: number) => client.readMemory(a, l),
    };
    assert.equal((await evaluateExpression('$eax', ctx)).value, 42);
    assert.equal((await evaluateExpression('g_frameCount', ctx)).value, 1234);
    assert.equal((await evaluateExpression('*(int*)0x00012000', ctx)).value, 1234);
    assert.equal((await evaluateExpression('g_frameCount + 1', ctx)).value, 1235);
    await assert.rejects(() => evaluateExpression('no_such_symbol', ctx), /Unknown identifier/);
  } finally {
    await client.disconnect();
    await kit.close();
  }
});

test('breakpoint manager: pending until symbols resolve, then applied', async () => {
  const setCalls: number[] = [];
  const target = {
    setBreakpoint: async (a: number) => { setCalls.push(a); },
    clearBreakpoint: async (_a: number) => undefined,
  };
  const provider = new MapSymbolProvider(parseMapFile(SAMPLE_MAP));
  const manager = new BreakpointManager(provider);
  // Module not loaded yet: base unknown, line lookup uses preferred base.
  provider.setModuleBase('default.xbe', 0x10000);
  const applied = await manager.setSourceBreakpoints(target, 'main.cpp', [{ line: 11 }]);
  assert.equal(applied[0].verified, true);
  assert.equal(applied[0].address, 0x10010);
  assert.deepEqual(setCalls, [0x10010]);
  assert.ok(manager.isBreakpointAddress(0x10010));
});

test('bridge launch splits DmSetTitle dir/title from the remote XBE path', () => {
  assert.deepEqual(splitRemoteXbePath('xe:\\default.xbe'), { dir: 'xe:\\', title: 'default.xbe' });
  assert.deepEqual(splitRemoteXbePath('xe:\\games\\foo\\default.xbe'), {
    dir: 'xe:\\games\\foo\\',
    title: 'default.xbe',
  });
  assert.deepEqual(splitRemoteXbePath('default.xbe'), { dir: 'xe:\\', title: 'default.xbe' });
});

test('memory window formatting', () => {
  const dump = formatHexDump(Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x41]), 0x10000);
  assert.match(dump, /0x00010000 {2}de ad be ef 41/);
  assert.match(dump, /\|....A\|/);
  assert.deepEqual([...parseHexBytes('DE AD be ef')], [0xde, 0xad, 0xbe, 0xef]);
  assert.equal(parseAddressInput('0x00012000'), 0x12000);
  assert.equal(parseAddressInput('g_frameCount', (n) => (n === 'g_frameCount' ? 0x12000 : undefined)), 0x12000);
  assert.throws(() => parseHexBytes('ABC'), /even number/);
});
