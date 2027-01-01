/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The machine's clock as what runs thousands of times a second reads it: into one cell, and
 * from there. A fraction a call hands back is an object made, in V8's middle compiler at
 * `performance.now()` too, and the engine's larger functions stay there for minutes. One small
 * function every such reader goes by is the last compiler's within seconds, and hands back
 * nothing.
 */

/** Milliseconds, as `readHost` last read them on this thread. */
export const HOST_MS = new Float64Array(1);
/** Its halves, to be put elsewhere with no number made of them. */
export const HOST_HALVES = new Uint16Array(HOST_MS.buffer);

/** Reads `performance.now()` into `HOST_MS`. */
export const readHost = ()=>{
    HOST_MS[0] = performance.now();
};

/** The same in whole milliseconds, for who counts in tens of them: handed back, such a number is
 * no object made. It goes round after 24 days. */
const WHOLE_MS = new Int32Array(1);
export const hostWhole = ()=>{
    WHOLE_MS[0] = performance.now();
    return WHOLE_MS[0];
};

/** The same handed back, for what asks now and then; who is given it as its clock and asks at
 * every turn goes by the cell. */
export const hostNow = ()=>performance.now();
