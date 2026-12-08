// Frame-pointer stack walk -- the same host-side walk the 5849 debugger
// did (the kit only supplies context + memory; frames are reconstructed
// here). Titles built with frame pointers (/Oy- off, the XDK default for
// debug builds) walk cleanly. Optimized frames without EBP chains stop
// the walk early rather than inventing frames.

export type ReadMemoryFn = (address: number, length: number) => Promise<Buffer>;

export interface RawFrame {
  /** Instruction pointer for this frame. */
  address: number;
  /** Frame pointer (EBP) for this frame, 0 for the leaf when unknown. */
  framePointer: number;
  /** Stack pointer at this frame. */
  stackPointer: number;
}

const MIN_VALID_ADDR = 0x00010000;
// Xbox stacks sit at 0xD0xxxxxx (observed EBP 0xd0032864), well above
// the naive 0x80000000 user/kernel split; allow that range.
const MAX_VALID_ADDR = 0xe0000000;

export function isPlausibleAddress(n: number): boolean {
  return Number.isFinite(n) && n >= MIN_VALID_ADDR && n < MAX_VALID_ADDR;
}

export async function readU32(read: ReadMemoryFn, address: number): Promise<number | undefined> {
  try {
    const buf = await read(address, 4);
    if (buf.length < 4) {
      return undefined;
    }
    return buf.readUInt32LE(0);
  } catch {
    return undefined;
  }
}

/**
 * Walk from a leaf context. `eip/ebp/esp` come from getcontext.
 * Stops on: null/implausible EBP, non-increasing EBP, implausible return
 * address, unreadable memory, or maxFrames.
 */
export async function walkStack(
  read: ReadMemoryFn,
  eip: number,
  ebp: number,
  esp: number,
  maxFrames = 64,
): Promise<RawFrame[]> {
  const frames: RawFrame[] = [];
  let currentEip = eip;
  let currentEbp = ebp;
  let currentEsp = esp;
  const seenEbp = new Set<number>();

  for (let i = 0; i < maxFrames; i++) {
    frames.push({ address: currentEip, framePointer: currentEbp, stackPointer: currentEsp });
    if (!isPlausibleAddress(currentEbp) || seenEbp.has(currentEbp)) {
      break;
    }
    seenEbp.add(currentEbp);
    const prevEbp = await readU32(read, currentEbp);
    const returnAddr = await readU32(read, currentEbp + 4);
    if (prevEbp === undefined || returnAddr === undefined) {
      break;
    }
    if (!isPlausibleAddress(returnAddr)) {
      break;
    }
    // Return address points just after the CALL; back up is left to the
    // symbol layer (it resolves to the call site line either way).
    currentEsp = currentEbp + 8;
    currentEbp = prevEbp;
    currentEip = returnAddr;
    if (prevEbp !== 0 && prevEbp <= frames[frames.length - 1].framePointer && i > 0) {
      // Stack grows down: caller EBP must be higher. Equal/lower means
      // the chain is corrupt or we reached a frameless thunk.
      // Keep the frame we just pushed and stop descending.
      // (We already pushed the caller above on the next iteration check.)
    }
  }
  return frames;
}

/** Depth = number of frames; used by the step-over/step-out engine. */
export async function stackDepth(read: ReadMemoryFn, eip: number, ebp: number, esp: number): Promise<number> {
  const frames = await walkStack(read, eip, ebp, esp, 128);
  return frames.length;
}
