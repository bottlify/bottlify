/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * register-values - the registers a walk over instructions follows, each against the value it
 * began with. A module of its own: `memory.js` and `region.js` import each other, and each makes
 * some as it loads.
 */

/**
 * @typedef {{ sym: Int32Array, delta: Float64Array, next: { n: number },
 *     isym?: Int32Array, iscale?: Int32Array, cuts?: import('./memory.js').Range[] }} Values
 *     what each register holds: a value the planner cannot see into (`sym`),
 *     moved by a known amount (`delta`); in a long-mode loop's plan also
 *     another such value times a scale (`isym`, -1 for none, `iscale`), and
 *     the points where a dword write cut a value to its low half (`cuts`)
 */

/** @param {number} regs @returns {Values} */
const newValues = regs=>({ sym: new Int32Array(regs), delta: new Float64Array(regs),
    next: { n: 0 }, isym: undefined, iscale: undefined, cuts: undefined });

/**
 * The registers one walk follows, of each width: a thread's, for its walks one after another.
 * Each that may run inside another has its own (`PLANNED`, `CHANGED`, `TURNED`).
 */
export class RegisterValues {
    narrow = newValues(8);
    wide = newValues(16);

    /** Those of a width, no value given yet (`freshValues`). @param {number} regs */
    of(regs){
        const values = regs === 16 ? this.wide : this.narrow;
        values.next.n = 0;
        values.cuts = undefined;
        return values;
    }
}
