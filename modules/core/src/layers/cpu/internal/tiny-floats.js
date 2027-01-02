/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether the program asked SSE to take numbers below the least normal one for zero, in its
 * answers (FTZ) or its operands (DAZ), which translated code does not do: it computes them, more
 * slowly and to another answer (`emit/simd.js`). Every way to ask - `ldmxcsr`, `fxrstor`,
 * `_controlfp`, a thread's context - ends in one word of the state block, looked at as a slice
 * ends. So the address told is where the thread stood then, and a mode taken back before that,
 * or of a thread another took the place of, is not seen; slices a loop of Rust's own runs
 * (`openSlices`) end for it together, as they are closed.
 */

/** MXCSR's bits: results, and operands. */
const FTZ = 1 << 15;
const DAZ = 1 << 6;

/** @param {number} bits */
const modesOf = bits=>[bits & FTZ ? 'FTZ' : '', bits & DAZ ? 'DAZ' : ''].filter(Boolean)
    .join(' and ');

/**
 * @param {{ word: () => number, eip: () => number, executor: number,
 *     say?: (detail: string) => void }} of  `word`: MXCSR as it stands; `say`: told once
 */
export function createTinyFloats({ word, eip, executor, say }){
    /** The modes met, where first, and how many slices ended with one. */
    const met = { modes: 0, at: 0, slices: 0 };
    return {
        /** At the end of so many slices that ended with one or may have. @param {number} ended */
        note(ended){
            const modes = word() & (FTZ | DAZ);
            if (modes === 0)
            {
                return;
            }
            const first = met.slices === 0;
            met.slices += ended;
            met.modes |= modes;
            if (!first)
            {
                return;
            }
            met.at = eip();
            say?.(`the program has SSE take numbers below the least normal for zero (${
                modesOf(modes)}), which is not done: seen on executor ${executor} at 0x${
                met.at.toString(16)}`);
        },
        /** For a report. */
        // cold: for a report
        figures: ()=>({ executor, slices: met.slices, modes: modesOf(met.modes), at: met.at }),
    };
}
