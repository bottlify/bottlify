/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The debug registers of a CONTEXT at either width (CONTEXT_DEBUG_REGISTERS:
 * Dr0-Dr3, Dr6, Dr7; a quadword each at 64 bits), kept per thread as Windows
 * keeps them: what SetThreadContext, NtContinue or a handler's continued
 * context gives a thread is what its GetThreadContext and its next exception's
 * context read back, and a thread starts with all six clear - a new thread
 * does not inherit its creator's.
 *
 * Every path a context travels goes through here, as the floating-point groups
 * go through `fpu-context.js`. The values are kept, not acted on: the
 * processor here raises no breakpoint at a Dr0-Dr3 address, so a thread given
 * an enabled one is said once (a debugger, a protection testing for one, a
 * runtime's own watchpoints all set them). A single step it does raise, and
 * Dr6 says so (`noteStep`).
 */

/** Dr0-Dr3, Dr6 and Dr7, in the record's order. */
const NAMES = /** @type {const} */ (['dr0', 'dr1', 'dr2', 'dr3', 'dr6', 'dr7']);
/** Where a record of a pointer's width has its flags and Dr0, and the group's flag (winnt.h). */
const LAYOUTS = Object.freeze({
    4: { group: 0x10010, flags: 0, first: 0x04 },
    8: { group: 0x100010, flags: 0x30, first: 0x48 },
});
/** ContextFlags' debug-register group, the 32-bit record's. */
export const CONTEXT_DEBUG_REGISTERS = LAYOUTS[4].group;
/** And the 64-bit record's. */
export const CONTEXT_DEBUG_REGISTERS64 = LAYOUTS[8].group;
/** The vector of the trap flag's exception. */
export const SINGLE_STEP = 1;
/** The bits of ContextFlags that name a part of the context, the machine's bit aside. */
const CONTEXT_PARTS = 0x3f;
/** Dr7's local and global enables of the four breakpoints. */
const DR7_ENABLES = 0xff;
/** Dr6's word of a single step, and of the four breakpoints, one of which would have raised it. */
const [DR6_STEP, DR6_BREAKPOINTS] = [0x4000n, 0xfn];

/** @typedef {Record<typeof NAMES[number], number | bigint>} DebugRegisters  quadwords' at 64 */

/** The six of a thread that has never been given any: all clear. @returns {DebugRegisters} */
const clear = ()=>({ dr0: 0, dr1: 0, dr2: 0, dr3: 0, dr6: 0, dr7: 0 });

/** @param {import('../../../system/port.js').Port & { pointerSize?: number }} guest */
const layoutOf = guest=>LAYOUTS[guest.pointerSize === 8 ? 8 : 4];

/**
 * Lays a thread's debug registers into the record at `at`, when its flags name them.
 *
 * @param {any} thread
 * @param {import('../../../system/port.js').Port} guest @param {number} at @param {number} flags
 */
export function writeDebugGroup(thread, guest, at, flags){
    const { group, first } = layoutOf(guest);
    if ((flags & group) !== group)
    {
        return;
    }
    const values = thread?.debugRegisters ?? clear();
    NAMES.forEach((name, index)=>(first === LAYOUTS[8].first
        ? guest.set64(at + first + index * 8, BigInt(values[name]))
        : guest.set32(at + first + index * 4, Number(values[name]))));
}

/**
 * The debug registers the record at `at` carries, or null when its flags do not name them.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 * @returns {DebugRegisters | null}
 */
export function debugGroupOf(guest, at){
    const { group, flags, first } = layoutOf(guest);
    if ((guest.u32(at + flags) & group) !== group)
    {
        return null;
    }
    const values = clear();
    NAMES.forEach((name, index)=>{
        values[name] = first === LAYOUTS[8].first ? guest.u64(at + first + index * 8)
            : guest.u32(at + first + index * 4);
    });
    return values;
}

/** A thread stopped by the trap flag: Dr6 tells its handlers so. @param {any} thread */
export function noteStep(thread){
    if (thread)
    {
        // Its own record: what gives a thread its registers copies them (`setDebugRegisters`).
        const own = thread.debugRegisters ??= clear();
        own.dr6 = Number(BigInt(own.dr6) & ~DR6_BREAKPOINTS | DR6_STEP);
    }
}

/**
 * Whether the record's flags name the debug registers and nothing else.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 */
export function namesOnlyDebug(guest, at){
    const { group, flags } = layoutOf(guest);
    return (guest.u32(at + flags) & (CONTEXT_PARTS | group)) === group;
}

/**
 * Gives a thread its debug registers. An enabled breakpoint is kept and not
 * raised, which is said.
 *
 * @param {any} thread @param {DebugRegisters} values
 * @param {((api: string, detail: string) => void) | undefined} divergence
 * @param {string} api  the call that set them
 */
export function setDebugRegisters(thread, values, divergence, api){
    if (!thread)
    {
        return;
    }
    thread.debugRegisters = { ...values };
    if ((Number(BigInt(values.dr7) & 0xffffffffn) & DR7_ENABLES) !== 0)
    {
        divergence?.(api, 'hardware breakpoints are kept and not raised');
    }
}
