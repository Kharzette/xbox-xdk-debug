// Hex-dump formatting for the Memory window. Pure functions, unit-tested.

export function formatHexDump(data: Buffer, baseAddress: number, bytesPerLine = 16): string {
  const lines: string[] = [];
  for (let offset = 0; offset < data.length; offset += bytesPerLine) {
    const slice = data.subarray(offset, offset + bytesPerLine);
    const addr = '0x' + ((baseAddress + offset) >>> 0).toString(16).padStart(8, '0');
    const hexPart = [...slice].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const padded = hexPart.padEnd(bytesPerLine * 3 - 1, ' ');
    const ascii = [...slice].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${addr}  ${padded}  |${ascii}|`);
  }
  return lines.join('\n');
}

/** Parse a byte string typed in the memory window, e.g. "DE AD be ef" or "DEADBEEF". */
export function parseHexBytes(text: string): Buffer {
  const cleaned = text.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
  if (cleaned.length === 0 || cleaned.length % 2 !== 0) {
    throw new Error('Enter an even number of hex digits, e.g. DE AD BE EF');
  }
  return Buffer.from(cleaned, 'hex');
}

/** Parse an address field: 0x..., decimal, or a symbol name via resolve. */
export function parseAddressInput(text: string, resolveSymbol?: (name: string) => number | undefined): number {
  const t = text.trim();
  if (/^0x[0-9a-f]+$/i.test(t)) {
    return parseInt(t, 16);
  }
  if (/^\d+$/.test(t)) {
    return parseInt(t, 10);
  }
  if (resolveSymbol) {
    const hit = resolveSymbol(t);
    if (hit !== undefined) {
      return hit;
    }
  }
  throw new Error(`Cannot parse address '${text}'. Use 0x........, a decimal address, or a symbol name.`);
}
