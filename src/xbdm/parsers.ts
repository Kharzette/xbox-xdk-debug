// Parsers for XBDM text responses. Kept pure (no sockets) so they can be
// unit-tested against captured 5849 output.

import { XboxModule, XboxThread, ModuleSection, ThreadContext, makeContext } from './types';

export function parseNumber(text: string): number | undefined {
  const t = text.trim();
  if (/^0x[0-9a-f]+$/i.test(t)) {
    return parseInt(t, 16);
  }
  if (/^-?\d+$/.test(t)) {
    return parseInt(t, 10);
  }
  return undefined;
}

/** Parse "key=value key=value" or one "key=value" per line into a map. */
export function parseKeyValues(body: string): Map<string, string> {
  const out = new Map<string, string>();
  const tokens = body.replace(/\r/g, '').split(/[\s]+/).filter(Boolean);
  // Re-join quoted values that contain spaces (e.g. name="my title.xbe").
  const merged: string[] = [];
  for (const tok of tokens) {
    const prev = merged[merged.length - 1];
    if (prev && (prev.match(/"/g) || []).length % 2 === 1) {
      merged[merged.length - 1] = prev + ' ' + tok;
    } else {
      merged.push(tok);
    }
  }
  for (const tok of merged) {
    const eq = tok.indexOf('=');
    if (eq > 0) {
      const key = tok.slice(0, eq).toLowerCase();
      let value = tok.slice(eq + 1);
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        value = value.slice(1, -1);
      }
      out.set(key, value);
    }
  }
  return out;
}

export function parseThreads(body: string): XboxThread[] {
  const threads: XboxThread[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === '.') {
      continue;
    }
    const kv = parseKeyValues(line);
    const idText = kv.get('thread') ?? kv.get('id') ?? line.split(/\s+/)[0];
    const id = idText !== undefined ? parseNumber(idText) : undefined;
    if (id === undefined) {
      continue;
    }
    threads.push({
      id,
      rawId: idText,
      name: kv.get('name'),
      suspended: kv.get('suspend') === '1' || kv.get('suspended') === '1',
    });
  }
  return threads;
}

export function parseModules(body: string): XboxModule[] {
  const modules: XboxModule[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === '.') {
      continue;
    }
    const kv = parseKeyValues(line);
    const base = parseNumber(kv.get('base') ?? kv.get('baseaddr') ?? '');
    if (base === undefined) {
      continue;
    }
    modules.push({
      name: kv.get('name') ?? 'unknown',
      baseAddress: base,
      size: parseNumber(kv.get('size') ?? '') ?? 0,
      timestamp: parseNumber(kv.get('timestamp') ?? kv.get('time') ?? ''),
      checksum: parseNumber(kv.get('checksum') ?? ''),
    });
  }
  return modules;
}

export function parseModuleSections(body: string): ModuleSection[] {
  const sections: ModuleSection[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === '.') {
      continue;
    }
    const kv = parseKeyValues(line);
    const base = parseNumber(kv.get('base') ?? kv.get('baseaddr') ?? '');
    if (base === undefined) {
      continue;
    }
    sections.push({
      name: kv.get('name') ?? kv.get('section') ?? '',
      baseAddress: base,
      size: parseNumber(kv.get('size') ?? '') ?? 0,
    });
  }
  return sections;
}

const CONTEXT_ALIASES: Record<string, string> = {
  eip: 'eip',
  esp: 'esp',
  ebp: 'ebp',
  eax: 'eax',
  ebx: 'ebx',
  ecx: 'ecx',
  edx: 'edx',
  esi: 'esi',
  edi: 'edi',
  eflags: 'eflags',
  flags: 'eflags',
  cs: 'cs',
  ds: 'ds',
  es: 'es',
  fs: 'fs',
  gs: 'gs',
  ss: 'ss',
};

export function parseContext(threadId: number, body: string): ThreadContext {
  const kv = parseKeyValues(body);
  const registers = new Map<string, number>();
  for (const [key, value] of kv) {
    const num = parseNumber(value);
    if (num === undefined) {
      continue;
    }
    const canonical = CONTEXT_ALIASES[key] ?? key;
    registers.set(canonical, num);
  }
  return makeContext(threadId, registers);
}

/** Format registers back into a setcontext field string. */
export function formatContextFields(registers: Map<string, number>, only?: string[]): string {
  const parts: string[] = [];
  for (const [key, value] of registers) {
    if (only && !only.includes(key)) {
      continue;
    }
    parts.push(`${key}=0x${(value >>> 0).toString(16)}`);
  }
  return parts.join(' ');
}

/** Parse one notification line from the debugger (async) channel. */
export function parseNotification(line: string): import('./types').XbdmNotification | undefined {
  const text = line.trim();
  if (!text) {
    return undefined;
  }
  const kv = parseKeyValues(text);
  const threadText = kv.get('thread');
  const threadId = threadText !== undefined ? parseNumber(threadText) : undefined;
  const lower = text.toLowerCase();

  if (lower.includes('stopped') || lower.includes('breakpoint') || lower.includes('single step') || lower.includes('exception')) {
    if (threadId === undefined) {
      return undefined;
    }
    let reason: import('./types').StopReasonKind = 'unknown';
    if (lower.includes('breakpoint')) {
      reason = 'breakpoint';
    } else if (lower.includes('single step') || lower.includes('step')) {
      reason = 'step';
    } else if (lower.includes('exception')) {
      reason = 'exception';
    } else if (lower.includes('entry')) {
      reason = 'entry';
    }
    const addrText = kv.get('addr') ?? kv.get('address');
    return {
      kind: 'stopped',
      threadId,
      reason,
      address: addrText !== undefined ? parseNumber(addrText) : undefined,
      exceptionCode: (() => {
        const c = kv.get('code') ?? kv.get('exception');
        return c !== undefined ? parseNumber(c) : undefined;
      })(),
      text,
    };
  }
  if ((lower.includes('create') && lower.includes('thread')) || lower.includes('thread created')) {
    if (threadId === undefined) {
      return undefined;
    }
    return { kind: 'thread', threadId, event: 'created', text };
  }
  if ((lower.includes('exit') && lower.includes('thread')) || lower.includes('thread exited')) {
    if (threadId === undefined) {
      return undefined;
    }
    return { kind: 'thread', threadId, event: 'exited', text };
  }
  if (lower.includes('mod') && (lower.includes('load') || lower.includes('unload'))) {
    const baseText = kv.get('base');
    return {
      kind: 'module',
      event: lower.includes('unload') ? 'unloaded' : 'loaded',
      name: kv.get('name'),
      baseAddress: baseText !== undefined ? parseNumber(baseText) : undefined,
      text,
    };
  }
  return undefined;
}
