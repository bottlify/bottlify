/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * exit-vectors - why a region left for the host, beside its kind (`Exit` of `module.js`): what the
 * emitter writes and the runtime reads, which on a thread that emits nothing loads no emitter.
 */

/**
 * The vector of an untranslated exit that goes back to the host rather than
 * through the epilogue's hash probe (`transfer` probes only a bare
 * untranslated code).
 */
export const HELD = 1;

/**
 * The vector of an untranslated exit a region compiled for the wide precision
 * controls (`wide`) takes when it finds single precision set: back to the
 * host, which runs the instruction and has the runtime translate with the
 * rounding from then on.
 */
export const PRECISION = 2;

/**
 * The vector of an untranslated exit before a call the region would have made
 * as the operation it is (`crt.js`) and leaves to be made as it was: back to
 * the host, which runs the call. Through the hash it would find the call's own
 * block, were that an entry, and leave again for ever - so a block beginning at
 * such a call had no entry, and code a call returns to that begins `call
 * _ftol2_sse` (a float's result made an integer) ran interpreted on every return.
 */
export const MADE = 5;

/**
 * The vector of an untranslated exit before an instruction whose rare case the
 * region leaves to the interpreter - a jump or a call at 64 bits whose target
 * lies past 4 GiB, a quadword made a float under a rounding control other than
 * nearest: back to the host, which runs the instruction. Bare, the exit made a
 * block that begins with such an instruction no entry (through the hash it
 * would find itself), and every import thunk of a 64-bit program, `jmp
 * [rip+slot]`, ran interpreted.
 */
export const RARE = 6;

/** Frame assumptions are used only by the one-memory layouts. */
export const STACK_FRAME_MISS = 7;
/**
 * Below `FAR`, as every vector but a far exit's: at 0x107 a space read it as a far
 * exit to its block 0xff, and a region's RIP went there.
 */
export const FIXED_FRAME_MISS = 8;

/**
 * The vector of an untranslated exit to a target in another 4 GiB block of a
 * space (`spaceLayout`), the instruction done - a return, a jump or a
 * call from the image's code into the system's below 4 GiB, or back: `FAR`
 * plus the target's high half, which the region's RIP (its low half, the
 * block's high one) cannot say: the last vector, so any of an untranslated
 * exit from `FAR` on is one. The runtime puts it back into RIP, and the host
 * enters the other block's runtime there.
 */
export const FAR = 9;

/**
 * The vector of an untranslated exit a region takes at its entry when the
 * machine's stack is not in the shape the entered block was compiled for:
 * back to the host, as `HELD` and `PRECISION` (`memory.js`) go, whose
 * interpreter runs the block and raises its stack fault; the runtime counts
 * it against the region.
 */
export const SHAPE = 3;

/**
 * The vector of an untranslated exit a region compiled for single precision
 * with its arithmetic in floats (`floats`) takes before an operation whose
 * float result is not the 24-bit one the processor makes: past a float's
 * range, where the processor keeps its wider exponent, below its smallest
 * normal from a product or a quotient, or a NaN. The host's interpreter runs
 * it; the runtime counts it against the region, and one that keeps leaving is
 * translated again rounding every result from a double.
 */
export const RANGE = 4;

/** What the trap import answers when the turn is to end there. */
export const TRAP_END_TURN = 2;
