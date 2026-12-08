// Source-level stepping built on the two primitives the kit really has:
// single-step (trap flag in EFLAGS) and execution breakpoints.
//
// - Step in:  one single-step (or run to the next source line).
// - Step over: fast path sets a temporary breakpoint at the instruction
//   after a CALL; otherwise single-step until the source line changes
//   without the stack getting deeper.
// - Step out: temporary breakpoint at the caller's return address;
//   otherwise single-step until the stack gets shallower.
//
// The decisions in this file are pure functions so they can be tested
// without a kit. The session drives the loop.

export const EFLAGS_TRAP = 0x00000100;

export type StepOverPlan =
  | { kind: 'tempBreakpoint'; address: number }
  | { kind: 'singleStepLoop' };

/** Length of a direct CALL rel32 (E8) at the start of `bytes`, else 0. */
export function directCallLength(bytes: Buffer): number {
  if (bytes.length >= 5 && bytes[0] === 0xe8) {
    return 5;
  }
  // CALL rel16 in 16-bit segments never appears in XBE .text. Indirect
  // calls (FF /2) have variable ModRM lengths; the loop path handles them.
  return 0;
}

export function planStepOver(eip: number, bytesAtEip: Buffer): StepOverPlan {
  const len = directCallLength(bytesAtEip);
  if (len > 0) {
    return { kind: 'tempBreakpoint', address: eip + len };
  }
  return { kind: 'singleStepLoop' };
}

export interface StepOutPlan {
  kind: 'tempBreakpoint' | 'singleStepLoop';
  address?: number;
}

/**
 * Return address of the current frame: saved at [EBP+4] when a frame
 * pointer exists. `returnAddress` is undefined when the caller could not
 * read it (frameless leaf) and the loop path must be used.
 */
export function planStepOut(returnAddress: number | undefined): StepOutPlan {
  if (returnAddress !== undefined && returnAddress >= 0x10000) {
    return { kind: 'tempBreakpoint', address: returnAddress };
  }
  return { kind: 'singleStepLoop' };
}

/** Should a single-step loop stop now? */
export function shouldStopStepping(args: {
  startLine: number | undefined;
  currentLine: number | undefined;
  startDepth: number;
  currentDepth: number;
  mode: 'in' | 'over' | 'out';
}): boolean {
  const { startLine, currentLine, startDepth, currentDepth, mode } = args;
  if (mode === 'in') {
    // Entering a call (depth grew) or returning (depth shrank) also
    // completes a step-in, even when the callee has no line info.
    return currentDepth !== startDepth || (currentLine !== undefined && currentLine !== startLine);
  }
  if (mode === 'over') {
    if (currentDepth < startDepth) {
      return true; // stepped past a return
    }
    return currentDepth === startDepth && currentLine !== undefined && currentLine !== startLine;
  }
  // out
  return currentDepth < startDepth;
}

/** Apply the trap flag for one single-step. Returns the new EFLAGS value. */
export function withTrapFlag(eflags: number): number {
  return (eflags | EFLAGS_TRAP) >>> 0;
}

export function withoutTrapFlag(eflags: number): number {
  return (eflags & ~EFLAGS_TRAP) >>> 0;
}
