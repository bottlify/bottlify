/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The access violations a routine of ours answers itself, at either width. It says which where
 * it is written, a stretch and where to go on (`FaultStretch`, `msvcrt/guest-code.js`): Windows
 * runs `lstrlen` under an exception handler, so its fault goes on at the trap whose handler
 * answers 0; and the kernel starts again a list's pop whose entry was let go under it. The
 * routine goes on with the registers it was called with, read off its bytes
 * (`routine-frames.js`); where they are not known, the fault is the program's as any other.
 */

/** @typedef {import('../msvcrt/guest-code.js').FaultStretch} FaultStretch */
/** @typedef {{ from: number, to: number, faults?: FaultStretch[] }} Routine  start and end */

/**
 * How often in a row a thread's `unheard` fault at one address is put right, a bound chosen
 * here. A pop's is another thread's doing and seldom happens twice; a list whose head points at
 * nothing faults for ever, and is the program's.
 */
const MOST_IN_A_ROW = 1024;

/**
 * @template R  the registers as the width keeps them
 * @param {Object} host
 * @param {(address: number) => Routine | null} [host.routineOf]
 * @param {() => object | null | undefined} host.currentThread
 * @param {(registers: R, routine: Routine, on: { at: number, args: number }) => R | null}
 *     host.enter  those the routine was entered with, to go on at `at`; null where they are
 *     not known
 */
export function createRoutineFaults({ routineOf, currentThread, enter }){
    /** Each thread's last `unheard` fault. @type {WeakMap<object, { address: number, times: number }>} */
    const last = new WeakMap();
    const nobody = {};
    const again = (/** @type {number} */ address)=>{
        const thread = currentThread() ?? nobody;
        const before = last.get(thread);
        const times = before?.address === address ? before.times + 1 : 1;
        last.set(thread, { address, times });
        return times <= MOST_IN_A_ROW;
    };
    /**
     * Where the thread goes on, or null: the fault is the program's.
     *
     * @param {FaultStretch['heard']} heard  the moment it is asked
     * @param {number} pc @param {number} address  what was touched @param {R} registers
     * @returns {R | null}
     */
    return (heard, pc, address, registers)=>{
        const routine = routineOf?.(pc) ?? null;
        const stretch = routine?.faults?.find(({ from, to })=>
            pc >= routine.from + from && pc < routine.from + to);
        if (!routine || stretch?.heard !== heard || heard === 'unheard' && !again(address))
        {
            return null;
        }
        return enter(registers, routine, { at: routine.from + stretch.at, args: stretch.args });
    };
}
