/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The host's clock as a thread last read it. Each reading makes a number on the heap, and so
 * does each function that hands one back: a turn of the run loop reads the clock where time
 * has passed, as a slice begins and as it ends, and whatever else it times takes that reading.
 *
 * @typedef {Object} HostInstant
 * @property {Readonly<Float64Array>} at  The reading, in its first element, in milliseconds.
 * @property {() => void} look  Reads the clock into `at`.
 * @property {boolean} machine  Whether it is `performance.now`'s, not a clock with its own time.
 */

/**
 * @param {(() => number) | null} [now]  The clock, where it is not the machine's.
 * @returns {HostInstant}
 */
export const hostInstant = (now = null)=>(now === null ? machineInstant() : instantOf(now));

/** @returns {HostInstant} */
function machineInstant(){
    const at = new Float64Array(1);
    const look = ()=>{
        at[0] = performance.now();
    };
    look();
    return { at, look, machine: true };
}

/** @param {() => number} now @returns {HostInstant} */
function instantOf(now){
    const at = new Float64Array(1);
    const look = ()=>{
        at[0] = now();
    };
    look();
    return { at, look, machine: false };
}
