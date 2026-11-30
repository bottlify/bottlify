/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { CallStack } from '../emit/region.js';

/**
 * How deep translated code's wasm calls may nest on this thread's native stack
 * (`callDepth`), measured and not guessed from the browser: a thread's stack
 * is 8 MB, 1 MB or 512 KB by engine, OS and worker kind, and a call that
 * overflows it is a RangeError the guest never caused.
 *
 * The probe is a wasm function of a region's shape -- many locals live across
 * a call -- calling itself through the table as translated code calls its
 * transfer, until the engine says RangeError. What it counted is not the
 * budget: a region's frame is larger than the probe's, each nested call is a
 * region and the transfer beside it, and the guest's own frames sit below.
 */

/** Locals the probe's frame holds across its call: a region keeps this many and more. */
const LOCALS = 64;

/** How many of the probe's frames one nested call is allowed (region and transfer frames, the rest of the stack). */
const FRAMES_PER_CALL = 8;

/** @param {number} id @param {number[]} body */
const section = (id, body)=>[id, ...leb(body.length), ...body];

/** @param {number} n */
function leb(n){
    const out = [];
    do {
        const byte = n & 0x7f;
        n >>>= 7;
        out.push(n === 0 ? byte : byte | 0x80);
    } while (n !== 0);
    return out;
}

/**
 * The probe module: `r` bumps the global `n`, sets its locals, calls table
 * slot 0 (itself) and reads the locals after the call so they stay live.
 */
function probeBytes(){
    /** @type {number[]} */
    const code = [0x23, 0x00, 0x41, 0x01, 0x6a, 0x24, 0x00];
    for (let i = 0; i < LOCALS; i++)
    {
        code.push(0x41, 0x01, 0x21, ...leb(i));
    }
    code.push(0x41, 0x00, 0x11, 0x00, 0x00);
    for (let i = 0; i < LOCALS; i++)
    {
        code.push(0x20, ...leb(i));
        if (i > 0)
        {
            code.push(0x6a);
        }
    }
    code.push(0x1a, 0x0b);
    const body = [0x01, ...leb(LOCALS), 0x7f, ...code];
    return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        ...section(1, [0x01, 0x60, 0x00, 0x00]),
        ...section(3, [0x01, 0x00]),
        ...section(4, [0x01, 0x70, 0x00, 0x01]),
        ...section(6, [0x01, 0x7f, 0x01, 0x41, 0x00, 0x0b]),
        ...section(7, [0x03, 0x01, 0x74, 0x01, 0x00, 0x01, 0x6e, 0x03, 0x00,
            0x01, 0x72, 0x00, 0x00]),
        ...section(9, [0x01, 0x00, 0x41, 0x00, 0x0b, 0x01, 0x00]),
        ...section(10, [0x01, ...leb(body.length), ...body]),
    ]);
}

/**
 * How many frames of the probe this thread's stack holds.
 *
 * @returns {number}
 */
export function probeFrames(){
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(probeBytes()));
    const { r, n } = /** @type {{ r: Function, n: WebAssembly.Global }} */ (exports);
    try
    {
        r();
    }
    catch (e){
        if (!(e instanceof RangeError))
        {
            throw e;
        }
    }
    return n.value;
}

/** @type {number | undefined} */
let measured;

/**
 * The most calls `callDepth` may be on this thread: measured once, `CallStack.LIMIT`
 * at most, one at least.
 *
 * @param {() => number} [frames]  the probe, a test's own
 * @returns {number}
 */
export function measuredCallDepth(frames = probeFrames){
    if (frames !== probeFrames)
    {
        return fit(frames());
    }
    measured ??= fit(frames());
    return measured;
}

/** @param {number} counted */
function fit(counted){
    return Math.max(1, Math.min(CallStack.LIMIT, Math.floor(counted / FRAMES_PER_CALL)));
}
